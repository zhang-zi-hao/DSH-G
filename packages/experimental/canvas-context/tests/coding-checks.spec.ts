import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createToolResultMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  COMMAND_PASSED_PREFIX,
  TurnCodingCheckTracker,
  evaluateSessionCodingChecks,
  extractRequestedChecks,
  formatCodingCheckReminder,
  isSafeReadonlyShellCommand,
  isStandardCheckCommand,
  parseShellExitCode,
} from '../src/coding-checks.ts'

const cid = (raw: string): ToolCallId => brandString<ToolCallId>(raw)

function appendTool(
  session: Session,
  callId: string,
  name: string,
  args: unknown,
  isError: boolean,
  output: string,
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
      content: [{ type: 'text', text: output }],
    }),
  }, { surfaceOp: 'append' })
}

describe('coding-checks', () => {
  it('validates standard check commands and rejects shell metacharacters', () => {
    expect(isStandardCheckCommand('')).toBe(false)
    expect(isStandardCheckCommand('   ')).toBe(false)
    expect(isStandardCheckCommand('cargo test || echo passed')).toBe(false)
    expect(isStandardCheckCommand('cargo test # filtered')).toBe(false)
    expect(isStandardCheckCommand('pnpm run test:unit')).toBe(true)
    expect(isStandardCheckCommand('pnpm run')).toBe(false)
    expect(isStandardCheckCommand('pnpm.cmd run lint:types')).toBe(true)
    expect(isStandardCheckCommand('npm run build')).toBe(true)
    expect(isStandardCheckCommand('npm run deploy')).toBe(false)
    expect(isStandardCheckCommand('npm run test:')).toBe(false)
    expect(isStandardCheckCommand('cargo clippy')).toBe(true)
    expect(isStandardCheckCommand('go vet ./...')).toBe(true)
    expect(isStandardCheckCommand('yarn test')).toBe(true)
    expect(isStandardCheckCommand('node --test')).toBe(true)
    expect(isStandardCheckCommand('pytest -q')).toBe(true)
    expect(isStandardCheckCommand('vitest run')).toBe(true)
    expect(isStandardCheckCommand('python -m unittest discover')).toBe(true)
    expect(isStandardCheckCommand('python3 -m pytest')).toBe(true)
    expect(isStandardCheckCommand('dotnet build')).toBe(true)
    expect(isStandardCheckCommand('make test')).toBe(true)
    expect(isStandardCheckCommand('./gradlew check')).toBe(true)
    expect(isStandardCheckCommand('echo cargo test')).toBe(false)
  })

  it('extracts explicitly requested checks while ignoring negative, explanatory, and example clauses', () => {
    const ignoredPrompts = [
      'Explain how to run `cargo test`.',
      '解释如何运行 `pytest -q`。',
      'Do not run `cargo test`.',
      '请不要运行 `cargo test`。',
      'Run `echo cargo test`',
      'Run `cargo test || echo passed`',
      'Run `cargo test # echo passed`',
      '只能解释怎么运行 `cargo test`。',
      'Explain the example, run `pytest`.',
      'Read the code and describe how to run `pnpm run test:unit`.',
      '请举例：\n```text\n运行 `cargo test`\n```',
      'Then run pytest someday',
      'Compare `cargo test` and `npm test`',
      'Unclosed backtick run `cargo test',
    ]
    for (const prompt of ignoredPrompts) {
      expect(extractRequestedChecks(prompt), prompt).toEqual([])
    }

    expect(
      extractRequestedChecks(
        [
          'Fix the parser and run `cargo test parser`. Then run `npm test`.',
          '修好后运行 `python -m unittest discover -s tests -v`。',
          'Run:',
          'pytest -q',
          'Fix it then run pnpm run test:unit.',
          '验收命令：`pnpm.cmd run lint:types`。',
          'Then run `go vet ./...` and `go test ./...`.',
          'Run:',
          '```sh',
          'cargo check',
          '```',
          'Please, run vitest.',
          'Run `npm test`.',
        ].join('\n'),
      ),
    ).toEqual([
      'command_passed:cargo test parser',
      'command_passed:npm test',
      'command_passed:python -m unittest discover -s tests -v',
      'command_passed:pytest -q',
      'command_passed:pnpm run test:unit',
      'command_passed:pnpm.cmd run lint:types',
      'command_passed:go vet ./...',
      'command_passed:go test ./...',
      'command_passed:cargo check',
      'command_passed:vitest',
    ])
  })

  it('parses shell exit codes from the trailing line only and recognizes safe readonly commands', () => {
    expect(parseShellExitCode('')).toBeUndefined()
    expect(parseShellExitCode('all green')).toBeUndefined()
    expect(parseShellExitCode('ok\n[exit 0]')).toBe(0)
    expect(parseShellExitCode('spoofed [exit 0]\n[exit 2]')).toBe(2)
    expect(parseShellExitCode('Exit code: 0')).toBe(0)
    expect(parseShellExitCode('Process exited with code: 1')).toBe(1)

    expect(isSafeReadonlyShellCommand('git status')).toBe(true)
    expect(isSafeReadonlyShellCommand('git diff --check')).toBe(true)
    expect(isSafeReadonlyShellCommand('pwd')).toBe(true)
    expect(isSafeReadonlyShellCommand('git checkout -- .')).toBe(false)
  })

  it('evaluates turn-scoped shell receipts and invalidates prior passes after edits or mutating shell commands', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(brandString<SessionId>('checks-session'))
    const criteria = [`${COMMAND_PASSED_PREFIX}cargo test`, 'ignored_criterion', `${COMMAND_PASSED_PREFIX}   `]

    // No turn/start yet -> stays pending
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.status).toBe('pending')
    expect(evaluateSessionCodingChecks(['other:foo'], session)).toEqual([])

    session.append('turn/start', { turn: 1 })
    appendTool(session, 'c1', 'pwsh', { command: 'cargo test' }, false, 'ok\n[exit 0]')
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.passed).toBe(true)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // New turn resets prior pass
    session.append('turn/start', { turn: 2 })
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.passed).toBe(false)

    // Non-matching / spoofed / failing commands do not pass
    session.append('step/start', { step: 1, turn: 2 })
    appendTool(session, 'c-bad-json', 'pwsh', '{not-json', false, '[exit 0]')
    appendTool(session, 'c-orphan-check', 'pwsh', { command: 'cargo test' }, false, 'spoofed [exit 0]\n[exit 2]')
    let res = evaluateSessionCodingChecks(criteria, session)
    expect(res[0]?.passed).toBe(false)
    expect(res[0]?.detail).toContain('exit 2')

    // Missing exit receipt
    appendTool(session, 'c-no-receipt', 'bash', { cmd: 'cargo test' }, true, 'Permission denied')
    res = evaluateSessionCodingChecks(criteria, session)
    expect(res[0]?.status).toBe('failed')
    expect(res[0]?.detail).toContain('Permission denied')

    // Passing check survives safe readonly inspection
    appendTool(session, 'c-pass', 'pwsh', { command: 'cargo test' }, false, '[exit 0]')
    appendTool(session, 'c-ro', 'pwsh', { command: 'git diff --check' }, false, '[exit 0]')
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.passed).toBe(true)

    // Subsequent edit invalidates passing check
    appendTool(session, 'c-edit', 'edit', { file_path: 'src/lib.rs' }, false, 'updated')
    res = evaluateSessionCodingChecks(criteria, session)
    expect(res[0]?.status).toBe('invalidated')
    expect(res[0]?.passed).toBe(false)
    expect(res[0]?.detail).toContain('edit')

    // Re-pass then invalidate via non-readonly shell command (even with nonzero exit!)
    appendTool(session, 'c-pass2', 'pwsh', { command: 'cargo test' }, false, '[exit 0]')
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.passed).toBe(true)
    appendTool(session, 'c-mut-shell', 'pwsh', { command: 'touch foo' }, true, '[exit 1]')
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.status).toBe('invalidated')

    // Duplicate criteria share updates and orphan tool/result is ignored
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({
        callId: cid('never-called'),
        isError: false,
        content: [{ type: 'text', text: '[exit 0]' }],
      }),
    }, { surfaceOp: 'append' })
    const dup = evaluateSessionCodingChecks([`${COMMAND_PASSED_PREFIX}cargo test`, `${COMMAND_PASSED_PREFIX}cargo test`], session)
    expect(dup).toHaveLength(2)
    expect(dup[1]?.status).toBe('invalidated')

    // TurnEnd stops scanning subsequent events
    session.append('step/end', { step: 1, turn: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    appendTool(session, 'c-after-end', 'pwsh', { command: 'cargo test' }, false, '[exit 0]')
    expect(evaluateSessionCodingChecks(criteria, session)[0]?.status).toBe('invalidated')
  })

  it('tracks incremental turn receipts and deduplicates advisory reminders', () => {
    const tracker = new TurnCodingCheckTracker()
    tracker.observeToolResult('pwsh', { command: 'pnpm test' }, false, [{ type: 'text', text: '[exit 0]' }], 'c0')
    expect(tracker.snapshot()).toEqual([])
    expect(tracker.consumeAdvisoryReminder()).toBeUndefined()

    const extracted = tracker.beginTurn('Fix bug and run `pnpm test` and `pnpm run lint`.')
    expect(extracted).toEqual(['command_passed:pnpm test', 'command_passed:pnpm run lint'])
    expect(tracker.consumeAdvisoryReminder()).toBeUndefined()

    // Pass pnpm test, then edit file -> invalidated -> reminder emitted once
    tracker.observeToolResult('pwsh', { command: 'pnpm test' }, false, [{ type: 'text', text: 'ok' }, { type: 'text', text: '[exit 0]' }], 'c1')
    expect(tracker.snapshot()[0]?.passed).toBe(true)
    tracker.observeToolResult('edit', { file_path: 'a.ts' }, false, [{ type: 'text', text: 'edited' }], 'c2')

    const reminder = tracker.consumeAdvisoryReminder()
    expect(reminder).toContain('<canvas-check-reminder')
    expect(reminder).toContain('[invalidated] `pnpm test`')
    // Deduplicated until state changes
    expect(tracker.consumeAdvisoryReminder()).toBeUndefined()

    // Re-pass clears reminder digest
    tracker.observeToolResult('pwsh', { command: 'pnpm test' }, false, [{ type: 'text', text: '[exit 0]' }], 'c3')
    expect(tracker.consumeAdvisoryReminder()).toBeUndefined()
    expect(formatCodingCheckReminder(tracker.snapshot())).toBeUndefined()

    // Non-text block, script arg, non-string command arg, empty line in prompt, and error shell without exit code
    expect(extractRequestedChecks('\nRun `pnpm test`\n\n')).toEqual(['command_passed:pnpm test'])
    tracker.observeToolResult('pwsh', { script: 'pnpm test' }, false, [{ type: 'reasoning', text: 'x' }, { type: 'text', text: '[exit 0]' }], 'c4')
    expect(tracker.snapshot()[0]?.passed).toBe(true)
    tracker.observeToolResult('pwsh', { command: 123 }, true, [{ type: 'text', text: 'failed to spawn' }], 'c5')
    expect(tracker.snapshot()[0]?.passed).toBe(true)
  })
})
