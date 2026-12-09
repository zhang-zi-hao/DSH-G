import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  EditRecoveryRuleStore,
  extractRecoveryObservations,
  recognizeEditFailure,
} from '../src/recovery-rules.ts'

const cid = (raw: string): ToolCallId => brandString<ToolCallId>(raw)

function addCall(
  session: Session,
  callId: string,
  name: string,
  args: unknown,
  isError: boolean,
  body: string,
): void {
  const id = cid(callId)
  session.append('tool/call', {
    turn: 1,
    step: 1,
    callId: id,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId: id,
      isError,
      content: [{ type: 'text', text: body }],
    }),
  }, { surfaceOp: 'append' })
}

describe('recovery-rules', () => {
  it('classifies missing_anchor and ambiguous_anchor edit errors deterministically', () => {
    expect(recognizeEditFailure('edit', false, 'old_string not found')).toBeUndefined()
    expect(recognizeEditFailure('read', true, 'old_string not found')).toBeUndefined()
    expect(recognizeEditFailure('edit', true, 'old_string not found in src/a.ts')).toBe('missing_anchor')
    expect(recognizeEditFailure('edit_file', true, 'No match found for anchor')).toBe('missing_anchor')
    expect(recognizeEditFailure('edit', true, 'old_string found 3 times; make it unique')).toBe('ambiguous_anchor')
    expect(recognizeEditFailure('edit', true, 'ambiguous match in target')).toBe('ambiguous_anchor')
    expect(recognizeEditFailure('edit', true, 'permission denied')).toBeUndefined()
  })

  it('extracts typed-only observations enforcing same-turn, same-file, later-step attribution', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(brandString<SessionId>('rec-1'))

    session.append('turn/start', { turn: 1 })
    session.append('step/start', { step: 1, turn: 1 })
    addCall(
      session,
      'e1',
      'edit',
      { file_path: 'sensitive/secret.ts', old_string: 'old', new_string: 'secret_val' },
      true,
      'old_string found 2 times; make it unique',
    )
    session.append('step/start', { step: 2, turn: 1 })
    addCall(session, 'f1', 'canvas_focus', { query: 'sym:sensitive/secret.ts#fn' }, false, 'private body')
    session.append('step/start', { step: 3, turn: 1 })
    addCall(
      session,
      'e2',
      'edit',
      { file_path: 'sensitive/secret.ts', old_string: 'ctx_old', new_string: 'secret_val' },
      false,
      'updated',
    )
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const obs = extractRecoveryObservations(session)
    expect(obs).toHaveLength(1)
    expect(obs[0]?.failureClass).toBe('ambiguous_anchor')
    expect(obs[0]?.route).toBe('read_first')
    expect(obs[0]?.success).toBe(true)

    const serialized = JSON.stringify(obs)
    expect(serialized).not.toContain('sensitive')
    expect(serialized).not.toContain('secret_val')
    expect(serialized).not.toContain('private body')

    // Intervening shell tool, failed read, sibling same-step edit, or replace_all invalidate attribution
    const s2 = ctx.sessions.create(brandString<SessionId>('rec-2'))
    s2.append('turn/start', { turn: 1 })
    s2.append('step/start', { step: 1, turn: 1 })
    addCall(s2, 'a1', 'edit', { path: 'mod:a.ts', old_string: 'x', new_string: 'y' }, true, 'old_string not found')
    // Intervening non-observational shell call clears pending mismatch
    addCall(s2, 'sh1', 'pwsh', { command: 'echo hi' }, false, 'hi')
    s2.append('step/start', { step: 2, turn: 1 })
    addCall(s2, 'a2', 'edit', { path: 'a.ts', old_string: 'x2', new_string: 'y' }, false, 'ok')
    // Failed read clears pending
    addCall(s2, 'b1', 'edit', { path: 'b.ts', old_string: 'x', new_string: 'y' }, true, 'old_string not found')
    s2.append('step/start', { step: 3, turn: 1 })
    addCall(s2, 'r1', 'read', { path: 'b.ts' }, true, 'ENOENT')
    s2.append('step/start', { step: 4, turn: 1 })
    addCall(s2, 'b2', 'edit', { path: 'b.ts', old_string: 'x2', new_string: 'y' }, false, 'ok')
    // replace_all or bad JSON ignored
    addCall(s2, 'c1', 'edit', '{bad', true, 'old_string not found')
    addCall(s2, 'c2', 'edit', { path: 'c.ts', old_string: 'x', new_string: 'y', replace_all: true }, false, 'ok')
    addCall(s2, 'c3', 'edit', { path: '', old_string: 'x', new_string: 'y' }, true, 'old_string not found')
    addCall(s2, 'c3b', 'edit', { path: 123, old_string: 'x', new_string: 'y' }, true, 'old_string not found')
    addCall(s2, 'c4', 'edit', { path: '.', old_string: 'x', new_string: 'y' }, true, 'old_string not found')
    addCall(s2, 'c5', 'read', { query: 'sym:d.ts' }, false, 'content')
    // Cross-step orphaned call/result and multi-block content
    s2.append('tool/call', { turn: 1, step: 4, callId: cid('cross-1'), name: 'edit', arguments: JSON.stringify({ filePath: 'e.ts', oldString: 'x', newString: 'y' }) })
    s2.append('step/start', { step: 5, turn: 1 })
    s2.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({ callId: cid('cross-1'), isError: true, content: [{ type: 'text', text: 'old_string not found' }] }),
    }, { surfaceOp: 'append' })
    s2.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({ callId: cid('never-seen'), isError: false, content: [{ type: 'text', text: 'ok' }] }),
    }, { surfaceOp: 'append' })
    // Direct retry with old_str/new_str and multi-block result
    s2.append('tool/call', { turn: 1, step: 5, callId: cid('dir-1'), name: 'edit', arguments: JSON.stringify({ path: 'f.ts', old_str: 'a', new_str: 'b' }) })
    s2.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({
        callId: cid('dir-1'),
        isError: true,
        content: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'old_string not found' }],
      }),
    }, { surfaceOp: 'append' })
    s2.append('step/start', { step: 6, turn: 1 })
    addCall(s2, 'dir-2', 'edit', { path: 'f.ts', old_str: 'a2', new_str: 'b' }, false, 'ok')
    // Missing old_string and new_string, plus retry failing with unrelated error
    addCall(s2, 'miss-1', 'edit', { path: 'g.ts' }, false, 'ok')
    addCall(s2, 'u1', 'edit', { path: 'h.ts', old_string: 'a', new_string: 'b' }, true, 'old_string not found')
    s2.append('step/start', { step: 7, turn: 1 })
    addCall(s2, 'u2', 'edit', { path: 'h.ts', old_string: 'a', new_string: 'b' }, true, 'permission denied')
    s2.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const obs2 = extractRecoveryObservations(s2)
    expect(obs2).toHaveLength(1)
    expect(obs2[0]?.route).toBe('direct')
    expect(obs2[0]?.success).toBe(true)
  })

  it('activates only on good >= 2 + independent control + strict improvement and auto-retires on counterexample', () => {
    const store = new EditRecoveryRuleStore()
    expect(store.recordObservations('t0', [])).toEqual([])
    expect(store.isActive('missing_anchor')).toBe(false)
    expect(store.adviceFor('missing_anchor')).toBeUndefined()

    // 1st task: read_first success + direct failure on same task-a (covers knownGroups and readGroup === group skip)
    const r1 = store.recordObservations('task-a', [
      { id: 'o1', failureClass: 'missing_anchor', route: 'read_first', success: true },
    ])
    expect(r1[0]?.status).toBe('proposed')
    store.recordObservations('task-a', [
      { id: 'o1b', failureClass: 'missing_anchor', route: 'direct', success: false },
    ])
    expect(store.isActive('missing_anchor')).toBe(false)

    // Duplicate observation id is ignored
    expect(
      store.recordObservations('task-dup', [
        { id: 'o1', failureClass: 'missing_anchor', route: 'read_first', success: true },
      ]),
    ).toEqual([])

    // 2nd independent task: read_first success -> still needs independent direct control
    const r2 = store.recordObservations('task-b', [
      { id: 'o2', failureClass: 'missing_anchor', route: 'read_first', success: true },
    ])
    expect(r2[0]?.status).toBe('proposed')
    expect(store.isActive('missing_anchor')).toBe(false)

    // 3rd independent task: direct failure -> activates rule (version 1)
    const r3 = store.recordObservations('task-c', [
      { id: 'o3', failureClass: 'missing_anchor', route: 'direct', success: false },
    ])
    expect(r3[0]?.status).toBe('applied')
    expect(r3[0]?.version).toBe(1)
    expect(store.isActive('missing_anchor')).toBe(true)
    expect(store.adviceFor('missing_anchor')).toContain('canvas_focus')

    // Another success retains active rule
    const r4 = store.recordObservations('task-d', [
      { id: 'o4', failureClass: 'missing_anchor', route: 'read_first', success: true },
    ])
    expect(r4[0]?.status).toBe('retained')
    expect(store.isActive('missing_anchor')).toBe(true)

    // Counterexample on a new task immediately retires rule and advances cohort epoch
    const r5 = store.recordObservations('task-e', [
      { id: 'o5', failureClass: 'missing_anchor', route: 'read_first', success: false },
    ])
    expect(r5[0]?.status).toBe('retired')
    expect(r5[0]?.version).toBe(2)
    expect(store.isActive('missing_anchor')).toBe(false)
    expect(store.adviceFor('missing_anchor')).toBeUndefined()

    // Single new success after retirement stays proposed (must re-qualify fresh cohort)
    const r6 = store.recordObservations('task-f', [
      { id: 'o6', failureClass: 'missing_anchor', route: 'read_first', success: true },
    ])
    expect(r6[0]?.status).toBe('proposed')

    store.clear()
    expect(store.isActive('missing_anchor')).toBe(false)
  })
})
