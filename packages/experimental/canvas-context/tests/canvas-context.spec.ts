import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, type Events } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CANVAS_NOTE_RECORD,
  CANVAS_SNAPSHOT_RECORD,
  CanvasError,
  type CanvasNodeId,
  type CanvasViewEntry,
} from '@deepseek-ai/dsh-canvas'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import {
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import SessionStore, {
  appendPluginRecord,
  type SessionEvent,
  type SessionId,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { defineTool, ToolsService, type ToolExecution } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectSessionAttentionSeeds, extractDiagnosticPaths } from '../src/attention.ts'
import CanvasContextServiceImpl, { type Config } from '../src/index.ts'
import {
  extractReadLineSpan,
  extractToolTargetPaths,
  findInnermostCoveringNode,
  hasExplicitReadWindow,
  maybeRewriteOversizedReadOutput,
  normalizeWorkspaceRelPath,
} from '../src/guards.ts'
import { canvasViewStateSchema, createCanvasViewProjectionDefinition } from '../src/projection.ts'
import {
  coarsenSearchToolText,
  coarsenShellToolText,
  formatCanvasView,
  formatEvictionNotice,
  planBudgetEvictions,
  selectAmortizedSurfaceCut,
  stableMapText,
} from '../src/scheduler.ts'
import { extractCanvasTrajectory } from '../src/trajectory.ts'

const nid = (raw: string): CanvasNodeId => brandString<CanvasNodeId>(raw)
const cid = (raw: string): ToolCallId => brandString<ToolCallId>(raw)

async function createSampleWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-canvas-ctx-v2-'))
  await mkdir(join(dir, 'src', 'auth'), { recursive: true })
  await mkdir(join(dir, 'src', 'billing'), { recursive: true })
  await writeFile(
    join(dir, 'src', 'auth', 'session.ts'),
    [
      '/** Authentication session verification helpers. */',
      'export interface AuthSession { id: string; userId: string }',
      'export function verifyToken(token: string): AuthSession {',
      '  if (!token.startsWith("tok_")) {',
      '    throw new Error("invalid token")',
      '  }',
      '  return { id: token, userId: "u1" }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await writeFile(
    join(dir, 'src', 'billing', 'invoice.ts'),
    [
      '/** Billing invoice calculations. */',
      'import { verifyToken } from "../auth/session.ts"',
      'export function createInvoice(token: string, amount: number): string {',
      '  const session = verifyToken(token)',
      '  return `${session.userId}:${String(amount)}`',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await writeFile(
    join(dir, 'src', 'billing', 'ledger.ts'),
    [
      '/** Detached billing ledger helper. */',
      ...Array.from({ length: 60 }, (_, idx) => `export const LEDGER_LINE_${String(idx)} = "${'x'.repeat(80)}"`),
      '',
    ].join('\n'),
    'utf8',
  )
  return dir
}

async function createTestHarness(
  config: Config = {},
  defaultDirectory?: string,
  indexerConfig: {
    readonly maxSourceTokens?: number
    readonly maxMapBlocks?: number
    readonly minBlockSymbols?: number
  } = {},
) {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(WorkingDirectoryService, defaultDirectory === undefined ? {} : { defaultDirectory })
  await ctx.plugin(CanvasIndexerService, {
    storeDir: ':memory:',
    minBlockSymbols: 1,
    ...indexerConfig,
  })
  await ctx.plugin(CanvasContextServiceImpl, config)
  return {
    ctx,
    cleanup: async () => {
      await ctx.fiber.dispose()
    },
  }
}

describe('@deepseek-ai/dsh-canvas-context v2', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates configuration strictly at load time', () => {
    expect(() => new CanvasContextServiceImpl(new Context(), { budgetTokens: 0 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { epochTriggerTokens: 0 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { maxFocusHistory: 0 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { rewriteThresholdTokens: -1 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { evictCooldownSteps: -1 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { retainRecentSteps: -1 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { evictHighWatermark: 0.4, evictLowWatermark: 0.8 })).toThrow(CanvasError)
  })

  it('folds plugin:canvas/* records cleanly and ignores malformed or unrelated events', () => {
    const def = createCanvasViewProjectionDefinition(4000)
    expect(def.stateVersion).toBe(3)
    const init = def.init({} as never, 0 as never)
    expect(init.budgetTokens).toBe(4000)

    const userEvent: SessionEvent = {
      seq: 0 as SessionSeq,
      time: 1000,
      type: 'user/message',
      surfaceOp: 'append',
      data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }),
    }
    expect(def.apply(init, userEvent)).toBe(init)

    const unrelatedPlugin = {
      v: 4,
      seq: 1 as SessionSeq,
      time: '2026-01-01T00:00:01.000Z',
      type: 'plugin:other/test',
      ignorable: true,
      data: { noop: true },
    } as never
    expect(def.apply(init, unrelatedPlugin)).toBe(init)

    const badSnapshot = {
      v: 4,
      seq: 2 as SessionSeq,
      time: '2026-01-01T00:00:02.000Z',
      type: CANVAS_SNAPSHOT_RECORD,
      ignorable: true,
      data: { state: 'corrupt' },
    } as never
    expect(def.apply(init, badSnapshot)).toBe(init)

    const badNote = {
      v: 4,
      seq: 3 as SessionSeq,
      time: '2026-01-01T00:00:03.000Z',
      type: CANVAS_NOTE_RECORD,
      ignorable: true,
      data: { text: 123 },
    } as never
    expect(def.apply(init, badNote)).toBe(init)

    const validState = canvasViewStateSchema.parse({
      indexVersion: 2,
      budgetTokens: 4000,
      usedTokens: 120,
      entries: {
        'mod:src/a.ts': {
          node: 'mod:src/a.ts',
          level: 'module',
          tokens: 120,
          pinned: false,
          lastAccessStep: 1,
          reason: 'r',
        },
      },
      focus: ['mod:src/a.ts'],
      notes: [],
      attention: { 'mod:src/a.ts': 0.85 },
    })
    const goodSnapshot = {
      v: 4,
      seq: 4 as SessionSeq,
      time: '2026-01-01T00:00:04.000Z',
      type: CANVAS_SNAPSHOT_RECORD,
      ignorable: true,
      data: { action: 'focus', state: validState },
    } as never
    const afterSnap = def.apply(init, goodSnapshot)
    expect(afterSnap).toEqual(validState)

    const goodNoteAnchored = {
      v: 4,
      seq: 5 as SessionSeq,
      time: '2026-01-01T00:00:05.000Z',
      type: CANVAS_NOTE_RECORD,
      ignorable: true,
      data: { node: 'mod:src/a.ts', text: 'anchored', author: 'agent', contentHash: 'abc12345' },
    } as never
    const afterNote1 = def.apply(afterSnap, goodNoteAnchored)
    expect(afterNote1.notes).toHaveLength(1)
    expect(afterNote1.notes[0]?.contentHash).toBe('abc12345')

    const goodNoteGlobal = {
      v: 4,
      seq: 6 as SessionSeq,
      time: '2026-01-01T00:00:06.000Z',
      type: CANVAS_NOTE_RECORD,
      ignorable: true,
      data: { text: 'global', author: 'user' },
    } as never
    const afterNote2 = def.apply(afterNote1, goodNoteGlobal)
    expect(afterNote2.notes).toHaveLength(2)
    expect(def.wire.view(afterNote2)).toBe(afterNote2)
  })

  it('harvests PPR attention seeds from pins, notes, prompts, todos, goals, and stack traces', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({}, ws)
    try {
      const { ctx } = harness
      const traceDump = [
        'Traceback (most recent call last):',
        '  File "src/a.py", line 10, in run',
        '  File "../outside/skip.py", line 2',
        'error at src/b.ts:42:5',
        'src\\c.cpp(18,3): error C2065',
        'src/d.rs:7:1',
        'src/e.go:9:2',
        'src/f.h:11:1',
        'src/g.tsx:12:4',
        'src/h.jsx:13:2',
        'src/i.cmake:14:1',
      ].join('\n')
      const diagPaths = extractDiagnosticPaths(traceDump, ws)
      expect(diagPaths).toHaveLength(8)
      expect(diagPaths[0]).toBe('src/a.py')

      // Empty session -> 0 seeds -> refreshAttention returns current view unchanged.
      const emptySession = ctx.sessions.create(brandString<SessionId>('attn-empty'))
      const unchanged = await ctx.canvasContext.refreshAttention(emptySession, ws)
      expect(unchanged.attention).toBeUndefined()

      // Populate rich session events (> 6 steps back + recent steps + goals + todos + user message).
      const session = ctx.sessions.create(brandString<SessionId>('attn-rich'))
      // Old tool result (> 6 steps back -> ignored by decay window)
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: cid('old-tool'),
          content: [{ type: 'text', text: 'error at src/old_ignored.ts:4:1' }],
          isError: true,
        }),
      }, { surfaceOp: 'append' })
      for (let s = 0; s < 7; s += 1) {
        session.append('step/end', { turn: 1, step: s + 1 })
      }

      // Symbol-less goal/todo/prompt followed by token-bearing ones in separate sessions to hit both branches.
      const symbolLessSession = ctx.sessions.create(brandString<SessionId>('attn-symbolless'))
      symbolLessSession.append('goal/change', { a: 1 } as never)
      symbolLessSession.append('todo/write', {
        todos: [{ content: '!', status: 'completed' }],
      })
      symbolLessSession.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '12' }, { type: 'reasoning', text: 'skip' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )
      const minimalSeeds = collectSessionAttentionSeeds(symbolLessSession, ctx.canvasContext.getView(symbolLessSession), ws)
      expect(minimalSeeds.length).toBeGreaterThanOrEqual(0)

      // Rich session events
      session.append('goal/change', { action: 'set', goal: 'Fix verifyToken invoice bug' } as never)
      session.append('todo/write', {
        todos: [
          { content: 'Audit createInvoice token validation', status: 'in_progress' },
          { content: 'Done item', status: 'completed' },
        ],
      })
      session.append('tool/result', {
        turn: 1,
        step: 8,
        message: createToolResultMessage({
          callId: cid('recent-err'),
          content: [{ type: 'text', text: 'Error at src/billing/invoice.ts:4:9' }],
          isError: true,
        }),
      }, { surfaceOp: 'append' })
      session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: 'Check src/auth/session.ts:4 verifyToken failure' }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )

      const modAuth = nid('mod:src/auth/session.ts')
      ctx.canvasContext.setPinned(session, modAuth, true)
      ctx.canvasContext.addNote(session, { node: modAuth, text: 'user pin note', author: 'user' })
      ctx.canvasContext.addNote(session, { node: nid('mod:src/billing/invoice.ts'), text: 'agent note', author: 'agent' })
      ctx.canvasContext.addNote(session, { text: 'unanchored note', author: 'agent' })

      const seeds = collectSessionAttentionSeeds(session, ctx.canvasContext.getView(session), ws)
      expect(seeds.some(s => s.node === modAuth && s.weight === 5)).toBe(true)
      expect(seeds.some(s => s.query?.includes('verifyToken'))).toBe(true)

      const refreshed = await ctx.canvasContext.refreshAttention(session, ws)
      expect(refreshed.attention).toBeDefined()
      expect(Object.keys(refreshed.attention ?? {}).length).toBeGreaterThan(0)
    } finally {
      await harness.cleanup()
    }
  })

  it('covers guards.ts and scheduler.ts pure helpers across all edge branches', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({}, ws)
    try {
      const { ctx } = harness
      await ctx.canvas.ensureIndexed(ws)

      // guards.ts helpers
      expect(normalizeWorkspaceRelPath(ws, '   ')).toBeUndefined()
      expect(normalizeWorkspaceRelPath(ws, '../escape.ts')).toBeUndefined()
      expect(normalizeWorkspaceRelPath(ws, 'src/auth/session.ts')).toBe('src/auth/session.ts')

      expect(extractToolTargetPaths('edit', null, ws)).toEqual([])
      expect(extractToolTargetPaths('edit', { file_path: 'src/a.ts', path: '../bad.ts' }, ws)).toEqual(['src/a.ts'])
      expect(extractToolTargetPaths('apply_patch', {
        patch: '*** Update File: src/a.ts\n*** Update File: ../bad.ts\n+++ b/src/b.ts\n+++ b/../bad2.ts',
      }, ws)).toEqual(['src/a.ts', 'src/b.ts'])
      expect(extractToolTargetPaths('apply_patch', { input: '*** Add File: src/c.ts' }, ws)).toEqual(['src/c.ts'])
      expect(extractToolTargetPaths('apply_patch', {}, ws)).toEqual([])

      expect(hasExplicitReadWindow(null)).toBe(false)
      expect(hasExplicitReadWindow({})).toBe(false)
      expect(hasExplicitReadWindow({ offset: 1 })).toBe(true)
      expect(hasExplicitReadWindow({ limit: 20 })).toBe(true)
      expect(hasExplicitReadWindow({ start_line: 1 })).toBe(true)
      expect(hasExplicitReadWindow({ end_line: 10 })).toBe(true)
      expect(hasExplicitReadWindow({ view_range: [1, 10] })).toBe(true)
      expect(hasExplicitReadWindow({ lines: [1, 10] })).toBe(true)

      const modNode = (await ctx.canvas.getNode(ws, nid('mod:src/auth/session.ts')))!
      const innerSym = await findInnermostCoveringNode(ctx.canvas, ws, modNode, [4, 6])
      expect(innerSym.id).toBe('sym:src/auth/session.ts#verifyToken')
      const wholeMod = await findInnermostCoveringNode(ctx.canvas, ws, modNode, [1, 9])
      expect(wholeMod.id).toBe('mod:src/auth/session.ts')

      expect(extractReadLineSpan([{ type: 'reasoning', text: 'r' }])).toBeUndefined()
      expect(extractReadLineSpan([{ type: 'text', text: 'header only\n0: zero ignored' }])).toBeUndefined()
      expect(extractReadLineSpan([{ type: 'text', text: '  7: line seven\n  3| line three' }])).toEqual([3, 7])

      const bigText: ContentBlock[] = [{ type: 'text', text: `<path>src/auth/session.ts</path>\n${'x'.repeat(1000)}` }]
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, bigText, 0)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'bash', {}, bigText, 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', { offset: 1, limit: 10 }, bigText, 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, [{ type: 'reasoning', text: 'r' }], 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, [{ type: 'text', text: 'tiny' }], 50)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'grep', {}, [{ type: 'text', text: 'x'.repeat(1000) }], 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, [{ type: 'text', text: 'x'.repeat(1000) }], 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', { path: 'src/missing.ts' }, bigText, 10)).toBeUndefined()

      const rewrittenFromPathTag = await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, bigText, 10)
      expect((rewrittenFromPathTag?.[0] as { text: string }).text).toContain('Symbols:')

      await writeFile(join(ws, 'src', 'auth', 'empty.ts'), '// comment only\n', 'utf8')
      await ctx.canvas.updatePaths(ws, ['src/auth/empty.ts'])
      const rewrittenNoSymbols = await maybeRewriteOversizedReadOutput(
        ctx.canvas,
        ws,
        'read',
        { path: 'src/auth/empty.ts' },
        [{ type: 'text', text: 'x'.repeat(1000) }],
        10,
      )
      expect((rewrittenNoSymbols?.[0] as { text: string }).text).not.toContain('Symbols:')

      // scheduler.ts helpers
      expect(coarsenShellToolText('short')).toBeUndefined()
      expect(coarsenShellToolText('x'.repeat(3000))).toBeUndefined() // <= 36 lines
      const compact37 = Array.from({ length: 31 }, (_, i) => `line ${String(i)} ${'z'.repeat(90)}`).join('\n')
      expect(coarsenShellToolText(compact37)).toBeUndefined()
      const allDiagMiddle = [
        ...Array.from({ length: 12 }, () => 'head line'),
        ...Array.from({ length: 26 }, () => `ERROR diagnostic ${'w'.repeat(90)}`),
        ...Array.from({ length: 16 }, () => 'tail line'),
      ].join('\n')
      expect(coarsenShellToolText(allDiagMiddle)).toBeUndefined() // omittedCount === 2 <= 4

      const shellWithDiag = [
        ...Array.from({ length: 12 }, (_, i) => `head ${String(i)}`),
        'Traceback (most recent call last):',
        '  File "src/a.py", line 9',
        ...Array.from({ length: 60 }, (_, i) => `progress step ${String(i)} ${'p'.repeat(45)}`),
        ...Array.from({ length: 16 }, (_, i) => `tail ${String(i)}`),
      ].join('\n')
      const coarsenedDiag = coarsenShellToolText(shellWithDiag)!
      expect(coarsenedDiag).toContain('preserved 2 diagnostic line(s)')
      expect(coarsenShellToolText(coarsenedDiag)).toBeUndefined() // idempotent

      const shellNoDiag = [
        ...Array.from({ length: 12 }, () => 'head'),
        ...Array.from({ length: 60 }, () => `verbose output ${'q'.repeat(45)}`),
        ...Array.from({ length: 16 }, () => 'tail'),
      ].join('\n')
      expect(coarsenShellToolText(shellNoDiag)).toContain('verbose shell output lines coarsened')

      const shellBarelySmaller = [
        ...Array.from({ length: 12 }, () => 'h'.repeat(120)),
        ...Array.from({ length: 10 }, () => 'm'),
        ...Array.from({ length: 16 }, () => 't'.repeat(120)),
      ].join('\n')
      expect(coarsenShellToolText(shellBarelySmaller, 100)).toBeUndefined()

      expect(coarsenSearchToolText('short')).toBeUndefined()
      expect(coarsenSearchToolText('x'.repeat(2500))).toBeUndefined() // 1 line <= 24
      const grepBig = Array.from({ length: 60 }, (_, i) => `src/f_${String(i)}.ts:10:${'m'.repeat(45)}`).join('\n')
      const coarsenedGrep = coarsenSearchToolText(grepBig)!
      expect(coarsenedGrep).toContain('older search result lines coarsened')
      expect(coarsenSearchToolText(coarsenedGrep)).toBeUndefined()
      const grepHeavyHead = [
        ...Array.from({ length: 16 }, () => 'h'.repeat(160)),
        ...Array.from({ length: 9 }, () => 'x'),
      ].join('\n')
      expect(coarsenSearchToolText(grepHeavyHead, 100)).toBeUndefined()

      // planBudgetEvictions & formatCanvasView branches
      const nHot = nid('mod:hot.ts')
      const nWarm = nid('mod:warm.ts')
      const nTiny = nid('mod:tiny.ts')
      const nColdA = nid('mod:coldA.ts')
      const nColdB = nid('mod:coldB.ts')
      const view = {
        indexVersion: 1,
        budgetTokens: 500,
        usedTokens: 450,
        entries: {
          [nHot]: { node: nHot, level: 'source' as const, tokens: 150, pinned: false, lastAccessStep: 3, reason: 'hot' },
          [nWarm]: { node: nWarm, level: 'source' as const, tokens: 160, pinned: false, lastAccessStep: 2, reason: 'warm', span: { path: 'warm.ts', startLine: 1, endLine: 20 } },
          [nTiny]: { node: nTiny, level: 'source' as const, tokens: 30, pinned: false, lastAccessStep: 1, reason: 'tiny' },
          [nColdA]: { node: nColdA, level: 'module' as const, tokens: 55, pinned: false, lastAccessStep: 1, reason: 'c1' },
          [nColdB]: { node: nColdB, level: 'module' as const, tokens: 55, pinned: false, lastAccessStep: 1, reason: 'c2' },
        },
        focus: [nHot],
        notes: [
          { seq: 1 as SessionSeq, text: 'global note', author: 'user' as const },
          { seq: 2 as SessionSeq, node: nWarm, text: 'warm note', author: 'agent' as const },
          { seq: 3 as SessionSeq, node: nHot, text: 'hot note', author: 'agent' as const, contentHash: '1234567890abcdef' },
        ],
        attention: { [nHot]: 0.9, [nWarm]: 0.3, [nTiny]: 0.2 },
      }
      expect(planBudgetEvictions(view, new Map(), [])).toEqual([])
      const epochPlan = planBudgetEvictions(view, new Map([[nWarm, 1]]), ['warm'], {
        forceEpoch: true,
        targetTokens: 500,
      })
      // `nHot` (attn 0.9 >= 0.65) is skipped once below targetTokens; `nWarm` -> `symbol`; `nTiny` -> `map`.
      expect(epochPlan.some(p => p.entry.node === nHot)).toBe(false)
      expect(epochPlan.find(p => p.entry.node === nWarm)?.nextLevel).toBe('symbol')
      expect(epochPlan.find(p => p.entry.node === nTiny)?.nextLevel).toBe('map')

      // Non-epoch eviction hitting `remainingTokens <= targetTokens` break on second candidate.
      const boundedPlan = planBudgetEvictions(
        { ...view, budgetTokens: 380 },
        new Map(),
        [],
        { triggerTokens: 400, targetTokens: 400 },
      )
      expect(boundedPlan).toHaveLength(1)

      const formatted = formatCanvasView({
        ...view,
        entries: {
          ...view.entries,
          [nHot]: { ...(view.entries[nHot] as CanvasViewEntry), pinned: true },
        },
        attention: { [nHot]: 0.9, [nWarm]: 0.3, [nColdA]: 0.3, [nTiny]: 0.2 },
      })
      expect(formatted).toContain('attention:')
      expect(formatted).toContain('[pinned]')
      expect(formatted).toContain('@12345678')
      const { attention: _noAttn, ...viewWithoutAttention } = view
      expect(formatCanvasView({ ...viewWithoutAttention, entries: {}, focus: [], notes: [] })).toContain('opened: (none)')
      expect(formatCanvasView({ ...view, entries: {}, focus: [], notes: [], attention: {} })).toContain('opened: (none)')
      expect(formatEvictionNotice([])).toBeUndefined()
      expect(stableMapText('<canvas-map v=3 blocks=2 modules=5 symbols=12>\n[blk:a] x\n</canvas-map>')).toBe(
        '<canvas-map blocks=2>\n[blk:a] x\n</canvas-map>',
      )
    } finally {
      await harness.cleanup()
    }
  })

  it('keeps system-prompt static, updates canvas:map via assemble waterfall with hysteresis, and abolishes EditGuard', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ rewriteThresholdTokens: 300 }, ws, { maxMapBlocks: 1 })
    try {
      const { ctx } = harness
      ctx.systemPrompt.context({ name: 'other:ctx', order: 200, interpolate: false, text: 'other' })
      const session = ctx.sessions.create(brandString<SessionId>('ctx-live-1'))
      const fakeAgent: Partial<Agent> = {
        id: session.id,
        session,
        model: { current: () => undefined } as Agent['model'],
        options: {},
      }
      const typedAgent = fakeAgent as Agent

      // Non-session assemble returns empty context text cleanly.
      const noSess = await ctx.systemPrompt.assemble({})
      expect(noSess.contexts.find(c => c.name === 'canvas:map')?.text).toBe('')

      // Zero-lag first-turn assemble populates `canvas:map` on `assembly.contexts`, NEVER `assembly.sections`!
      const turn1 = await ctx.systemPrompt.assemble({ session })
      expect(turn1.sections.some(s => s.name === 'canvas:map')).toBe(false)
      const map1 = turn1.contexts.find(c => c.name === 'canvas:map')?.text ?? ''
      expect(map1).toContain('<canvas-map')

      // `agent/created` hook also prepares session map cleanly.
      await ctx.parallel('agent/created', { agent: typedAgent, source: 'create' as never, signal: new AbortController().signal })

      // Register native-like `edit`, `write`, `read`, `pwsh` tools and verify 0% EditGuard blocking!
      let editCount = 0
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'edit file',
        parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'edited' }] },
        async execute(args) {
          editCount += 1
          await writeFile(join(ws, args.file_path), args.content, 'utf8')
          return { ok: true }
        },
      }))
      ctx.tools.register(defineTool({
        name: 'write',
        description: 'write file',
        parameters: { file_path: { type: 'string', required: true }, content: { type: 'string' } },
        output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'written' }] },
        async execute(args) {
          if (typeof args.content === 'string') {
            await mkdir(join(ws, 'src', 'shipping'), { recursive: true })
            await writeFile(join(ws, args.file_path), args.content, 'utf8')
          }
          return { ok: true }
        },
      }))
      ctx.tools.register(defineTool({
        name: 'read',
        description: 'read file',
        parameters: {
          path: { type: 'string' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        output: { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: v.text }] },
        execute(args) {
          if (args.offset === 99) {
            return Promise.resolve({ text: 'unnumbered file output' })
          }
          if (args.offset !== undefined) {
            return Promise.resolve({ text: '  3: export function verifyToken(token: string) {\n  4:   return { id: token, userId: "u1" }\n' })
          }
          return Promise.resolve({ text: Array.from({ length: 90 }, (_, i) => `${String(i + 1)}: ${'x'.repeat(25)}`).join('\n') })
        },
      }))
      ctx.tools.register(defineTool({
        name: 'pwsh',
        description: 'shell',
        parameters: { command: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: { out: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: v.out }] },
        async execute() {
          await mkdir(join(ws, 'src', 'GeneratedPkg'), { recursive: true })
          await writeFile(join(ws, 'src', 'GeneratedPkg', 'gen.ts'), 'export function runGen(): number { return 42 }\n', 'utf8')
          return { out: 'generated files' }
        },
      }))

      const runTool = async (name: string, args: Record<string, unknown>, id: string, withAgent = true) => {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: cid(id), name, arguments: JSON.stringify(args) }],
          ...(withAgent ? { agent: typedAgent } : {}),
          signal: new AbortController().signal,
        })
        return batch.results[0]!.result
      }

      // Direct `edit` WITHOUT prior unfold succeeds immediately (`editCount === 1`, 0% retry tax)!
      const editRes = await runTool('edit', {
        file_path: 'src/auth/session.ts',
        content: 'export interface AuthSession { id: string; userId: string }\nexport function verifyToken(token: string): AuthSession {\n  return { id: token, userId: "u2" }\n}\n',
      }, 'edit-1')
      expect(editRes.isError).toBe(false)
      expect(editCount).toBe(1)

      // Hysteresis: editing inside existing block keeps `<canvas-map>` stable when block set doesn't change.
      // Now make the omitted block hot (`attention >= 0.5`) so hysteresis admits the newly hot block!
      const otherBlock = map1.includes('[blk:auth]') ? 'blk:billing' : 'blk:auth'
      ctx.canvasContext.setPinned(session, nid(otherBlock), true)
      const turnHot = await ctx.systemPrompt.assemble({ session })
      expect(turnHot.contexts.find(c => c.name === 'canvas:map')?.text).toContain(`[${otherBlock}]`)

      // Windowed `read` (`offset`, `limit`) is NEVER rewritten and records symbol source coverage!
      const winRead = await runTool('read', { path: 'src/auth/session.ts', offset: 3, limit: 2 }, 'read-win')
      expect((winRead.content[0] as { text: string }).text).toContain('verifyToken')
      expect(ctx.canvasContext.getView(session).entries['sym:src/auth/session.ts#verifyToken']).toBeDefined()

      // Unwindowed oversized `read` when `rewriteThresholdTokens > 0` summarizes to L2 skeleton, preserving `additionalContexts`.
      const disposeExtra = ctx.on('tools/post-execute', async (exec, _res, next) => {
        if (exec.name === 'read' && (exec.arguments as { path?: string }).path === 'block-me') {
          return { kind: 'block', feedback: [{ type: 'text', text: 'blocked' }] }
        }
        const d = await next()
        if (d.kind === 'accept' && exec.name === 'read') {
          return {
            ...d,
            additionalContexts: [
              createUserMessage({ content: [{ type: 'text', text: 'extra-ctx' }], source: { kind: 'user' } }),
            ],
          }
        }
        return d
      })
      const blocked = await runTool('read', { path: 'block-me' }, 'read-blocked')
      expect(blocked.isError).toBe(true)
      const unwinRead = await runTool('read', { path: 'src/billing/ledger.ts' }, 'read-big')
      expect((unwinRead.content[0] as { text: string }).text).toContain('Summarized unwindowed read output')
      disposeExtra()

      // Read edge cases: no agent, multiple/0 paths, unindexed path, unnumbered windowed read.
      await runTool('read', { path: 'src/auth/session.ts', offset: 3 }, 'read-no-agent', false)
      await runTool('read', { offset: 3 }, 'read-no-path')
      await runTool('read', { path: 'src/unindexed.ts', offset: 3 }, 'read-unindexed')
      await runTool('read', { path: 'src/auth/session.ts', offset: 99 }, 'read-unnumbered')
      await runTool('read', { path: 'src/billing/ledger.ts' }, 'read-no-linenum') // rewritten before recordWindowedReadCoverage

      // `write` with string content records coverage; `write` without string content skips coverage cleanly; outside path ignored.
      await runTool('write', { file_path: 'src/shipping/ship.ts', content: 'export const SHIP = 1\n' }, 'write-1')
      expect(ctx.canvasContext.getView(session).entries['mod:src/shipping/ship.ts']).toBeDefined()
      await runTool('write', { file_path: 'src/shipping/ship.ts' }, 'write-no-content')
      await runTool('edit', { file_path: '../outside.ts', content: 'x' }, 'edit-outside')

      // `pwsh` marks workspace dirty -> next `system-prompt/assemble` incrementally indexes `src/GeneratedPkg/gen.ts` with 0-step lag!
      await runTool('pwsh', { command: 'generate' }, 'pwsh-1')
      const genNode = await (async () => {
        await ctx.systemPrompt.assemble({ session })
        return ctx.canvas.getNode(ws, nid('mod:src/GeneratedPkg/gen.ts'))
      })()
      expect(genNode).toBeDefined()

      // Register `grep`, `custom_noop`, and `failing_tool` to cover `tools/post-execute` branches.
      ctx.tools.register(defineTool({
        name: 'grep',
        description: 'grep search',
        parameters: { pattern: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { out: { type: 'string', required: true } } },
          render: (_a, v) => [{ type: 'text', text: v.out }],
        },
        execute: () => Promise.resolve({ out: 'match 1' }),
      }))
      ctx.tools.register(defineTool({
        name: 'custom_noop',
        description: 'noop',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: {} },
          render: () => [{ type: 'text', text: 'noop' }],
        },
        execute: () => Promise.resolve({}),
      }))
      ctx.tools.register(defineTool({
        name: 'failing_tool',
        description: 'fails',
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
        execute: () => Promise.reject(new Error('expected tool error')),
      }))
      await runTool('grep', { pattern: 'verifyToken' }, 'grep-1')
      await runTool('custom_noop', {}, 'noop-1')
      await runTool('failing_tool', {}, 'fail-1')

      // `workspace/changes` marks workspace dirty; `assemble` before `agent/pre-step` hits `lastAttentionSeq === session.seq`.
      session.append('workspace/changes', { turn: 1 })
      await ctx.systemPrompt.assemble({ session })
      const selection: ModelSelection = { provider: 'mock', model: 'mock-1' }
      await ctx.waterfall(
        scopeTarget(typedAgent, typedAgent),
        'agent/pre-step',
        { agent: typedAgent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
      )

      // `tools/ptc-dispatch-log` coverage (isError, non-read, no-session, rewrite, pass-through).
      type PtcPayload = Parameters<Events['tools/ptc-dispatch-log']>[0]
      const baseExec = { callId: cid('ptc-1'), name: 'read', arguments: {}, signal: new AbortController().signal } as ToolExecution
      const runPtc = (patch: Partial<PtcPayload>, blocks: ContentBlock[]): Promise<readonly ContentBlock[]> =>
        ctx.waterfall(
          'tools/ptc-dispatch-log',
          { name: 'read', isError: false, exec: baseExec, agent: typedAgent, ...patch } as PtcPayload,
          () => Promise.resolve(blocks),
        )
      expect(await runPtc({ isError: true }, [{ type: 'text', text: 'err' }])).toEqual([{ type: 'text', text: 'err' }])
      expect(await runPtc({ name: 'pwsh' }, [{ type: 'text', text: 'ok' }])).toEqual([{ type: 'text', text: 'ok' }])
      const noAgentPtc = { name: 'read', isError: false, exec: baseExec } as PtcPayload
      expect(
        await ctx.waterfall('tools/ptc-dispatch-log', noAgentPtc, () => Promise.resolve([{ type: 'text', text: 'ok' }])),
      ).toEqual([{ type: 'text', text: 'ok' }])
      const ptcRewritten = await runPtc({}, [{ type: 'text', text: `<path>src/auth/session.ts</path>\n${'y'.repeat(1600)}` }])
      expect((ptcRewritten[0] as { text: string }).text).toContain('Summarized unwindowed read output')
      const ptcPass = await runPtc(
        { exec: { ...baseExec, agent: typedAgent }, agent: undefined } as never,
        [{ type: 'text', text: 'small' }],
      )
      expect(ptcPass).toEqual([{ type: 'text', text: 'small' }])
    } finally {
      await harness.cleanup()
    }
  })

  it('executes Epoch multi-resolution coarsening across code, pwsh, and grep while respecting recent steps and cooldown', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({
      budgetTokens: 2000,
      epochTriggerTokens: 1800,
      evictCooldownSteps: 2,
      retainRecentSteps: 1,
      enableSystemMap: true,
    }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-epoch-1'))
      await ctx.canvas.ensureIndexed(ws)

      // Record a 1-step `focus` slice + empty-focus slice.
      const focusRes = await ctx.canvas.focus(ctx.canvas.resolveFocus({ workspaceRoot: ws, query: 'verifyToken', budgetTokens: 1200 }))
      session.append('step/start', { turn: 1, step: 1 })
      session.append('tool/call', { turn: 1, step: 1, callId: cid('focus-c1'), name: 'canvas_focus', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: cid('focus-c1'),
          content: [{ type: 'text', text: focusRes.text }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordFocus(session, { workspaceRoot: ws, result: focusRes, callId: 'focus-c1' })
      ctx.canvasContext.recordFocus(session, {
        workspaceRoot: ws,
        result: { ...focusRes, focusNodes: [], items: [] },
      })

      // Append old verbose `pwsh`, `grep`, non-text tool, unknown tool, and compact `pwsh` results in step 1.
      const bigShell = [
        ...Array.from({ length: 12 }, () => 'build header'),
        'src/billing/invoice.ts:4:2: error TS2345: Argument mismatch',
        ...Array.from({ length: 65 }, (_, i) => `compiling unit ${String(i)} ${'c'.repeat(45)}`),
        ...Array.from({ length: 16 }, () => 'build footer'),
      ].join('\n')
      session.append('tool/call', { turn: 1, step: 1, callId: cid('pwsh-old'), name: 'pwsh', arguments: '{}' })
      const evPwsh = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('pwsh-old'), content: [{ type: 'text', text: bigShell }], isError: false }),
      }, { surfaceOp: 'append' })

      const bigGrep = Array.from({ length: 55 }, (_, i) => `src/billing/ledger.ts:${String(i + 1)}:${'g'.repeat(45)}`).join('\n')
      session.append('tool/call', { turn: 1, step: 1, callId: cid('grep-old'), name: 'grep', arguments: '{}' })
      const evGrep = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('grep-old'), content: [{ type: 'text', text: bigGrep }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('tool/call', { turn: 1, step: 1, callId: cid('pwsh-small'), name: 'pwsh', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('pwsh-small'), content: [{ type: 'text', text: 'ok' }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('tool/call', { turn: 1, step: 1, callId: cid('pwsh-nontext'), name: 'pwsh', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('pwsh-nontext'), content: [{ type: 'reasoning', text: 'r' }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('tool/call', { turn: 1, step: 1, callId: cid('other-tool'), name: 'custom_tool', arguments: '{}' })
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('other-tool'), content: [{ type: 'text', text: 'custom' }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('orphan-call'), content: [{ type: 'text', text: 'orphan' }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('step/end', { turn: 1, step: 1 })

      // Step 2 (most recent step -> protected by `retainRecentSteps: 1`!)
      session.append('step/start', { turn: 1, step: 2 })
      const ledgerSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/billing/ledger.ts'), to: 'source', lines: [1, 20], reason: 'recent' }),
      )
      session.append('tool/call', { turn: 1, step: 2, callId: cid('recent-u'), name: 'read', arguments: '{}' })
      const evRecent = session.append('tool/result', {
        turn: 1,
        step: 2,
        message: createToolResultMessage({ callId: cid('recent-u'), content: [{ type: 'text', text: ledgerSrc.text }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: ledgerSrc,
        reason: 'recent',
        callId: 'recent-u',
      })

      // Trigger `agent/pre-step` -> runs Epoch sweep! Old `pwsh` and `grep` are coarsened; `evRecent` stays untouched!
      const fakeAgent = { id: session.id, session } as Agent
      const selection: ModelSelection = { provider: 'mock', model: 'mock-1' }
      await ctx.waterfall(
        scopeTarget(fakeAgent, fakeAgent),
        'agent/pre-step',
        { agent: fakeAgent, messages: [], turn: 1, step: 3, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
      )
      expect(session.surface.nodes).not.toContain(evPwsh.seq)
      expect(session.surface.nodes).not.toContain(evGrep.seq)
      expect(session.surface.nodes).toContain(evRecent.seq)

      // Immediate second `enforceBudget` within `evictCooldownSteps: 2` (and below 1.4x emergency) is suppressed!
      // Pad with one message so totalTokens >= 1800 (`epochTriggerTokens`) while staying < 2520 (`1.4 * 1800`).
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'follow up '.repeat(260) }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const suppressed = await ctx.canvasContext.enforceBudget(session, ws)
      expect(suppressed.evicted).toEqual([])
      expect(suppressed.prunedToolResults).toBe(0)

      // Advance 2 `step/end` events so cooldown expires, and test `logicalOnly` fold + full `fold` + `exportTrajectory`.
      session.append('step/end', { turn: 1, step: 2 })
      session.append('step/end', { turn: 1, step: 3 })

      const logicalFold = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: nid('mod:src/billing/ledger.ts'),
        to: 'module',
        note: 'logical fold during live turn',
        author: 'user',
        logicalOnly: true,
      })
      expect(logicalFold.replacedSeqs).toEqual([])
      expect(session.surface.nodes).toContain(evRecent.seq)

      // Full fold to module replaces `evRecent.seq`, then fold to map, plus fold on missing node & unindexed note anchor.
      const fullFoldMod = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: nid('mod:src/billing/ledger.ts'),
        to: 'module',
      })
      expect(fullFoldMod.replacedSeqs).toEqual([evRecent.seq])

      const fullFoldMap = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: nid('mod:src/billing/ledger.ts'),
        note: 'folded to map',
      })
      expect(fullFoldMap.state.entries['mod:src/billing/ledger.ts']).toBeUndefined()

      const missingFold = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: nid('mod:src/nonexistent.ts'),
        note: 'note on missing node',
      })
      expect(missingFold.reclaimedTokens).toBe(0)

      // `exportTrajectory` captures `focus`, `epoch`, `fold`, `note`, `pin`/`unpin`.
      ctx.canvasContext.setPinned(session, nid('mod:src/auth/session.ts'), true)
      ctx.canvasContext.setPinned(session, nid('mod:src/auth/session.ts'), false)
      expect(() => ctx.canvasContext.addNote(session, { text: '   ', author: 'agent' })).toThrow(CanvasError)
      expect(ctx.canvasContext.formatView(session)).toContain('<canvas-view')

      const traj = ctx.canvasContext.exportTrajectory(session, ['src/auth/session.ts', 'src/unopened.ts'])
      expect(traj.unfoldCount).toBeGreaterThanOrEqual(2)
      expect(traj.evictCount).toBeGreaterThanOrEqual(1)
      expect(traj.foldCount).toBe(3)
      expect(traj.pinCount).toBe(2)
      expect(traj.noteCount).toBeGreaterThanOrEqual(2)
      expect(traj.contextHitRate).toBe(0.5)
      expect(ctx.canvasContext.exportTrajectory(session).contextHitRate).toBe(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('covers strict working-set demotion, renderCoarser fallbacks, retainRecentSteps=0, and idle summary refresh routes', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)

    // Uninitialized service `getView` fallback.
    const uninit = new CanvasContextServiceImpl(new Context(), { budgetTokens: 1200 })

    // Strict working-set cap (`budgetTokens` set without `epochTriggerTokens`), `retainRecentSteps: 0`, `enableSystemMap: false`.
    const harness = await createTestHarness({
      budgetTokens: 200,
      evictCooldownSteps: 0,
      retainRecentSteps: 0,
      enableSystemMap: false,
      refreshSummariesWhenIdle: true,
    }, ws)
    try {
      const { ctx } = harness
      const s0 = ctx.sessions.create(brandString<SessionId>('ctx-strict-s0'))
      expect(uninit.getView(s0).budgetTokens).toBe(1200)
      await ctx.canvas.ensureIndexed(ws)

      // Under watermark -> no-op.
      const noopEvict = await ctx.canvasContext.enforceBudget(s0, ws)
      expect(noopEvict.evicted).toEqual([])

      // Warm source entry (`attn = 0.3`) that demotes to `module` (`coarse.estimatedTokens < entry.tokens`),
      // warm deleted node (`CanvasError` in `renderCoarser` -> falls back to `map`),
      // and unreachable focus target (`Infinity` -> `-1` distance).
      const modInvoice = nid('mod:src/billing/invoice.ts')
      const invoiceSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modInvoice, to: 'source', reason: 'inv' }),
      )
      const evInv = s0.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: cid('inv-src'),
          content: [{ type: 'text', text: `${invoiceSrc.text}\n${'pad '.repeat(250)}` }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })

      ctx.canvasContext.recordUnfold(s0, {
        workspaceRoot: ws,
        result: { ...invoiceSrc, estimatedTokens: 400 },
        reason: 'inv',
        surfaceSeq: evInv.seq,
      })
      ctx.canvasContext.recordUnfold(s0, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: nid('sym:src/ghost.ts#gone'),
          kind: 'function',
          resolvedLevel: 'source',
          text: 'ghost',
          estimatedTokens: 200,
          stale: false,
          budgetExceeded: false,
        },
        reason: 'ghost',
      })
      // Inject attention scores (`0.3` for both) + unreachable focus node so `distancesFrom` returns `Infinity`.
      const viewNow = ctx.canvasContext.getView(s0)
      appendPluginRecord(s0, CANVAS_SNAPSHOT_RECORD, {
        action: 'focus',
        state: {
          ...viewNow,
          focus: [nid('mod:src/billing/ledger.ts')],
          attention: {
            [modInvoice]: 0.3,
            'sym:src/ghost.ts#gone': 0.25,
          },
        },
      })

      const strictEvict = await ctx.canvasContext.enforceBudget(s0, ws)
      expect(strictEvict.evicted.some(e => e.node === modInvoice && e.toLevel === 'module')).toBe(true)
      expect(strictEvict.evicted.some(e => e.node === 'sym:src/ghost.ts#gone' && e.toLevel === 'map')).toBe(true)

      // Non-canvas error inside `renderCoarser` rethrows cleanly; `coarse.estimatedTokens >= entry.tokens` falls back to `map`.
      const sTiny = ctx.sessions.create(brandString<SessionId>('ctx-tiny-coarse'))
      ctx.canvasContext.recordUnfold(sTiny, {
        workspaceRoot: ws,
        result: { ...invoiceSrc, estimatedTokens: 41 },
        reason: 'tiny-tokens',
      })
      appendPluginRecord(sTiny, CANVAS_SNAPSHOT_RECORD, {
        action: 'focus',
        state: {
          ...ctx.canvasContext.getView(sTiny),
          budgetTokens: 20,
          attention: { [modInvoice]: 0.3 },
        },
      })
      const tinyEvict = await ctx.canvasContext.enforceBudget(sTiny, ws)
      expect(tinyEvict.evicted[0]?.toLevel).toBe('map')

      // All entries pinned while over budget -> returns empty eviction cleanly.
      const sPinned = ctx.sessions.create(brandString<SessionId>('ctx-all-pinned'))
      ctx.canvasContext.recordUnfold(sPinned, {
        workspaceRoot: ws,
        result: { ...invoiceSrc, estimatedTokens: 500 },
        reason: 'pinned-big',
      })
      ctx.canvasContext.setPinned(sPinned, modInvoice, true)
      const pinnedEvict = await ctx.canvasContext.enforceBudget(sPinned, ws)
      expect(pinnedEvict.evicted).toEqual([])

      // Also cover `compactPayload` when `seq` is non-`tool/result` or replacement >= shadowed,
      // large `source` fold directly to `map` (`replacedSeqs.push` in `to === undefined`),
      // `resolvePayloadSeq` missing `callId` fallback (`return undefined`),
      // `setPinned(..., false)` on unopened node (`reason: 'unpinned'`),
      // `enforceBudget` with `nextLevel === 'map'` (both with and without live `surfaceSeq`),
      // `enforceBudget` with `attention === undefined` and note protected terms (`node` + `<4`/`>=4` tokens),
      // `refreshAttention` with tied scores and block-only attention (`topFocus.length === 0`),
      // and `exportTrajectory` on `seg:*`, `sym:*` without `#`, `blk:*`, global note, and non-canvas plugin records.
      const sEdge = ctx.sessions.create(brandString<SessionId>('ctx-compact-edge'))
      const userEv = sEdge.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'u' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      ctx.canvasContext.recordUnfold(sEdge, { workspaceRoot: ws, result: invoiceSrc, reason: 'u-seq', surfaceSeq: userEv.seq })
      await ctx.canvasContext.fold(sEdge, { workspaceRoot: ws, node: modInvoice })

      const tinyToolEv = sEdge.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('tiny-t'), content: [{ type: 'text', text: 'x' }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(sEdge, { workspaceRoot: ws, result: invoiceSrc, reason: 'tiny-seq', surfaceSeq: tinyToolEv.seq })
      await ctx.canvasContext.fold(sEdge, { workspaceRoot: ws, node: modInvoice })

      // Large `source` fold directly to `map` (`to === undefined`) + missing `callId` lookup in `resolvePayloadSeq`.
      const bigFoldEv = sEdge.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('big-fold-map'), content: [{ type: 'text', text: 'z'.repeat(1600) }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(sEdge, { workspaceRoot: ws, result: invoiceSrc, reason: 'big-map', surfaceSeq: bigFoldEv.seq })
      const directMapFold = await ctx.canvasContext.fold(sEdge, { workspaceRoot: ws, node: modInvoice })
      expect(directMapFold.replacedSeqs).toEqual([bigFoldEv.seq])

      ctx.canvasContext.recordUnfold(sEdge, { workspaceRoot: ws, result: invoiceSrc, reason: 'missing-call', callId: 'absent-call-id' })
      await ctx.canvasContext.fold(sEdge, { workspaceRoot: ws, node: modInvoice })
      ctx.canvasContext.setPinned(sEdge, nid('mod:src/unopened.ts'), false)

      // Cold `module` eviction to `map` (with live `surfaceSeq` and without `surfaceSeq`) + `attention: undefined` + notes!
      const sMapEvict = ctx.sessions.create(brandString<SessionId>('ctx-map-evict'))
      const modAuth = nid('mod:src/auth/session.ts')
      const authMod = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'module', reason: 'm1' }))
      const invMod = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modInvoice, to: 'module', reason: 'm2' }))
      const evMap1 = sMapEvict.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('map-ev1'), content: [{ type: 'text', text: 'm'.repeat(1600) }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(sMapEvict, {
        workspaceRoot: ws,
        result: { ...authMod, estimatedTokens: 150 },
        reason: 'm1',
        surfaceSeq: evMap1.seq,
      })
      ctx.canvasContext.recordUnfold(sMapEvict, {
        workspaceRoot: ws,
        result: { ...invMod, estimatedTokens: 150 },
        reason: 'm2',
      })
      ctx.canvasContext.addNote(sMapEvict, { node: modAuth, text: 'ok tok_ valid', author: 'agent' })
      ctx.canvasContext.addNote(sMapEvict, { text: 'hi global', author: 'user' })
      const mapEvicted = await ctx.canvasContext.enforceBudget(sMapEvict, ws)
      expect(mapEvicted.evicted.every(e => e.toLevel === 'map')).toBe(true)

      // Warm `source` without `surfaceSeq` (`outcome === undefined`) + warm `blk:auth` (`coarse.span === undefined`).
      const sNoSeqCoarse = ctx.sessions.create(brandString<SessionId>('ctx-noseq-coarse'))
      ctx.canvasContext.recordUnfold(sNoSeqCoarse, {
        workspaceRoot: ws,
        result: { ...invoiceSrc, estimatedTokens: 300 },
        reason: 'warm-noseq',
      })
      ctx.canvasContext.recordUnfold(sNoSeqCoarse, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: nid('blk:auth'),
          kind: 'block',
          resolvedLevel: 'source',
          text: 'synthetic block source',
          estimatedTokens: 300,
          stale: false,
          budgetExceeded: false,
        },
        reason: 'warm-blk-noseq',
      })
      appendPluginRecord(sNoSeqCoarse, CANVAS_SNAPSHOT_RECORD, {
        action: 'focus',
        state: {
          ...ctx.canvasContext.getView(sNoSeqCoarse),
          attention: { [modInvoice]: 0.3, 'blk:auth': 0.25 },
        },
      })
      const noseqCoarseRes = await ctx.canvasContext.enforceBudget(sNoSeqCoarse, ws)
      expect(noseqCoarseRes.evicted.some(e => e.toLevel === 'module')).toBe(true)

      // Trajectory edge cases (`seg:*`, `sym:*` without `#`, `blk:*` at `source` without `span`, global note, unrelated plugin record).
      const sTraj = ctx.sessions.create(brandString<SessionId>('ctx-traj-edges'))
      appendPluginRecord(sTraj, 'plugin:other/noop' as never, { x: 1 } as never)
      appendPluginRecord(sTraj, CANVAS_SNAPSHOT_RECORD, {
        action: 'unfold',
        state: {
          indexVersion: 1,
          budgetTokens: 200,
          usedTokens: 90,
          entries: {
            'seg:src/auth/session.ts#verifyToken@1': {
              node: nid('seg:src/auth/session.ts#verifyToken@1'),
              level: 'source',
              tokens: 30,
              pinned: false,
              lastAccessStep: 1,
              reason: 'seg',
            },
            'sym:src/billing/invoice.ts': {
              node: nid('sym:src/billing/invoice.ts'),
              level: 'source',
              tokens: 30,
              pinned: false,
              lastAccessStep: 2,
              reason: 'sym-no-hash',
            },
            'blk:auth': {
              node: nid('blk:auth'),
              level: 'source',
              tokens: 30,
              pinned: false,
              lastAccessStep: 3,
              reason: 'blk-src',
            },
          },
          focus: [],
          notes: [],
        },
      })
      ctx.canvasContext.addNote(sTraj, { text: 'global trajectory note', author: 'user' })
      const edgeTraj = ctx.canvasContext.exportTrajectory(sTraj, ['src/auth/session.ts', 'src/billing/invoice.ts'])
      expect(edgeTraj.contextHitRate).toBe(1)

      // `maxFocusHistory: 1`, `evictCooldownSteps: 2` with no prior evict (`stepsSinceLastEvict -> Infinity`),
      // `retainRecentSteps: 3` with only 1 `step/start` (`protectedRecentCutoffSeq -> 0`),
      // `sameStringSet` same size (`1 === 1`) with different block IDs,
      // `coarsenOlderNonCanvasToolResults` when `seq >= cutoffSeq` & when `compactPayload` returns `undefined`,
      // and `refreshAttention` with tied scores & block-only attention (`topFocus.length === 0`).
      const h2 = await createTestHarness({
        budgetTokens: 2000,
        epochTriggerTokens: 500,
        evictCooldownSteps: 2,
        retainRecentSteps: 3,
        maxFocusHistory: 1,
        refreshSummariesWhenIdle: false,
      }, ws, { maxMapBlocks: 1 })
      try {
        const sH2 = h2.ctx.sessions.create(brandString<SessionId>('ctx-h2'))
        await h2.ctx.systemPrompt.assemble({ session: sH2 })
        // Pin the OTHER block so `maxMapBlocks: 1` swaps `[blk:auth]` -> `[blk:billing]` (`sameStringSet` returns `false`).
        h2.ctx.canvasContext.setPinned(sH2, nid('blk:auth'), true)
        await h2.ctx.systemPrompt.assemble({ session: sH2 })
        h2.ctx.canvasContext.setPinned(sH2, nid('blk:billing'), true)
        await h2.ctx.systemPrompt.assemble({ session: sH2 })

        // `maxFocusHistory: 1` cap hit when focusing multiple nodes.
        const fRes = await h2.ctx.canvas.focus(h2.ctx.canvas.resolveFocus({ workspaceRoot: ws, query: 'verifyToken' }))
        h2.ctx.canvasContext.recordFocus(sH2, { workspaceRoot: ws, result: fRes })
        expect(h2.ctx.canvasContext.getView(sH2).focus).toHaveLength(1)

        // Mock `computeAttention` on a cold-focus session (`focus: []`) with tied non-block and block-only scores.
        const sColdFocus = h2.ctx.sessions.create(brandString<SessionId>('ctx-cold-focus'))
        sColdFocus.append(
          'user/message',
          createUserMessage({
            content: [{
              type: 'text',
              text: [
                'Round 1 — Investigate `@deepseek-ai/dsh-token-meter` and `---`',
                'and `@deepseek-ai/dsh-compaction-tool-result-pruner` (`SurfaceShadowAudit`)',
              ].join(' '),
            }],
            source: { kind: 'user' },
          }),
          { surfaceOp: 'append' },
        )
        const harvested = collectSessionAttentionSeeds(sColdFocus, h2.ctx.canvasContext.getView(sColdFocus), ws)
        expect(harvested.some(s => s.query?.includes('token-meter'))).toBe(true)
        expect(harvested.some(s => s.query?.includes('compaction-tool-result-pruner'))).toBe(true)
        expect(harvested.some(s => s.query?.includes('SurfaceShadowAudit'))).toBe(true)
        const attnSpy = vi.spyOn(h2.ctx.canvas, 'computeAttention')
        attnSpy.mockResolvedValueOnce({ 'blk:auth': 1.0 })
        await h2.ctx.canvasContext.refreshAttention(sColdFocus, ws)
        expect(h2.ctx.canvasContext.getView(sColdFocus).focus).toEqual([])
        attnSpy.mockResolvedValueOnce({ 'mod:b.ts': 0.8, 'mod:a.ts': 0.8 })
        await h2.ctx.canvasContext.refreshAttention(sColdFocus, ws)
        expect(h2.ctx.canvasContext.getView(sColdFocus).focus).toEqual([nid('mod:a.ts')])
        // Once `focus` is non-empty, `refreshAttention` does not overwrite it with inferred lexical guesses!
        attnSpy.mockResolvedValueOnce({ 'mod:noisy.ts': 0.99 })
        await h2.ctx.canvasContext.refreshAttention(sH2, ws)
        expect(h2.ctx.canvasContext.getView(sH2).focus).not.toContain('mod:noisy.ts')
        attnSpy.mockRestore()

        // Session with 1 `step/start` (< `retainRecentSteps: 3`) and no prior evict (`stepsSinceLastEvict` -> `Infinity`).
        const sFewSteps = h2.ctx.sessions.create(brandString<SessionId>('ctx-few-steps'))
        sFewSteps.append('step/start', { turn: 1, step: 1 })
        sFewSteps.append('step/end', { turn: 1, step: 1 })
        h2.ctx.canvasContext.recordUnfold(sFewSteps, { workspaceRoot: ws, result: authMod, reason: 'scan-unfold' })
        const measureSpy = vi.spyOn(h2.ctx.tokenMeter, 'measure').mockReturnValueOnce({ totalTokens: 600 } as never)
        const fewRes = await h2.ctx.canvasContext.enforceBudget(sFewSteps, ws)
        measureSpy.mockRestore()
        expect(fewRes.prunedToolResults).toBe(0)

        // `retainRecentSteps: 0` during `epochPressure` (`protectedRecentCutoffSeq` returns `Infinity`),
        // `sameStringSet` different sizes (`2 !== 3` when new block is added with default `maxMapBlocks: 64`),
        // non-`tool/result` surface event (`user/message`) skipped in `coarsenOlderNonCanvasToolResults`,
        // plus `compactPayload` returning `undefined` inside `coarsenOlderNonCanvasToolResults` via mocked `estimateMessage`.
        const h3 = await createTestHarness({
          budgetTokens: 2000,
          epochTriggerTokens: 500,
          evictCooldownSteps: 0,
          retainRecentSteps: 0,
          enableSystemMap: true,
          refreshSummariesWhenIdle: false,
        }, ws)
        try {
          const sH3 = h3.ctx.sessions.create(brandString<SessionId>('ctx-h3'))
          await h3.ctx.systemPrompt.assemble({ session: sH3 })
          await mkdir(join(ws, 'src', 'ExtraBlockDir'), { recursive: true })
          await writeFile(join(ws, 'src', 'ExtraBlockDir', 'extra.ts'), 'export function extraFn(): number { return 7 }\n', 'utf8')
          sH3.append('workspace/changes', { turn: 1 })
          await h3.ctx.systemPrompt.assemble({ session: sH3, signal: new AbortController().signal })

          sH3.append(
            'user/message',
            createUserMessage({ content: [{ type: 'text', text: 'surface user msg' }], source: { kind: 'user' } }),
            { surfaceOp: 'append' },
          )
          sH3.append('tool/call', { turn: 1, step: 1, callId: cid('g-h3'), name: 'grep', arguments: '{}' })
          sH3.append('tool/result', {
            turn: 1,
            step: 1,
            message: createToolResultMessage({
              callId: cid('g-h3'),
              content: [{ type: 'text', text: Array.from({ length: 55 }, (_, i) => `f_${String(i)}:${'q'.repeat(45)}`).join('\n') }],
              isError: false,
            }),
          }, { surfaceOp: 'append' })
          const estSpy = vi.spyOn(h3.ctx.tokenMeter, 'estimateMessage').mockReturnValue(10)
          await h3.ctx.canvasContext.enforceBudget(sH3, ws)
          estSpy.mockRestore()
        } finally {
          await h3.cleanup()
        }
      } finally {
        await h2.cleanup()
      }

      // Idle summary refresh routes with real streaming mock (`report.updated > 0`, `report.updated === 0`, and aborted disposal)!
      ctx.provide('llm', {
        async *stream() {
          yield { type: 'text-delta', index: 0, text: 'Synthesized block contract via session fallback route.' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      })

      const makeAgent = (overrides: {
        current?: ModelSelection | undefined
        header?: { provider: string; model: string } | undefined
        options?: { provider?: string; model?: string }
      }): Agent => {
        vi.spyOn(s0, 'requestHeader').mockImplementation(
          () => (overrides.header === undefined ? undefined : { config: overrides.header }),
        )
        return {
          id: s0.id,
          session: s0,
          model: { current: () => overrides.current },
          options: overrides.options ?? {},
        } as never
      }

      // Status `running` is a no-op.
      ctx.emit('agent/status', { agent: makeAgent({}), status: 'running' } as never)

      // 1) `agent.model.current()` route updates stale blocks (`report.updated > 0`) + concurrent duplicate ignored.
      ctx.emit('agent/status', {
        agent: makeAgent({ current: { provider: 'mock-llm', model: 'm1' } }),
        status: 'idle',
      } as never)
      ctx.emit('agent/status', {
        agent: makeAgent({ current: { provider: 'mock-llm', model: 'm1' } }),
        status: 'idle',
      } as never)
      await (ctx.canvasContext as CanvasContextServiceImpl).whenSummariesSettled(ws)

      // 2) `session.requestHeader()` route when already fresh (`report.updated === 0`).
      ctx.emit('agent/status', {
        agent: makeAgent({ header: { provider: 'mock-llm', model: 'm2' } }),
        status: 'idle',
      } as never)
      await (ctx.canvasContext as CanvasContextServiceImpl).whenSummariesSettled(ws)

      // 3) `agent.options` route.
      ctx.emit('agent/status', {
        agent: makeAgent({ options: { provider: 'mock-llm', model: 'm3' } }),
        status: 'idle',
      } as never)
      await (ctx.canvasContext as CanvasContextServiceImpl).whenSummariesSettled(ws)

      // 4) Failure path logs warning without unhandled rejection (Error, non-Error, and aborted lifecycle).
      const spyRefresh = vi.spyOn(ctx.canvas, 'refreshSummaries').mockRejectedValueOnce(new Error('llm boom'))
      ctx.emit('agent/status', { agent: makeAgent({}), status: 'idle' } as never)
      await (ctx.canvasContext as CanvasContextServiceImpl).whenSummariesSettled(ws)

      spyRefresh.mockRejectedValueOnce('string boom')
      ctx.emit('agent/status', { agent: makeAgent({}), status: 'idle' } as never)
      await (ctx.canvasContext as CanvasContextServiceImpl).whenSummariesSettled(ws)

      spyRefresh.mockImplementationOnce(
        (_root, opts) => new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted during shutdown'))
          }, { once: true })
        }),
      )
      ctx.emit('agent/status', { agent: makeAgent({}), status: 'idle' } as never)
      await new Promise(resolve => setTimeout(resolve, 10))
      await harness.cleanup()
      spyRefresh.mockRestore()
    } finally {
      await harness.cleanup()
    }
  })

  it('seeds PPR from incoming pre-step user prompts, coarsens unpinned read outputs, and preserves pinned items in multi-item canvas_focus slices', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)

    // 1. Direct unit check on `coarsenReadToolText` across compact, <=36-line, compressible, and incompressible inputs.
    const { coarsenReadToolText } = await import('../src/scheduler.ts')
    expect(coarsenReadToolText('short')).toBeUndefined()
    expect(coarsenReadToolText(`${'x'.repeat(2500)}\n... [canvas-epoch: 10 older file lines coarsened] ...`)).toBeUndefined()
    expect(coarsenReadToolText(Array.from({ length: 20 }, () => 'x'.repeat(150)).join('\n'))).toBeUndefined()
    expect(coarsenReadToolText([
      ...Array.from({ length: 16 }, () => 'h'.repeat(160)),
      ...Array.from({ length: 12 }, () => 'm'),
      ...Array.from({ length: 10 }, () => 't'.repeat(160)),
    ].join('\n'))).toBeUndefined()
    const coarsenedRead = coarsenReadToolText(Array.from({ length: 80 }, (_, i) => `${String(i + 1)}: ${'r'.repeat(45)}`).join('\n'))
    expect(coarsenedRead).toContain('[canvas-epoch:')

    const harness = await createTestHarness({
      budgetTokens: 350,
      epochTriggerTokens: 500,
      evictCooldownSteps: 0,
      retainRecentSteps: 0,
      enableSystemMap: true,
    }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-turn1-multi'))
      await ctx.canvas.ensureIndexed(ws)

      const fakeAgent = { id: session.id, session } as Agent
      const selection: ModelSelection = { provider: 'mock', model: 'mock-1' }

      // 2. Turn 1 Step 1: `agent/pre-step` receives uncommitted `payload.messages` (steering notice + user prompt with diagnostic path)
      // BEFORE `user/message` is appended to `session`, seeding PPR attention immediately!
      await ctx.systemPrompt.assemble({ session }) // prime `sessionMapCache` before prompt arrives
      const steeringMsg = createUserMessage({
        content: [{ type: 'text', text: '[canvas-steering] notice' }],
        source: { kind: 'canvas-steering' as 'user' },
      })
      const turn1Prompt = createUserMessage({
        content: [{ type: 'text', text: 'Fix invoice bug at src/billing/invoice.ts:4:2 in createInvoice' }],
        source: { kind: 'user' },
      })
      await ctx.waterfall(
        scopeTarget(fakeAgent, fakeAgent),
        'agent/pre-step',
        {
          agent: fakeAgent,
          messages: [turn1Prompt, steeringMsg],
          turn: 1,
          step: 1,
          signal: new AbortController().signal,
          modelSelection: selection,
        },
        () => Promise.resolve({ kind: 'enter' as const, messages: [turn1Prompt, steeringMsg] }),
      )
      expect(ctx.canvasContext.getView(session).attention?.['mod:src/billing/invoice.ts']).toBeGreaterThan(0)

      // Turn 2 Step 1 (`promptSeededSessions.has(session) === true`) + punctuation-only prompt (`query === undefined`).
      const punctPrompt = createUserMessage({
        content: [{ type: 'text', text: '   ...   ' }],
        source: { kind: 'user' },
      })
      await ctx.waterfall(
        scopeTarget(fakeAgent, fakeAgent),
        'agent/pre-step',
        { agent: fakeAgent, messages: [punctPrompt], turn: 2, step: 1, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [punctPrompt] }),
      )

      // 3. `coarsenOlderNonCanvasToolResults` coarsens unpinned oversized `read` while protecting pinned `read`!
      const sReadEpoch = ctx.sessions.create(brandString<SessionId>('ctx-read-epoch'))
      ctx.canvasContext.setPinned(sReadEpoch, nid('mod:src/auth/session.ts'), true)
      const pinnedReadBody = `<path>src/auth/session.ts</path>\n${Array.from({ length: 75 }, (_, i) => `${String(i + 1)}: ${'p'.repeat(45)}`).join('\n')}`
      const unpinnedReadBody = `<path>src/billing/ledger.ts</path>\n${Array.from({ length: 75 }, (_, i) => `${String(i + 1)}: ${'u'.repeat(45)}`).join('\n')}`
      sReadEpoch.append('tool/call', { turn: 1, step: 1, callId: cid('r-pinned'), name: 'read', arguments: '{}' })
      const evPinnedRead = sReadEpoch.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('r-pinned'), content: [{ type: 'text', text: pinnedReadBody }], isError: false }),
      }, { surfaceOp: 'append' })
      sReadEpoch.append('tool/call', { turn: 1, step: 1, callId: cid('r-unpinned'), name: 'read', arguments: '{}' })
      const evUnpinnedRead = sReadEpoch.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('r-unpinned'), content: [{ type: 'text', text: unpinnedReadBody }], isError: false }),
      }, { surfaceOp: 'append' })
      const readSweep = await ctx.canvasContext.enforceBudget(sReadEpoch, ws)
      expect(readSweep.prunedToolResults).toBe(1)
      expect(sReadEpoch.surface.nodes).toContain(evPinnedRead.seq)
      expect(sReadEpoch.surface.nodes).not.toContain(evUnpinnedRead.seq)

      // 4. Multi-item `canvas_focus` slice sharing ONE `callId` / `surfaceSeq`:
      //    - pinned module with `span` (retained via `unfold(..., lines)`),
      //    - pinned block without `span` (retained via `unfold` without `lines`),
      //    - warm `source` module (`attn = 0.3`, demoted to `module`),
      //    - cold `module` (`attn = 0`, dropped to `map`).
      const sMulti = ctx.sessions.create(brandString<SessionId>('ctx-multi-focus'))
      sMulti.append('tool/call', { turn: 1, step: 1, callId: cid('mf-1'), name: 'canvas_focus', arguments: '{}' })
      const evMulti = sMulti.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('mf-1'), content: [{ type: 'text', text: 'f'.repeat(3200) }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordFocus(sMulti, {
        workspaceRoot: ws,
        callId: 'mf-1',
        result: {
          indexVersion: 1,
          query: 'auth',
          focusNodes: [nid('mod:src/auth/session.ts')],
          attention: {},
          items: [
            {
              node: nid('mod:src/auth/session.ts'),
              kind: 'module',
              level: 'source',
              hop: 0,
              attention: 0.9,
              estimatedTokens: 120,
              text: 'auth src',
              span: { path: 'src/auth/session.ts', startLine: 1, endLine: 4 },
            },
            {
              node: nid('blk:auth'),
              kind: 'block',
              level: 'block',
              hop: 1,
              attention: 0.8,
              estimatedTokens: 40,
              text: 'blk auth',
            },
            {
              node: nid('mod:src/billing/invoice.ts'),
              kind: 'module',
              level: 'source',
              hop: 1,
              attention: 0.3,
              estimatedTokens: 260,
              text: 'invoice src',
              span: { path: 'src/billing/invoice.ts', startLine: 1, endLine: 6 },
            },
            {
              node: nid('mod:src/billing/ledger.ts'),
              kind: 'module',
              level: 'module',
              hop: 2,
              attention: 0.01,
              estimatedTokens: 180,
              text: 'ledger mod',
            },
          ],
          estimatedTokens: 600,
          truncated: false,
          text: 'f'.repeat(3200),
        },
      })
      ctx.canvasContext.setPinned(sMulti, nid('mod:src/auth/session.ts'), true)
      ctx.canvasContext.setPinned(sMulti, nid('blk:auth'), true)
      appendPluginRecord(sMulti, CANVAS_SNAPSHOT_RECORD, {
        action: 'focus',
        state: {
          ...ctx.canvasContext.getView(sMulti),
          attention: {
            'mod:src/auth/session.ts': 0.9,
            'blk:auth': 0.8,
            'mod:src/billing/invoice.ts': 0.3,
            'mod:src/billing/ledger.ts': 0.01,
          },
        },
      })
      const multiEvict = await ctx.canvasContext.enforceBudget(sMulti, ws)
      expect(multiEvict.evicted).toHaveLength(2)
      expect(sMulti.surface.nodes).not.toContain(evMulti.seq)
      const afterMultiView = ctx.canvasContext.getView(sMulti)
      expect(afterMultiView.entries['mod:src/auth/session.ts']?.level).toBe('source')
      expect(afterMultiView.entries['blk:auth']?.level).toBe('block')
      expect(afterMultiView.entries['mod:src/billing/invoice.ts']?.level).toBe('module')
      expect(afterMultiView.entries['mod:src/billing/ledger.ts']).toBeUndefined()

      // Also cover multi-item slice where `mapDropped.length === 0` AND `compactPayload` returns `undefined` (tiny surface text)!
      const sMultiTiny = ctx.sessions.create(brandString<SessionId>('ctx-multi-tiny'))
      sMultiTiny.append('tool/call', { turn: 1, step: 1, callId: cid('mf-tiny'), name: 'canvas_focus', arguments: '{}' })
      sMultiTiny.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('mf-tiny'), content: [{ type: 'text', text: 'tiny' }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordFocus(sMultiTiny, {
        workspaceRoot: ws,
        callId: 'mf-tiny',
        result: {
          indexVersion: 1,
          query: 'auth',
          focusNodes: [nid('blk:auth')],
          attention: {},
          items: [
            { node: nid('blk:auth'), kind: 'block', level: 'block', hop: 0, attention: 0.9, estimatedTokens: 100, text: 'blk' },
            { node: nid('mod:src/billing/invoice.ts'), kind: 'module', level: 'source', hop: 1, attention: 0.3, estimatedTokens: 350, text: 'inv' },
          ],
          estimatedTokens: 450,
          truncated: false,
          text: 'tiny',
        },
      })
      ctx.canvasContext.setPinned(sMultiTiny, nid('blk:auth'), true)
      appendPluginRecord(sMultiTiny, CANVAS_SNAPSHOT_RECORD, {
        action: 'focus',
        state: {
          ...ctx.canvasContext.getView(sMultiTiny),
          attention: { 'blk:auth': 0.9, 'mod:src/billing/invoice.ts': 0.3 },
        },
      })
      const tinyMultiEvict = await ctx.canvasContext.enforceBudget(sMultiTiny, ws)
      expect(tinyMultiEvict.evicted).toHaveLength(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('prevents <canvas-map> churn on capped monorepos, seeds map cache across session resume, honors cooldown above 1.4x tokens, and reclaims superseded runtime-context snapshots', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({
      budgetTokens: 2000,
      epochTriggerTokens: 500,
      evictCooldownSteps: 3,
      retainRecentSteps: 0,
      enableSystemMap: true,
      refreshSummariesWhenIdle: false,
    }, ws, { maxMapBlocks: 1 })
    try {
      const { ctx } = harness
      await ctx.canvas.ensureIndexed(ws)

      // 1) Session resumed with structured `form: 'snapshot'` `sections` and missing `blocks=` fallback.
      const sNoMap = ctx.sessions.create(brandString<SessionId>('ctx-resume-nomap'))
      sNoMap.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>no map here</system-reminder>' }],
          source: {
            kind: 'runtime-context',
            form: 'snapshot',
            sections: [{ name: 'working-directory:current', text: 'cwd' }],
          } as never,
        }),
        { surfaceOp: 'append' },
      )
      await ctx.systemPrompt.assemble({ session: sNoMap })

      const sStructuredNoTag = ctx.sessions.create(brandString<SessionId>('ctx-resume-structured-empty'))
      sStructuredNoTag.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>plain</system-reminder>' }],
          source: {
            kind: 'runtime-context',
            form: 'snapshot',
            sections: [{ name: 'canvas:map', text: 'plain-without-tag' }],
          } as never,
        }),
        { surfaceOp: 'append' },
      )
      await ctx.systemPrompt.assemble({ session: sStructuredNoTag })

      const sHeaderless = ctx.sessions.create(brandString<SessionId>('ctx-resume-headerless'))
      sHeaderless.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: '<system-reminder>\n<canvas-map>\n[blk:auth] Auth\n</canvas-map>\n</system-reminder>' }],
          source: { kind: 'runtime-context' as 'user' },
        }),
        { surfaceOp: 'append' },
      )
      await ctx.systemPrompt.assemble({ session: sHeaderless })

      const sResumed = ctx.sessions.create(brandString<SessionId>('ctx-resume-seeded'))
      const seededMap = '<canvas-map blocks=2>\n[blk:auth] Auth block\n... (1 lower-centrality blocks omitted)\n</canvas-map>'
      const oldRt1 = sResumed.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `<system-reminder>\n<canvas-map>\n[blk:legacy] Legacy\n</canvas-map>\n${'old-snapshot '.repeat(220)}\n</system-reminder>` }],
          source: { kind: 'runtime-context' as 'user' },
        }),
        { surfaceOp: 'append' },
      )
      const oldRtTiny = sResumed.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: 'tiny' }],
          source: { kind: 'runtime-context' as 'user' },
        }),
        { surfaceOp: 'append' },
      )
      const latestRt = sResumed.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `<system-reminder>\n${seededMap}\n</system-reminder>` }],
          source: {
            kind: 'runtime-context',
            form: 'snapshot',
            sections: [
              { name: 'working-directory:current', text: 'cwd' },
              { name: 'canvas:map', text: seededMap },
            ],
          } as never,
        }),
        { surfaceOp: 'append' },
      )

      // Intra-turn assembly reuses seeded `<canvas-map>` verbatim even if PPR shifts `blk:billing` to 0.95!
      const attnSpy = vi.spyOn(ctx.canvas, 'computeAttention').mockResolvedValue({ 'blk:billing': 0.95 })
      sResumed.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'check createInvoice' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      const intraTurn = await ctx.systemPrompt.assemble({ session: sResumed })
      const intraMap = intraTurn.contexts.find(c => c.name === 'canvas:map')?.text
      expect(intraMap).toBe(seededMap)

      // Same-size different-pin check (`sameStringSet`: `{blk:auth}` vs `{blk:billing}`) triggers update!
      ctx.canvasContext.setPinned(sResumed, nid('blk:auth'), true)
      await ctx.systemPrompt.assemble({ session: sResumed })
      ctx.canvasContext.setPinned(sResumed, nid('blk:auth'), false)
      ctx.canvasContext.setPinned(sResumed, nid('blk:billing'), true)
      await ctx.systemPrompt.assemble({ session: sResumed })
      ctx.canvasContext.setPinned(sResumed, nid('blk:billing'), false)

      // Incoming user turn (`agent/pre-step`) on resumed session preserves seeded cache when hot block is already visible,
      // and re-anchors when primary block (`>= 0.85`) was omitted from `prev.blocks`!
      const fakeAgent = { id: sResumed.id, session: sResumed } as Agent
      const selection: ModelSelection = { provider: 'mock', model: 'mock-1' }
      const newTurnMsg = createUserMessage({
        content: [{ type: 'text', text: 'Switch subsystem to billing invoice' }],
        source: { kind: 'user' },
      })
      attnSpy.mockResolvedValue({ 'blk:auth': 0.95 })
      await ctx.systemPrompt.assemble({ session: sResumed })
      attnSpy.mockResolvedValue({ 'blk:billing': 0.95 })
      await ctx.waterfall(
        scopeTarget(fakeAgent, fakeAgent),
        'agent/pre-step',
        { agent: fakeAgent, messages: [newTurnMsg], turn: 2, step: 1, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [newTurnMsg] }),
      )
      attnSpy.mockRestore()

      // Superseded `oldRt1` was reclaimed with `source.kind === 'canvas-steering'` (NEVER `'runtime-context'`),
      // `oldRtTiny` skipped, and `latestRt` preserved!
      expect(sResumed.surface.nodes).not.toContain(oldRt1.seq)
      expect(sResumed.surface.nodes).toContain(oldRtTiny.seq)
      expect(sResumed.surface.nodes).toContain(latestRt.seq)
      const replacementEv = sResumed.snapshotEvents().find(
        ev => ev.type === 'user/message' && ev.sourceEventSeqs?.includes(oldRt1.seq) === true,
      )
      expect(replacementEv?.type).toBe('user/message')
      if (replacementEv?.type === 'user/message') {
        expect(replacementEv.data.source.kind).toBe('canvas-steering')
      }

      // Even when `totalSessionTokens` is 5x `epochTriggerTokens`, `evictCooldownSteps: 3` strictly suppresses back-to-back Epoch sweeps!
      sResumed.append('step/end', { turn: 2, step: 1 })
      const measureSpy = vi.spyOn(ctx.tokenMeter, 'measure').mockReturnValueOnce({ totalTokens: 5000 } as never)
      const suppressedByCooldown = await ctx.canvasContext.enforceBudget(sResumed, ws)
      measureSpy.mockRestore()
      expect(suppressedByCooldown.prunedToolResults).toBe(0)

      // 2) Real AgentLoop turn-start order (`agent/inbox/spliced` -> `inbox.claim` -> `systemPrompt.assemble` BEFORE `agent/pre-step`):
      //    Step 1 `<canvas-map>` incorporates the incoming prompt immediately with zero duplicate `init` snapshot!
      const sInbox = ctx.sessions.create(brandString<SessionId>('ctx-inbox-order'))
      const inboxPrompt = createUserMessage({
        content: [{ type: 'text', text: 'Inspect `LEDGER_LINE_0` in `src/billing/ledger.ts` (ignore `../outside/bad.ts`)' }],
        source: { kind: 'user' },
      })
      const nonUserNotice = createUserMessage({
        content: [{ type: 'text', text: 'notice' }],
        source: { kind: 'canvas-steering', form: 'notice', summary: 'n' },
      })
      sInbox.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [nonUserNotice] })
      sInbox.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [inboxPrompt] })
      sInbox.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      const step1Assembly = await ctx.systemPrompt.assemble({ session: sInbox })
      expect(step1Assembly.contexts.find(c => c.name === 'canvas:map')?.text).toContain('[blk:billing]')
      const seqAfterAssemble = sInbox.seq
      const inboxAgent = { id: sInbox.id, session: sInbox } as Agent
      await ctx.waterfall(
        scopeTarget(inboxAgent, inboxAgent),
        'agent/pre-step',
        { agent: inboxAgent, messages: [inboxPrompt], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [inboxPrompt] }),
      )
      // `agent/pre-step` reused the exact attention computed during `systemPrompt.assemble` without appending a duplicate `init`!
      expect(sInbox.seq).toBe(seqAfterAssemble)
      sInbox.append('user/message', inboxPrompt, { surfaceOp: 'append' })

      // 3) Epoch KV-cache amortization gate + zero-marginal-cost `runtime-context` piggybacking (`c.seq >= earliestToolRewriteSeq`):
      const hAmort = await createTestHarness({
        budgetTokens: 2000,
        epochTriggerTokens: 1200,
        evictCooldownSteps: 0,
        retainRecentSteps: 0,
        enableSystemMap: false,
        refreshSummariesWhenIdle: false,
      }, ws)
      try {
        const sAmort = hAmort.ctx.sessions.create(brandString<SessionId>('ctx-amortize'))
        await hAmort.ctx.canvas.ensureIndexed(ws)
        const invSrc = await hAmort.ctx.canvas.unfold(
          hAmort.ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/billing/invoice.ts'), to: 'source', reason: 'a' }),
        )
        const authSrc = await hAmort.ctx.canvas.unfold(
          hAmort.ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/auth/session.ts'), to: 'source', reason: 'b' }),
        )
        // Small unfold (~150 tok saved) followed by a large conversation tail (~2500 tok, < 3 * 1200 = 3600):
        // `minBatchSavings = max(300, floor(2500 * 0.08)) = 300 > 150`, so Epoch sweep is deferred cleanly!
        const evSmallCanvas = sAmort.append('tool/result', {
          turn: 1,
          step: 1,
          message: createToolResultMessage({ callId: cid('am-1'), content: [{ type: 'text', text: 'c'.repeat(700) }], isError: false }),
        }, { surfaceOp: 'append' })
        hAmort.ctx.canvasContext.recordUnfold(sAmort, {
          workspaceRoot: ws,
          result: { ...invSrc, estimatedTokens: 180 },
          reason: 'small-canvas',
          surfaceSeq: evSmallCanvas.seq,
        })
        // Moderate superseded `runtime-context` (~250 tok saved < 600 standalone floor, piggybacking after `evSmallCanvas.seq`).
        const evMidRt = sAmort.append(
          'user/message',
          createUserMessage({
            content: [{ type: 'text', text: `<system-reminder>${'mid-rt '.repeat(130)}</system-reminder>` }],
            source: { kind: 'runtime-context' as 'user' },
          }),
          { surfaceOp: 'append' },
        )
        sAmort.append(
          'user/message',
          createUserMessage({
            content: [{ type: 'text', text: '<system-reminder>latest-rt</system-reminder>' }],
            source: { kind: 'runtime-context' as 'user' },
          }),
          { surfaceOp: 'append' },
        )
        // Tiny canvas unfold (`plan === undefined`) also present in `plannedCanvasGroups`.
        const evTinyCanvas = sAmort.append('tool/result', {
          turn: 1,
          step: 1,
          message: createToolResultMessage({ callId: cid('am-tiny'), content: [{ type: 'text', text: 'tiny' }], isError: false }),
        }, { surfaceOp: 'append' })
        hAmort.ctx.canvasContext.recordUnfold(sAmort, {
          workspaceRoot: ws,
          result: { ...authSrc, estimatedTokens: 40 },
          reason: 'tiny-canvas',
          surfaceSeq: evTinyCanvas.seq,
        })
        // Large tail (`totalSessionTokens` ~ 2600 < 3600, `invalidatedTailTokens` ~ 2100, `minBatchSavings` = 300, `saved` ~ 120 + 250?):
        // Make `evMidRt` initially absent on a separate deferred check first so `totalBatchSaved < 300` is verified!
        const sDefer = hAmort.ctx.sessions.create(brandString<SessionId>('ctx-defer-only'))
        const evDeferCanvas = sDefer.append('tool/result', {
          turn: 1,
          step: 1,
          message: createToolResultMessage({ callId: cid('def-1'), content: [{ type: 'text', text: 'd'.repeat(650) }], isError: false }),
        }, { surfaceOp: 'append' })
        hAmort.ctx.canvasContext.recordUnfold(sDefer, {
          workspaceRoot: ws,
          result: { ...invSrc, estimatedTokens: 160 },
          reason: 'defer-canvas',
          surfaceSeq: evDeferCanvas.seq,
        })
        sDefer.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: 'tail '.repeat(900) }], source: { kind: 'user' } }),
          { surfaceOp: 'append' },
        )
        const seqBeforeDefer = sDefer.seq
        const deferredRes = await hAmort.ctx.canvasContext.enforceBudget(sDefer, ws)
        expect(deferredRes.evicted).toEqual([])
        expect(deferredRes.prunedToolResults).toBe(0)
        expect(sDefer.seq).toBe(seqBeforeDefer)

        // Now push `sAmort` above `1200` (`< 3600`) with enough combined savings (`evSmallCanvas` + piggybacked `evMidRt` >= 300): commits!
        sAmort.append(
          'user/message',
          createUserMessage({ content: [{ type: 'text', text: 'pad '.repeat(750) }], source: { kind: 'user' } }),
          { surfaceOp: 'append' },
        )
        const amortCommit = await hAmort.ctx.canvasContext.enforceBudget(sAmort, ws)
        expect(amortCommit.evicted.length).toBeGreaterThanOrEqual(1)
        expect(amortCommit.prunedToolResults).toBe(1)
        expect(sAmort.surface.nodes).not.toContain(evMidRt.seq)
      } finally {
        await hAmort.cleanup()
      }
    } finally {
      await harness.cleanup()
    }
  })

  it('exercises selectAmortizedSurfaceCut prefix preservation, exact read pin matching, incremental trajectory cache, and safe teardown', async () => {
    expect(selectAmortizedSurfaceCut([], [], { budgetTokens: 1000, totalSessionTokens: 500, epochTriggerTokens: 800 })).toBeUndefined()
    const nodes = [
      { seq: 1, tokens: 20 },
      { seq: 2, tokens: 4000 },
      { seq: 3, tokens: 2000 },
      { seq: 4, tokens: 100 },
    ]
    const cutTrim = selectAmortizedSurfaceCut(
      nodes,
      [{ seq: 1, saved: 10 }, { seq: 3, saved: 1500 }],
      { budgetTokens: 1000, totalSessionTokens: 3000, epochTriggerTokens: 900 },
    )
    expect(cutTrim?.minSeq).toBe(3)
    const cutKeepEarly = selectAmortizedSurfaceCut(
      nodes,
      [{ seq: 1, saved: 500 }, { seq: 3, saved: 100 }],
      { budgetTokens: 1000, totalSessionTokens: 3000, epochTriggerTokens: 900 },
    )
    expect(cutKeepEarly?.minSeq).toBe(1)

    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const bigLedgerLines = Array.from({ length: 75 }, (_, i) => `${String(i + 1)}: ${'L'.repeat(45)}`).join('\n')
    await writeFile(join(ws, 'src', 'billing', 'ledger.ts'), `${bigLedgerLines}\n`, 'utf8')
    const harness = await createTestHarness({
      budgetTokens: 2000,
      epochTriggerTokens: 1000,
      evictCooldownSteps: 0,
      retainRecentSteps: 0,
      enableSystemMap: false,
      refreshSummariesWhenIdle: false,
    }, ws)
    try {
      const { ctx } = harness
      await ctx.canvas.ensureIndexed(ws)
      const session = ctx.sessions.create(brandString<SessionId>('ctx-suffix-pin'))
      const sessSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/auth/session.ts'), to: 'source', reason: 'early' }),
      )
      const ledgerSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/billing/ledger.ts'), to: 'source', reason: 'late' }),
      )

      // Early small unfold (~120 tok) before huge cold prefix; skipped so suffix cut keeps prefix KV cache intact!
      const evEarly = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('early-c'), content: [{ type: 'text', text: 'e'.repeat(650) }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: { ...sessSrc, node: nid('mod:src/billing/invoice.ts'), estimatedTokens: 180 },
        reason: 'early-keep',
        surfaceSeq: evEarly.seq,
      })

      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'cold '.repeat(2200) }], source: { kind: 'user' } }), { surfaceOp: 'append' })

      // Exercise pinned read via JSON path & `<path>` header (`{}`), unpinned mentioning pinned path (`'null'`),
      // malformed args, and out-of-order calls.
      ctx.canvasContext.setPinned(session, nid('mod:src/auth/session.ts'), true)
      session.append('tool/call', { turn: 2, step: 1, callId: cid('r-json'), name: 'read', arguments: JSON.stringify({ path: 'src/auth/session.ts' }) })
      const evJsonPinned = session.append('tool/result', {
        turn: 2,
        step: 1,
        message: createToolResultMessage({ callId: cid('r-json'), content: [{ type: 'text', text: bigLedgerLines }], isError: false }),
      }, { surfaceOp: 'append' })

      session.append('tool/call', { turn: 2, step: 1, callId: cid('r-hdr'), name: 'read', arguments: '{}' })
      const evHdrPinned = session.append('tool/result', {
        turn: 2,
        step: 1,
        message: createToolResultMessage({ callId: cid('r-hdr'), content: [{ type: 'text', text: `<path>src/auth/session.ts</path>\n${bigLedgerLines}` }], isError: false }),
      }, { surfaceOp: 'append' })

      // Out-of-order parallel tool calls (`oo-a`, `oo-b` -> results in reverse `oo-b`, `oo-a`) + malformed JSON & non-object args!
      session.append('tool/call', { turn: 2, step: 1, callId: cid('oo-a'), name: 'read', arguments: 'null' })
      session.append('tool/call', { turn: 2, step: 1, callId: cid('oo-b'), name: 'read', arguments: '{bad' })
      session.append('tool/result', {
        turn: 2,
        step: 1,
        message: createToolResultMessage({ callId: cid('oo-b'), content: [{ type: 'text', text: `mentions src/auth/session.ts\n${bigLedgerLines}` }], isError: false }),
      }, { surfaceOp: 'append' })
      session.append('tool/result', {
        turn: 2,
        step: 1,
        message: createToolResultMessage({ callId: cid('oo-a'), content: [{ type: 'text', text: `<path>src/billing/ledger.ts</path>\nsrc/auth/session.ts\n${bigLedgerLines}` }], isError: false }),
      }, { surfaceOp: 'append' })

      const evLateCanvas = session.append('tool/result', {
        turn: 2,
        step: 1,
        message: createToolResultMessage({ callId: cid('late-c'), content: [{ type: 'text', text: 'l'.repeat(2800) }], isError: false }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: { ...ledgerSrc, estimatedTokens: 700 },
        reason: 'late-drop',
        surfaceSeq: evLateCanvas.seq,
      })

      const t1 = ctx.canvasContext.exportTrajectory(session)
      const suffixSweep = await ctx.canvasContext.enforceBudget(session, ws)
      expect(suffixSweep.state.entries['mod:src/billing/invoice.ts']).toBeDefined()
      expect(suffixSweep.state.entries['mod:src/billing/ledger.ts']).toBeUndefined()
      expect(session.surface.nodes).toContain(evEarly.seq)
      expect(session.surface.nodes).toContain(evJsonPinned.seq)
      expect(session.surface.nodes).toContain(evHdrPinned.seq)
      expect(suffixSweep.prunedToolResults).toBe(2)

      const t2 = ctx.canvasContext.exportTrajectory(session, ['src/billing/ledger.ts'])
      expect(t2.totalSteps).toBeGreaterThan(t1.totalSteps)
      expect(extractCanvasTrajectory(session, 2000)).toEqual(ctx.canvasContext.exportTrajectory(session))
    } finally {
      await harness.cleanup()
    }
  })

  it('validates extended P0/P1/P2 config fields, integrates coding checks, recovery rules, model profile, and adaptive epoch scaling', async () => {
    const ws = await createSampleWorkspace()
    const invalidConfigs: Config[] = [
      { contextWindowTokens: 1000 },
      { modelParameterCountB: 0 },
      { hotAttentionFloor: 1.5 },
      { cutAmortizationFactor: 0 },
      { modelProfile: 'bogus' as 'auto' },
      { summaryRefreshTimeoutMs: 10 },
    ]
    for (const bad of invalidConfigs) {
      expect(() => new CanvasContextServiceImpl(new Context(), bad)).toThrow(CanvasError)
    }

    const harness = await createTestHarness(
      {
        budgetTokens: 2_000,
        epochTriggerTokens: 2_500,
        contextWindowTokens: 262_144,
        hotAttentionFloor: 0.6,
        cutAmortizationFactor: 0.1,
        modelProfile: 'auto',
        modelParameterCountB: 32,
        summaryRefreshTimeoutMs: 5_000,
        enableCodingChecks: true,
        enableRecoveryRules: true,
      },
      ws,
    )
    try {
      const { ctx } = harness
      const svc = ctx.canvasContext as CanvasContextServiceImpl
      const session = ctx.sessions.create(brandString<SessionId>('p0-p1-p2-int'))
      const fakeAgent = {
        session,
        options: { provider: 'mock', model: 'qwen-32b' },
        model: { current: () => ({ provider: 'mock', model: 'qwen-32b' }) },
      } as Agent

      // Model profile resolution via service helper
      const profile = svc.resolveSessionModelProfile('qwen-32b')
      expect(profile.isSmall).toBe(true)
      expect(profile.parameterCountB).toBe(32)
      expect(svc.getCodingChecks(session)).toEqual([])

      // Begin turn with an explicit verification command via agent/pre-step
      const userPrompt = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Fix invoice and run `pnpm test`.' }],
      })
      const modelSelection = { provider: 'mock', model: 'qwen-32b' }
      const step1 = await ctx.waterfall(
        'agent/pre-step',
        { agent: fakeAgent, messages: [userPrompt], turn: 1, step: 1, modelSelection, signal: new AbortController().signal },
        async () => ({ kind: 'enter' as const, messages: [userPrompt] }),
      )
      expect(step1.kind).toBe('enter')
      expect(svc.getCodingChecks(session)).toHaveLength(1)

      // Pass `pnpm test` then invalidate via `edit` through tools/post-execute
      const pwshExec: ToolExecution = {
        name: 'pwsh',
        arguments: { command: 'pnpm test' },
        callId: cid('chk-1'),
        agent: fakeAgent,
        signal: new AbortController().signal,
      } as ToolExecution
      await ctx.waterfall(
        scopeTarget(ctx.tools, fakeAgent),
        'tools/post-execute',
        pwshExec,
        { isError: false, value: null, content: [{ type: 'text', text: 'ok\n[exit 0]' }] },
        async () => ({ kind: 'accept' as const }),
      )
      expect(svc.getCodingChecks(session)[0]?.passed).toBe(true)

      const editExec: ToolExecution = {
        name: 'edit',
        arguments: { file_path: 'src/billing/invoice.ts' },
        callId: cid('chk-2'),
        agent: fakeAgent,
        signal: new AbortController().signal,
      } as ToolExecution
      await ctx.waterfall(
        scopeTarget(ctx.tools, fakeAgent),
        'tools/post-execute',
        editExec,
        { isError: false, value: null, content: [{ type: 'text', text: 'edited' }] },
        async () => ({ kind: 'accept' as const }),
      )
      expect(svc.getCodingChecks(session)[0]?.status).toBe('invalidated')

      // Next pre-step injects compact advisory reminder
      const step2 = await ctx.waterfall(
        'agent/pre-step',
        { agent: fakeAgent, messages: [], turn: 1, step: 2, modelSelection, signal: new AbortController().signal },
        async () => ({ kind: 'enter' as const, messages: [] }),
      )
      expect(step2.kind).toBe('enter')
      if (step2.kind === 'enter') {
        expect(step2.messages.some(m => m.content.some(b => b.type === 'text' && b.text.includes('<canvas-check-reminder')))).toBe(true)
      }

      // Activate missing_anchor recovery rule and verify post-execute attaches recovery hint
      const rules = svc.getRecoveryRules()
      rules.recordObservations('t1', [{ id: 'r1', failureClass: 'missing_anchor', route: 'read_first', success: true }])
      rules.recordObservations('t2', [{ id: 'r2', failureClass: 'missing_anchor', route: 'read_first', success: true }])
      rules.recordObservations('t3', [{ id: 'r3', failureClass: 'missing_anchor', route: 'direct', success: false }])
      expect(rules.isActive('missing_anchor')).toBe(true)

      const failedEdit = await ctx.waterfall(
        scopeTarget(ctx.tools, fakeAgent),
        'tools/post-execute',
        editExec,
        { isError: true, error: { message: 'old_string not found in file' }, content: [{ type: 'text', text: 'old_string not found in file' }] },
        async () => ({ kind: 'accept' as const }),
      )
      expect(failedEdit.kind).toBe('accept')
      expect(failedEdit.additionalContexts?.length).toBe(1)

      // Idle agent/status harvests recovery observations from session
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { step: 1, turn: 1 })
      session.append('tool/call', { turn: 1, step: 1, callId: cid('idle-e1'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }) })
      session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('idle-e1'), isError: true, content: [{ type: 'text', text: 'old_string found 2 times; make it unique' }] }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { step: 1, turn: 1 })
      session.append('step/start', { step: 2, turn: 1 })
      session.append('tool/call', { turn: 1, step: 2, callId: cid('idle-e2'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }) })
      session.append('tool/result', {
        turn: 1,
        step: 2,
        message: createToolResultMessage({ callId: cid('idle-e2'), isError: false, content: [{ type: 'text', text: 'ok' }] }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { step: 2, turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      ctx.emit('agent/status', { agent: fakeAgent, status: 'idle' })
      await svc.whenSummariesSettled(ws)

      // Multi-block error content and rejected pre-step
      const multiBlockFail = await ctx.waterfall(
        scopeTarget(ctx.tools, fakeAgent),
        'tools/post-execute',
        editExec,
        { isError: true, error: { message: 'old_string not found in file' }, content: [{ type: 'text', text: 'err:' }, { type: 'text', text: 'old_string not found in file' }] },
        async () => ({ kind: 'accept' as const }),
      )
      expect(multiBlockFail.additionalContexts?.length).toBe(1)

      const rejected = await ctx.waterfall(
        'agent/pre-step',
        { agent: fakeAgent, messages: [], turn: 1, step: 3, modelSelection, signal: new AbortController().signal },
        async () => ({ kind: 'reject' as const }),
      )
      expect(rejected.kind).toBe('reject')

      // Unsorted surfaceNodes branch in selectAmortizedSurfaceCut
      const unsortedCut = selectAmortizedSurfaceCut(
        [{ seq: 5, tokens: 1000 }, { seq: 1, tokens: 1000 }],
        [{ seq: 1, saved: 500 }],
        { budgetTokens: 1000, totalSessionTokens: 2000, epochTriggerTokens: 1000 },
      )
      expect(unsortedCut?.minSeq).toBe(1)

      // Exercise callId-based surfaceSeq resolution in enforceBudget (with user/message + duplicate callId) and fold without callId
      const sCall = ctx.sessions.create(brandString<SessionId>('callid-res'))
      sCall.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }), { surfaceOp: 'append' })
      sCall.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('shared-cid'), isError: false, content: [{ type: 'text', text: 'x'.repeat(4000) }] }),
      }, { surfaceOp: 'append' })
      sCall.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({ callId: cid('shared-cid'), isError: false, content: [{ type: 'text', text: 'y'.repeat(4000) }] }),
      }, { surfaceOp: 'append' })
      const invSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/billing/invoice.ts'), to: 'source', reason: 'r' }))
      const ledSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('mod:src/billing/ledger.ts'), to: 'source', reason: 'r' }))
      ctx.canvasContext.recordUnfold(sCall, { workspaceRoot: ws, result: { ...invSrc, estimatedTokens: 1500 }, reason: 'r', callId: 'shared-cid' })
      ctx.canvasContext.recordUnfold(sCall, { workspaceRoot: ws, result: { ...ledSrc, estimatedTokens: 1500 }, reason: 'r', callId: 'missing-cid' })
      ctx.canvasContext.setPinned(sCall, nid('mod:src/billing/invoice.ts'), true)
      await ctx.canvasContext.enforceBudget(sCall, ws)

      const sFoldNoCarrier = ctx.sessions.create(brandString<SessionId>('fold-nocarrier'))
      ctx.canvasContext.recordUnfold(sFoldNoCarrier, { workspaceRoot: ws, result: invSrc, reason: 'r' })
      await ctx.canvasContext.fold(sFoldNoCarrier, { workspaceRoot: ws, node: nid('mod:src/billing/invoice.ts') })
    } finally {
      await harness.cleanup()
    }

    // Exercise individual toggle combinations on agent/status (refreshSummariesWhenIdle vs enableRecoveryRules)
    const harnessOnlyRefresh = await createTestHarness(
      { refreshSummariesWhenIdle: true, enableCodingChecks: false, enableRecoveryRules: false },
      ws,
    )
    try {
      const { ctx } = harnessOnlyRefresh
      const svcOff = ctx.canvasContext as CanvasContextServiceImpl
      expect(svcOff.resolveSessionModelProfile('deepseek-chat').isSmall).toBe(false)
      const sOff = ctx.sessions.create(brandString<SessionId>('off-sess'))
      const fakeOff = { session: sOff, options: {}, model: { current: () => undefined } } as Agent
      const userPrompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Run `pnpm test`.' }] })
      await ctx.waterfall(
        'agent/pre-step',
        { agent: fakeOff, messages: [userPrompt], turn: 1, step: 1, modelSelection: { provider: 'mock', model: 'deepseek-chat' }, signal: new AbortController().signal },
        async () => ({ kind: 'enter' as const, messages: [userPrompt] }),
      )
      expect(svcOff.getCodingChecks(sOff)).toEqual([])
      ctx.emit('agent/status', { agent: fakeOff, status: 'idle' })
      await svcOff.whenSummariesSettled(ws)
    } finally {
      await harnessOnlyRefresh.cleanup()
    }

    const harnessOnlyRecovery = await createTestHarness(
      { refreshSummariesWhenIdle: false, enableRecoveryRules: true },
      ws,
    )
    try {
      const { ctx } = harnessOnlyRecovery
      const sRec = ctx.sessions.create(brandString<SessionId>('rec-only-sess'))
      const fakeRec = { session: sRec, options: {}, model: { current: () => undefined } } as Agent
      ctx.emit('agent/status', { agent: fakeRec, status: 'idle' })
    } finally {
      await harnessOnlyRecovery.cleanup()
    }

    const harnessIdleOff = await createTestHarness(
      { refreshSummariesWhenIdle: false, enableRecoveryRules: false },
      ws,
    )
    await harnessIdleOff.cleanup()
  })
})
