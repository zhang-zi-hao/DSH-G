/**
 * Deterministic post-edit verification command extraction and turn-scoped receipt tracking.
 *
 * Extracts explicitly requested verification commands from user prompts (ignoring negative,
 * explanatory, example, and shell-metacharacter clauses), tracks native shell exit-code
 * receipts in the current turn, and invalidates prior passing checks whenever any subsequent
 * file mutation or non-readonly shell command executes.
 *
 * @module @deepseek-ai/dsh-canvas-context/coding-checks
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { CANVAS_MUTATING_FILE_TOOLS, CANVAS_SHELL_EXEC_TOOLS } from './guards.ts'

/** Canonical prefix for command-verification criteria. */
export const COMMAND_PASSED_PREFIX = 'command_passed:' as const

/** Verification status of one explicitly requested command in the active turn. */
export type CodingCheckStatus = 'pending' | 'passed' | 'failed' | 'invalidated'

/** Deterministic receipt for one required verification command in the current turn. */
export interface CodingCheckReceipt {
  /** Criterion string (`command_passed:<command>`). */
  readonly criterion: string
  /** Trimmed exact verification command expected from a native shell call. */
  readonly command: string
  /** Current verification status after all observed events in the turn. */
  readonly status: CodingCheckStatus
  /** Whether the check currently passes on the final workspace tree. */
  readonly passed: boolean
  /** Human-readable diagnostic describing the latest receipt or invalidation. */
  readonly detail: string
  /** Tool call identifier that produced the latest status, when applicable. */
  readonly callId?: string
}

const SHELL_METACHAR_RE = /[\n\r;&|<>$`#(){}]/u
const SCRIPT_NAME_PART_RE = /^[A-Za-z0-9_.-]+$/u
const ALLOWED_SCRIPT_ROOTS = new Set(['test', 'build', 'typecheck', 'lint', 'check'])
const PACKAGE_MANAGERS = new Set(['npm', 'npm.cmd', 'pnpm', 'pnpm.cmd', 'yarn', 'bun'])
const PYTHON_BINS = new Set(['python', 'python3', 'py'])
const BUILD_TOOL_BINS = new Set(['make', 'mvn', 'gradle', './gradlew'])

const NEGATIVE_OR_EXAMPLE_MARKERS: readonly string[] = [
  "don't",
  'do not',
  'skip',
  'never',
  'not to',
  '不要',
  '不用',
  '无需',
  '别',
  '不必',
  '禁止',
  '如何',
  '怎么',
  'how to',
  'explain',
  'describe',
  'document',
  'example',
  '只解释',
  '只读',
  '示例',
  '举例',
]

const RUN_VERBS: readonly string[] = ['execute', 'rerun', 'run', '运行', '执行', '重跑', '跑']

const RUN_STEM_SUFFIXES: readonly string[] = [
  'please',
  ' and',
  ' then',
  'and then',
  '请',
  '并',
  '再',
  '后',
  '然后',
  '实际',
  '务必',
]

const DIRECT_LABEL_CLAUSES = new Set(['验收命令', '测试命令', 'acceptance command', 'test command'])
const CONTINUATION_CONNECTORS = new Set(['and', 'then', ',', '，', '、', '和', '以及'])

const SAFE_READONLY_SHELL_COMMANDS = new Set([
  'git status',
  'git status --short',
  'git diff',
  'git diff --stat',
  'git diff --check',
  'pwd',
])

const MUTATING_TOOLS_EXTENDED = new Set([
  ...CANVAS_MUTATING_FILE_TOOLS,
  'edit_file',
  'write_file',
  'create_file',
])

const SHELL_TOOLS_EXTENDED = new Set([
  ...CANVAS_SHELL_EXEC_TOOLS,
  'shell',
])

/**
 * Return whether `command` is a simple, metacharacter-free standard test/build/lint invocation.
 * @param command - raw command string.
 * @returns `true` when `command` is an eligible deterministic verification command.
 */
export function isStandardCheckCommand(command: string): boolean {
  const trimmed = command.trim()
  if (trimmed.length === 0 || SHELL_METACHAR_RE.test(trimmed)) return false
  const parts = trimmed.split(/\s+/u)
  const [bin, sub, third] = parts as [string, string | undefined, string | undefined]

  if (PACKAGE_MANAGERS.has(bin) && sub === 'run' && third !== undefined) {
    const segs = third.split(':')
    const root = segs[0] as string
    if (!ALLOWED_SCRIPT_ROOTS.has(root)) return false
    return segs.every(seg => seg.length > 0 && SCRIPT_NAME_PART_RE.test(seg))
  }
  if (bin === 'cargo' && (sub === 'test' || sub === 'check' || sub === 'build' || sub === 'clippy')) return true
  if (bin === 'go' && (sub === 'test' || sub === 'build' || sub === 'vet')) return true
  if (PACKAGE_MANAGERS.has(bin) && (sub === 'test' || sub === 'build')) return true
  if (bin === 'node' && sub === '--test') return true
  if (bin === 'pytest' || bin === 'vitest') return true
  if (PYTHON_BINS.has(bin) && sub === '-m' && (third === 'pytest' || third === 'unittest')) return true
  if (bin === 'dotnet' && (sub === 'test' || sub === 'build')) return true
  if (BUILD_TOOL_BINS.has(bin) && (sub === 'test' || sub === 'check')) return true
  return false
}

function isRunInstruction(before: string): boolean {
  const segments = before.split(/[。.!?！？\n;；]/u)
  const rawClause = (segments[segments.length - 1] as string).trim().toLowerCase()
  const clause = rawClause.replace(/[ :：]+$/u, '')
  if (DIRECT_LABEL_CLAUSES.has(clause)) return true

  let stem: string | undefined
  for (const verb of RUN_VERBS) {
    if (clause.endsWith(verb)) {
      stem = clause.slice(0, clause.length - verb.length).trimEnd()
      break
    }
  }
  if (stem === undefined) return false
  if (NEGATIVE_OR_EXAMPLE_MARKERS.some(marker => stem.includes(marker))) return false
  if (stem === '' || stem === 'and' || stem === 'then') return true
  if (stem.endsWith(',') || stem.endsWith('，') || stem.endsWith('、')) return true
  return RUN_STEM_SUFFIXES.some(suffix => stem.endsWith(suffix))
}

/**
 * Extract explicitly requested verification criteria (`command_passed:<cmd>`) from user prompt text.
 * Ignores negative instructions, examples, explanatory prose, and commands containing shell metacharacters.
 * @param promptText - raw user prompt text.
 * @returns deduplicated `command_passed:<cmd>` criteria in order of appearance.
 */
export function extractRequestedChecks(promptText: string): readonly string[] {
  const criteria: string[] = []
  const seen = new Set<string>()
  const add = (rawCmd: string): void => {
    const trimmed = rawCmd.trim()
    if (!isStandardCheckCommand(trimmed)) return
    const criterion = `${COMMAND_PASSED_PREFIX}${trimmed}`
    if (!seen.has(criterion)) {
      seen.add(criterion)
      criteria.push(criterion)
    }
  }

  let previous = ''
  let fenced = false
  for (const rawLine of promptText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.startsWith('```') || line.startsWith('~~~')) {
      fenced = !fenced
      continue
    }
    if (fenced) {
      if (isRunInstruction(previous)) add(line)
      previous = ''
      continue
    }

    let rest = line
    let continued: boolean = false
    while (true) {
      const firstTick = rest.indexOf('`')
      if (firstTick === -1) break
      const afterFirst = rest.slice(firstTick + 1)
      const secondTick = afterFirst.indexOf('`')
      if (secondTick === -1) break
      const before = rest.slice(0, firstTick)
      const command = afterFirst.slice(0, secondTick)
      const after = afterFirst.slice(secondTick + 1)
      const isCont: boolean = continued && CONTINUATION_CONNECTORS.has(before.trim().toLowerCase())
      const requested: boolean = isRunInstruction(before) || isCont
      continued = requested && isStandardCheckCommand(command)
      if (requested) add(command)
      rest = after
    }

    if (!line.includes('`')) {
      if (isRunInstruction(previous)) add(line)
      const stripped = line.replace(/[.。]+$/u, '')
      const whitespaceIndices: number[] = []
      for (let i = stripped.length - 1; i >= 0 && whitespaceIndices.length < 3; i -= 1) {
        if (/\s/u.test(stripped[i] as string)) whitespaceIndices.push(i)
      }
      for (const idx of whitespaceIndices) {
        const head = stripped.slice(0, idx)
        const tail = stripped.slice(idx).trim()
        const parts = tail.split(/\s+/u)
        const bare = (parts.length === 1 && (parts[0] === 'pytest' || parts[0] === 'vitest'))
          || (parts.length === 2 && parts[0] !== 'pytest' && parts[0] !== 'vitest')
          || (parts.length === 3 && (parts[1] === 'run' || parts[1] === '-m'))
        if (bare && isStandardCheckCommand(tail) && isRunInstruction(head)) {
          add(tail)
          break
        }
      }
    }

    if (line.length > 0) previous = line
  }

  return criteria
}

/**
 * Parse the authoritative process exit code from a native shell tool output.
 * Inspects only the final non-empty line so earlier output text cannot spoof `[exit 0]`.
 * @param text - raw shell output text.
 * @returns parsed integer exit code, or `undefined` when absent.
 */
export function parseShellExitCode(text: string): number | undefined {
  const trimmed = text.trimEnd()
  if (trimmed.length === 0) return undefined
  const lastNewline = trimmed.lastIndexOf('\n')
  const lastLine = (lastNewline === -1 ? trimmed : trimmed.slice(lastNewline + 1)).trim()
  const bracketMatch = /^\[exit (-?\d+)\]$/u.exec(lastLine)
  if (bracketMatch?.[1] !== undefined) return Number.parseInt(bracketMatch[1], 10)
  const colonMatch = /^(?:Exit code|Process exited with code):\s*(-?\d+)$/iu.exec(lastLine)
  if (colonMatch?.[1] !== undefined) return Number.parseInt(colonMatch[1], 10)
  return undefined
}

/**
 * Return whether `command` is a strictly read-only inspection shell command that cannot mutate
 * workspace files and therefore does not invalidate prior passing verification receipts.
 * @param command - trimmed shell command string.
 * @returns `true` for safe read-only inspection commands.
 */
export function isSafeReadonlyShellCommand(command: string): boolean {
  return SAFE_READONLY_SHELL_COMMANDS.has(command.trim())
}

function extractCommandArg(rawArgs: unknown): string | undefined {
  if (typeof rawArgs !== 'object' || rawArgs === null) return undefined
  const rec = rawArgs as Record<string, unknown>
  const value = rec.command ?? rec.cmd ?? rec.script
  return typeof value === 'string' ? value.trim() : undefined
}

function parseToolArgsJson(raw: string): unknown {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch (_parseErr: unknown) {
    // Non-JSON tool arguments cannot carry a structured command field.
  }
  return parsed
}

function blocksToPlainText(blocks: readonly ContentBlock[]): string {
  if (blocks.length === 1 && blocks[0]?.type === 'text') return blocks[0].text
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

interface MutableCheckState {
  readonly criterion: string
  readonly command: string
  status: CodingCheckStatus
  passed: boolean
  detail: string
  callId?: string
}

function applyToolOutcomeToChecks(
  checks: MutableCheckState[],
  commandIndex: ReadonlyMap<string, MutableCheckState[]>,
  toolName: string,
  args: unknown,
  isError: boolean,
  outputText: string,
  callId: string,
): void {
  const isShell = SHELL_TOOLS_EXTENDED.has(toolName)
  const command = isShell ? extractCommandArg(args) : undefined
  const exitCode = isShell ? parseShellExitCode(outputText) : undefined

  if (isShell && command !== undefined && command.length > 0) {
    const matched = commandIndex.get(command)
    if (matched !== undefined) {
      const passed = !isError && exitCode === 0
      const detail = exitCode !== undefined
        ? `Native shell exit ${String(exitCode)} (call ${callId}).`
        : `No process exit receipt (call ${callId}): ${outputText.slice(0, 160)}`
      for (const item of matched) {
        item.passed = passed
        item.status = passed ? 'passed' : 'failed'
        item.detail = detail
        item.callId = callId
      }
      return
    }
  }

  const mutatedByFileTool = !isError && MUTATING_TOOLS_EXTENDED.has(toolName)
  const mutatedByShell = isShell && (exitCode !== undefined || !isError)
    && !(command !== undefined && isSafeReadonlyShellCommand(command))

  if (mutatedByFileTool || mutatedByShell) {
    for (const item of checks) {
      if (!item.passed) continue
      item.passed = false
      item.status = 'invalidated'
      item.detail = `The workspace may have changed after this check (${toolName}, call ${callId}); rerun on the final tree.`
      item.callId = callId
    }
  }
}

function snapshotChecks(checks: readonly MutableCheckState[]): readonly CodingCheckReceipt[] {
  return checks.map(item => ({
    criterion: item.criterion,
    command: item.command,
    status: item.status,
    passed: item.passed,
    detail: item.detail,
    ...(item.callId === undefined ? {} : { callId: item.callId }),
  }))
}

/**
 * Evaluate required `command_passed:<cmd>` verification criteria against the latest turn in `session`.
 * @param criteria - required `command_passed:*` criteria strings.
 * @param session - Session whose committed history is inspected.
 * @returns deterministic receipts in criterion order.
 */
export function evaluateSessionCodingChecks(
  criteria: readonly string[],
  session: Session,
): readonly CodingCheckReceipt[] {
  const checks: MutableCheckState[] = []
  const commandIndex = new Map<string, MutableCheckState[]>()
  for (const raw of criteria) {
    const trimmed = raw.trim()
    if (!trimmed.startsWith(COMMAND_PASSED_PREFIX)) continue
    const command = trimmed.slice(COMMAND_PASSED_PREFIX.length).trim()
    if (command.length === 0) continue
    const state: MutableCheckState = {
      criterion: trimmed,
      command,
      status: 'pending',
      passed: false,
      detail: 'No matching command finished in this turn.',
    }
    checks.push(state)
    const bucket = commandIndex.get(command)
    if (bucket === undefined) commandIndex.set(command, [state])
    else bucket.push(state)
  }
  if (checks.length === 0) return []

  let turnStartSeq = -1
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Locate latest turn boundary for turn-scoped receipt verification.
    const ev = session.eventAt(seq as SessionSeq) as SessionEvent
    if (ev.type === 'turn/start') {
      turnStartSeq = seq
      break
    }
  }
  if (turnStartSeq === -1) return checks

  const calls = new Map<string, { readonly name: string; readonly args: unknown }>()
  for (let seq = turnStartSeq + 1; seq < session.seq; seq += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Forward scan of current turn tool receipts.
    const ev = session.eventAt(seq as SessionSeq) as SessionEvent
    if (ev.type === 'turn/end') break
    if (ev.type === 'step/start') {
      calls.clear()
      continue
    }
    if (ev.type === 'tool/call') {
      calls.set(String(ev.data.callId), {
        name: ev.data.name,
        args: parseToolArgsJson(ev.data.arguments),
      })
      continue
    }
    if (ev.type === 'tool/result') {
      const callId = String(ev.data.message.toolCallId)
      const called = calls.get(callId)
      if (called === undefined) continue
      calls.delete(callId)
      const outputText = blocksToPlainText(ev.data.message.content)
      applyToolOutcomeToChecks(
        checks,
        commandIndex,
        called.name,
        called.args,
        ev.data.message.isError === true,
        outputText,
        callId,
      )
    }
  }

  return snapshotChecks(checks)
}

/**
 * Format a compact advisory reminder when any required verification check failed or was invalidated
 * by subsequent edits in the current turn.
 * @param receipts - evaluated receipts for the current turn.
 * @returns compact `<canvas-check-reminder>` text, or `undefined` when no reminder is needed.
 */
export function formatCodingCheckReminder(receipts: readonly CodingCheckReceipt[]): string | undefined {
  const actionable = receipts.filter(r => r.status === 'invalidated' || r.status === 'failed')
  if (actionable.length === 0) return undefined
  const lines = actionable.map(r => `- [${r.status}] \`${r.command}\`: ${r.detail}`)
  return `<canvas-check-reminder count="${String(actionable.length)}">\nRequired verification checks need attention before finishing:\n${lines.join('\n')}\n</canvas-check-reminder>`
}

/**
 * Incremental O(1)-per-tool-call turn-scoped verification tracker for live `tools/post-execute`
 * and `agent/pre-step` advisory integration.
 */
export class TurnCodingCheckTracker {
  private checks: MutableCheckState[] = []
  private commandIndex = new Map<string, MutableCheckState[]>()
  private lastRemindedDigest = ''

  /**
   * Reset tracker state for a new user turn and register any explicitly requested checks.
   * @param promptText - incoming user prompt text for the new turn.
   * @returns extracted criteria for the turn.
   */
  beginTurn(promptText: string): readonly string[] {
    const criteria = extractRequestedChecks(promptText)
    this.checks = []
    this.commandIndex = new Map()
    this.lastRemindedDigest = ''
    for (const criterion of criteria) {
      const command = criterion.slice(COMMAND_PASSED_PREFIX.length)
      const state: MutableCheckState = {
        criterion,
        command,
        status: 'pending',
        passed: false,
        detail: 'No matching command finished in this turn.',
      }
      this.checks.push(state)
      this.commandIndex.set(command, [state])
    }
    return criteria
  }

  /**
   * Observe one completed tool execution in O(1) time, updating matching check receipts or
   * invalidating passing receipts after file mutations / non-readonly shell runs.
   * @param toolName - executed tool name.
   * @param args - parsed tool arguments.
   * @param isError - whether the tool execution reported an error.
   * @param content - model-facing tool result content blocks.
   * @param callId - tool call identifier.
   */
  observeToolResult(
    toolName: string,
    args: unknown,
    isError: boolean,
    content: readonly ContentBlock[],
    callId: string,
  ): void {
    if (this.checks.length === 0) return
    applyToolOutcomeToChecks(
      this.checks,
      this.commandIndex,
      toolName,
      args,
      isError,
      blocksToPlainText(content),
      callId,
    )
  }

  /**
   * Snapshot current check receipts.
   * @returns immutable copy of all tracked receipts in the active turn.
   */
  snapshot(): readonly CodingCheckReceipt[] {
    return snapshotChecks(this.checks)
  }

  /**
   * Return a compact advisory reminder once per distinct failure/invalidation state so repeated
   * steps do not spam identical reminders into the prompt.
   * @returns reminder text when a new failure or invalidation occurred, otherwise `undefined`.
   */
  consumeAdvisoryReminder(): string | undefined {
    const reminder = formatCodingCheckReminder(this.checks)
    if (reminder === undefined) {
      this.lastRemindedDigest = ''
      return undefined
    }
    if (reminder === this.lastRemindedDigest) return undefined
    this.lastRemindedDigest = reminder
    return reminder
  }
}
