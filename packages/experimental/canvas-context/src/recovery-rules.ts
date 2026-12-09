/**
 * Typed-only cross-task edit-recovery evidence tracker and statistical activation gate.
 *
 * Only typed outcome structs (`id`, `failureClass`, `route`, `success`) cross task boundaries;
 * file paths, file contents, prompt prose, and raw error strings never enter persisted or
 * cross-task rule state. Activates a concise recovery hint only when independent tasks show
 * strict improvement (`good >= 2` + independent control) and auto-retires on counterexample.
 *
 * @module @deepseek-ai/dsh-canvas-context/recovery-rules
 */

import { posix, normalize } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'

/** Recognized native file-edit anchor failure classes. */
export type EditFailureClass = 'missing_anchor' | 'ambiguous_anchor'

/** Observed recovery route taken on a subsequent model step after an edit failure. */
export type RecoveryRoute = 'direct' | 'read_first'

/** Strictly typed cross-task observation (zero file paths, file contents, or prose). */
export interface RecoveryObservation {
  /** Deterministic observation identifier (e.g. session + event seq) for deduplication. */
  readonly id: string
  /** Classified anchor failure. */
  readonly failureClass: EditFailureClass
  /** Whether the agent re-read/focused the same file before retrying. */
  readonly route: RecoveryRoute
  /** Whether the subsequent retry succeeded. */
  readonly success: boolean
}

/** Rule lifecycle status after evaluating newly recorded observations. */
export type RecoveryRuleStatus = 'proposed' | 'applied' | 'retained' | 'retired'

/** Evaluation summary for one edit-recovery rule. */
export interface RecoveryRuleEvaluation {
  readonly rule: string
  readonly failureClass: EditFailureClass
  readonly status: RecoveryRuleStatus
  readonly version: number
  readonly directSuccess: number
  readonly directTotal: number
  readonly readFirstSuccess: number
  readonly readFirstTotal: number
  readonly advice: string
}

const RULE_NAMES: Readonly<Record<EditFailureClass, string>> = {
  missing_anchor: 'edit.missing_anchor.read_first',
  ambiguous_anchor: 'edit.ambiguous_anchor.read_first',
}

const RULE_ADVICE: Readonly<Record<EditFailureClass, string>> = {
  missing_anchor:
    'For the edit mismatch just observed, inspect the target file with `read` or `canvas_focus`, copy the exact current anchor text, and retry the edit.',
  ambiguous_anchor:
    'For the ambiguous edit match just observed, inspect the target file with `read` or `canvas_focus`, include unique surrounding lines, and retry the edit.',
}

const EDIT_TOOLS = new Set(['edit', 'edit_file', 'str_replace_editor'])
const READ_TOOLS = new Set(['read', 'read_file', 'canvas_focus'])

/**
 * Classify a failed native edit tool result into a typed {@link EditFailureClass}.
 * @param toolName - invoked tool name.
 * @param isError - whether the tool reported an error.
 * @param errorText - model-facing error output text.
 * @returns typed failure class, or `undefined` when unrecognized or not an error.
 */
export function recognizeEditFailure(
  toolName: string,
  isError: boolean,
  errorText: string,
): EditFailureClass | undefined {
  if (!isError || !EDIT_TOOLS.has(toolName)) return undefined
  const lower = errorText.toLowerCase()
  if (
    lower.includes('old_string not found')
    || lower.includes('oldstring not found')
    || lower.includes('not found in file')
    || lower.includes('no match found')
  ) {
    return 'missing_anchor'
  }
  const countMatch = /(?:old_string|oldstring)\s+found\s+(\d+)\s+times/iu.exec(errorText)
  if (countMatch?.[1] !== undefined && Number.parseInt(countMatch[1], 10) > 1) {
    return 'ambiguous_anchor'
  }
  if (lower.includes('multiple matches') || lower.includes('ambiguous match') || lower.includes('matches multiple')) {
    return 'ambiguous_anchor'
  }
  return undefined
}

function normalizeTargetPath(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const rec = args as Record<string, unknown>
  const raw = rec.file_path ?? rec.path ?? rec.filePath ?? rec.query
  if (typeof raw !== 'string') return undefined
  let trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('mod:')) trimmed = trimmed.slice(4)
  else if (trimmed.startsWith('sym:') || trimmed.startsWith('seg:')) {
    const rest = trimmed.slice(4)
    const hash = rest.indexOf('#')
    trimmed = hash === -1 ? rest : rest.slice(0, hash)
  }
  const normalized = posix.normalize(normalize(trimmed).replaceAll('\\', '/'))
  return normalized.length > 0 && normalized !== '.' ? normalized : undefined
}

function parseArgsJson(raw: string): unknown {
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch (_parseErr: unknown) {
    // Malformed tool call JSON cannot provide structured edit arguments.
  }
  return parsed
}

function extractReplacementText(args: Record<string, unknown>): {
  readonly oldText?: string
  readonly newText?: string
  readonly replaceAll: boolean
} {
  const oldVal = args.old_string ?? args.oldString ?? args.old_str
  const newVal = args.new_string ?? args.newString ?? args.new_str
  const replaceAll = args.replace_all === true || args.replaceAll === true
  return {
    ...(typeof oldVal === 'string' ? { oldText: oldVal } : {}),
    ...(typeof newVal === 'string' ? { newText: newVal } : {}),
    replaceAll,
  }
}

function contentToText(blocks: readonly ContentBlock[]): string {
  if (blocks.length === 1 && blocks[0]?.type === 'text') return blocks[0].text
  const parts: string[] = []
  for (const b of blocks) {
    if (b.type === 'text') parts.push(b.text)
  }
  return parts.join('\n')
}

interface PendingMismatch {
  readonly id: string
  readonly failureClass: EditFailureClass
  readonly failedStep: number
  readStep?: number
  readonly replacement: string
}

/**
 * Extract typed-only {@link RecoveryObservation} records from committed Session events.
 * Enforces same-turn, same-file, and strictly later-step attribution (sibling calls in the same
 * model step are never credited; non-observational intervening tools reset pending mismatches).
 * @param session - Session whose committed events are scanned.
 * @returns typed recovery observations containing zero file paths or prose.
 */
export function extractRecoveryObservations(session: Session): readonly RecoveryObservation[] {
  const out: RecoveryObservation[] = []
  let inTurn = false
  let stepId = 0
  const calls = new Map<
    string,
    { readonly name: string; readonly path: string; readonly atStep: number; readonly args: Record<string, unknown> }
  >()
  const mismatches = new Map<string, PendingMismatch>()

  for (let seq = 0; seq < session.seq; seq += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Forward scan of committed session events for typed recovery attribution.
    const ev = session.eventAt(seq as SessionSeq) as SessionEvent
    if (ev.type === 'turn/start') {
      inTurn = true
      stepId = 0
      calls.clear()
      mismatches.clear()
      continue
    }
    if (ev.type === 'turn/end') {
      inTurn = false
      stepId = 0
      calls.clear()
      mismatches.clear()
      continue
    }
    if (ev.type === 'step/start') {
      stepId += 1
      continue
    }
    if (!inTurn || stepId === 0) continue

    if (ev.type === 'tool/call') {
      const name = ev.data.name
      if (EDIT_TOOLS.has(name) || READ_TOOLS.has(name)) {
        const args = parseArgsJson(ev.data.arguments)
        const path = normalizeTargetPath(args)
        if (path !== undefined) {
          calls.set(String(ev.data.callId), { name, path, atStep: stepId, args: args as Record<string, unknown> })
        }
      } else {
        // Non-observational intervening call could mutate the workspace via another route.
        calls.clear()
        mismatches.clear()
      }
      continue
    }

    if (ev.type === 'tool/result') {
      const callId = String(ev.data.message.toolCallId)
      const call = calls.get(callId)
      if (call === undefined) continue
      calls.delete(callId)
      if (call.atStep !== stepId) continue

      const isError = ev.data.message.isError === true
      if (READ_TOOLS.has(call.name)) {
        const pending = mismatches.get(call.path)
        if (pending !== undefined) {
          if (!isError && pending.failedStep !== stepId) {
            pending.readStep = stepId
          } else {
            mismatches.delete(call.path)
          }
        }
        continue
      }

      const { oldText, newText, replaceAll } = extractReplacementText(call.args)
      if (newText === undefined || oldText === newText || replaceAll) {
        mismatches.delete(call.path)
        continue
      }

      const bodyText = contentToText(ev.data.message.content)
      const nextFailure = recognizeEditFailure(call.name, isError, bodyText)
      const existing = mismatches.get(call.path)
      if (existing !== undefined) {
        mismatches.delete(call.path)
        if (
          existing.replacement === newText
          && existing.failedStep !== stepId
          && existing.readStep !== stepId
          && (!isError || nextFailure === existing.failureClass)
        ) {
          out.push({
            id: existing.id,
            failureClass: existing.failureClass,
            route: existing.readStep !== undefined ? 'read_first' : 'direct',
            success: !isError,
          })
        }
      }

      if (nextFailure !== undefined) {
        mismatches.set(call.path, {
          id: `${String(session.id)}:${String(seq)}`,
          failureClass: nextFailure,
          failedStep: stepId,
          replacement: newText,
        })
      }
    }
  }

  return out
}

interface StoredExample {
  readonly group: string
  readonly route: RecoveryRoute
  readonly success: boolean
}

interface StoredRule {
  active: boolean
  version: number
  epoch: number
  readonly examples: StoredExample[]
}

/**
 * In-memory typed cross-task evidence store governing activation and auto-retirement of
 * edit-recovery hints.
 */
export class EditRecoveryRuleStore {
  private readonly rules = new Map<EditFailureClass, StoredRule>()
  private readonly seenObservationIds = new Set<string>()

  private getOrCreateRule(failureClass: EditFailureClass): StoredRule {
    let rule = this.rules.get(failureClass)
    if (rule === undefined) {
      rule = { active: false, version: 0, epoch: 0, examples: [] }
      this.rules.set(failureClass, rule)
    }
    return rule
  }

  /**
   * Record typed recovery observations from one independent task (`taskId`) and update rule
   * activation / retirement states.
   * @param taskId - unique identifier for the independent task or workflow.
   * @param observations - typed observations extracted from the task.
   * @returns rule evaluation summaries for each affected failure class.
   */
  recordObservations(
    taskId: string,
    observations: readonly RecoveryObservation[],
  ): readonly RecoveryRuleEvaluation[] {
    if (observations.length === 0) return []

    const knownGroups = new Set<EditFailureClass>()
    for (const [cls, rule] of this.rules) {
      for (let i = rule.epoch; i < rule.examples.length; i += 1) {
        if (rule.examples[i]?.group === taskId) {
          knownGroups.add(cls)
          break
        }
      }
    }

    const touched = new Map<EditFailureClass, boolean>()
    for (const obs of observations) {
      if (this.seenObservationIds.has(obs.id)) continue
      this.seenObservationIds.add(obs.id)
      const rule = this.getOrCreateRule(obs.failureClass)
      const isCounterexample = rule.active
        && obs.route === 'read_first'
        && !obs.success
        && !knownGroups.has(obs.failureClass)
      touched.set(obs.failureClass, (touched.get(obs.failureClass) ?? false) || isCounterexample)
      rule.examples.push({ group: taskId, route: obs.route, success: obs.success })
    }

    if (touched.size === 0) return []

    const evaluations: RecoveryRuleEvaluation[] = []
    for (const [cls, hasCounterexample] of touched) {
      const rule = this.getOrCreateRule(cls)
      evaluations.push(this.evaluateRule(cls, rule, hasCounterexample))
    }
    return evaluations
  }

  private evaluateRule(
    cls: EditFailureClass,
    rule: StoredRule,
    hasCounterexample: boolean,
  ): RecoveryRuleEvaluation {
    // Vote once per independent task and route; mixed outcomes within one task count as failure.
    const direct = new Map<string, boolean>()
    const readFirst = new Map<string, boolean>()
    for (let i = rule.epoch; i < rule.examples.length; i += 1) {
      const ex = rule.examples[i] as StoredExample
      const bucket = ex.route === 'read_first' ? readFirst : direct
      bucket.set(ex.group, (bucket.get(ex.group) ?? true) && ex.success)
    }

    let readFirstSuccess = 0
    for (const ok of readFirst.values()) {
      if (ok) readFirstSuccess += 1
    }
    let directSuccess = 0
    for (const ok of direct.values()) {
      if (ok) directSuccess += 1
    }

    let independentControl = false
    for (const [group, worked] of direct) {
      if (worked) continue
      let otherPassed = 0
      for (const [readGroup, passed] of readFirst) {
        if (readGroup !== group && passed) otherPassed += 1
      }
      if (otherPassed >= 2) {
        independentControl = true
        break
      }
    }

    const improved = readFirstSuccess * direct.size > directSuccess * readFirst.size
    let status: RecoveryRuleStatus = rule.active ? 'retained' : 'proposed'
    if (rule.active && (hasCounterexample || !improved)) {
      rule.active = false
      rule.version += 1
      status = 'retired'
    } else if (!rule.active && readFirstSuccess >= 2 && independentControl && improved) {
      rule.active = true
      rule.version += 1
      status = 'applied'
    }

    if (status === 'retired') {
      // Fresh cohort required to re-qualify after contradictory evidence.
      rule.epoch = rule.examples.length
    }

    return {
      rule: RULE_NAMES[cls],
      failureClass: cls,
      status,
      version: rule.version,
      directSuccess,
      directTotal: direct.size,
      readFirstSuccess,
      readFirstTotal: readFirst.size,
      advice: RULE_ADVICE[cls],
    }
  }

  /**
   * Return whether the recovery rule for `failureClass` is currently active.
   * @param failureClass - edit failure class.
   * @returns `true` when empirically active.
   */
  isActive(failureClass: EditFailureClass): boolean {
    return this.rules.get(failureClass)?.active === true
  }

  /**
   * Return the concise recovery hint for `failureClass` ONLY when its evidence gate is active.
   * @param failureClass - edit failure class.
   * @returns recovery hint string, or `undefined` when inactive.
   */
  adviceFor(failureClass: EditFailureClass): string | undefined {
    return this.isActive(failureClass) ? RULE_ADVICE[failureClass] : undefined
  }

  /** Clear all accumulated rules and deduplication receipts. */
  clear(): void {
    this.rules.clear()
    this.seenObservationIds.clear()
  }
}
