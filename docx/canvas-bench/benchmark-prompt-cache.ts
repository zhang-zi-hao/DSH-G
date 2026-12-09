/**
 * KV-Cache prompt-cache regression gate and per-turn cache-drop diagnostic tool for
 * DeepSeek Harness + Multi-Resolution Code Canvas v2.
 *
 * Usage:
 *   pnpm exec tsx docx/canvas-bench/benchmark-prompt-cache.ts
 *   pnpm exec tsx docx/canvas-bench/benchmark-prompt-cache.ts --input docx/canvas-bench/runs/run-1.ndjson --threshold 85
 *   pnpm exec tsx docx/canvas-bench/benchmark-prompt-cache.ts --live --model deepseek-chat --gate foreground_followups --threshold 90 --output cache-report.json
 *
 * Default mode runs offline with zero API keys: it verifies the deterministic 128-row ledger
 * workload invariants, negative-control regression detection, foreground vs background receipt
 * isolation, and evaluates a deterministic healthy two-session fixture.
 *
 * @module canvas-bench/benchmark-prompt-cache
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Target ledger rows queried across the 6-turn cache-stability workload. */
export const WORKLOAD_ROWS = [127, 89, 6, 102, 49, 30] as const

/** Expected SHA-256 digest of the canonical 6-turn 128-row ledger prompt sequence. */
export const WORKLOAD_SHA256 = '083407997a6c7c4a0f892acfa8cf1dcd47478b7be03f4e55e3d31e34cda898da'

/** Canonical receipt stage classifying foreground turns separately from background work. */
export type ReceiptStage = 'foreground' | 'background_summary' | 'background_reviewer' | 'other'

/** Gate evaluation scope over measured turns and receipt stages. */
export type GateScope = 'all' | 'followups' | 'foreground_all' | 'foreground_followups'

/** One provider-reported token usage receipt from a model request. */
export interface UsageReceipt {
  readonly stage: string
  readonly model?: string
  readonly sessionId?: string
  readonly turn?: number
  readonly step?: number
  readonly inputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly outputTokens?: number
}

/** One turn of a benchmark session with answer scoring and raw usage receipts. */
export interface BenchmarkTurn {
  readonly turn: number
  readonly expected?: number
  readonly answer?: string
  readonly correct: boolean
  readonly elapsedSeconds?: number
  readonly error?: string
  readonly receipts: readonly UsageReceipt[]
}

/** One independent multi-turn benchmark session. */
export interface BenchmarkSession {
  readonly sessionId: string
  readonly source?: string
  readonly turns: readonly BenchmarkTurn[]
}

/** Aggregated token-usage totals over a collection of receipts. */
export interface ReceiptTotals {
  readonly requests: number
  readonly measuredRequests: number
  readonly measuredInputTokens: number
  readonly measuredCacheReadTokens: number
  readonly measuredUncachedInputTokens: number
  readonly hitRate: number | null
}

/** Diagnostic emitted when a follow-up turn exhibits a KV-cache hit-rate drop or prefix break. */
export interface CacheDropDiagnostic {
  readonly sessionId: string
  readonly turn: number
  readonly cause: 'missing_cache_metrics' | 'prefix_invalidation' | 'hit_rate_below_gate' | 'turn_over_turn_drop'
  readonly previousHitRate: number | null
  readonly currentHitRate: number | null
  readonly dropDelta: number | null
  readonly uncachedInputTokens: number
  readonly cacheReadTokens: number
  readonly inputTokens: number
  readonly detail: string
}

/** Thresholds governing hard pass/fail decisions for {@link evaluateCacheGate}. */
export interface CacheGateConfig {
  readonly scope: GateScope
  /** Required minimum hit rate in `[0, 1]` for the selected scope. */
  readonly threshold: number
  /** Required minimum foreground hit rate in `[0, 1]` on any single follow-up turn. */
  readonly minFollowupTurnHitRate: number
  /** Maximum allowed turn-over-turn foreground hit-rate drop in `[0, 1]` between consecutive follow-ups. */
  readonly maxTurnDropDelta: number
  /** Expected number of independent sessions (`undefined` allows any `>= 1`). */
  readonly expectedSessions?: number
  /** Expected number of turns per session (`undefined` allows any `>= 1`). */
  readonly expectedTurnsPerSession?: number
  /** When `true`, any background receipt fails the gate (foreground-only comparison). */
  readonly forbidBackgroundCalls?: boolean
}

/** Complete gate evaluation result separating foreground and background receipts. */
export interface CacheGateResult {
  readonly scope: GateScope
  readonly threshold: number
  readonly complete: boolean
  readonly passed: boolean
  readonly failureReasons: readonly string[]
  readonly all: ReceiptTotals
  readonly followups: ReceiptTotals
  readonly foregroundAll: ReceiptTotals
  readonly foregroundFollowups: ReceiptTotals
  readonly backgroundAll: ReceiptTotals
  readonly byStage: Readonly<Record<string, ReceiptTotals>>
  readonly diagnostics: readonly CacheDropDiagnostic[]
}

/** Self-check summary proving workload, scorer, and regression-gate invariants. */
export interface OfflineInvariantReport {
  readonly workloadSha256: string
  readonly workloadDigestMatch: boolean
  readonly scorerChecked: boolean
  readonly missingUsageInvalidatesGate: boolean
  readonly foregroundBackgroundIsolated: boolean
  readonly prefixRegressionDetected: boolean
}

/** Top-level JSON report emitted by the CLI. */
export interface PromptCacheReport {
  readonly mode: 'offline' | 'input' | 'live'
  readonly workloadSha256: string
  readonly rows: number
  readonly questionsPerSession: number
  readonly gate: GateScope
  readonly thresholdPercent: number
  readonly minFollowupTurnPercent: number
  readonly maxTurnDropPercent: number
  readonly forbidBackgroundCalls: boolean
  readonly invariants: OfflineInvariantReport
  readonly evaluation: CacheGateResult
  readonly passed: boolean
}

/**
 * Build the deterministic 6-turn 128-row ledger prompt workload.
 * @returns six ordered user prompts sharing a stable ledger prefix.
 */
export function buildLedgerWorkload(): readonly string[] {
  const ledgerLines: string[] = []
  for (let i = 0; i < 128; i += 1) {
    const id = String(i).padStart(3, '0')
    const segment = String(i % 9).padStart(2, '0')
    const paidOrders = 10 + (i % 37)
    const region = i % 4
    const ownerGroup = i % 5
    ledgerLines.push(
      `Campaign MK${id}: segment ${segment}, paid orders ${String(paidOrders)}, region ${String(region)}, campaign owner group ${String(ownerGroup)}.`,
    )
  }
  const ledger = ledgerLines.join('\n')
  return [
    `这是一份合成运营台账，供本会话连续核对。请只根据台账答题，用中文回答，不调用工具。\n${ledger}\nMK127 的 paid orders 是多少？`,
    '沿用刚才的台账，告诉我 MK089 的 paid orders。只需回答笔数。',
    '同一份台账中 MK006 的 paid orders 是多少？只回答笔数。',
    ...WORKLOAD_ROWS.slice(3).map(
      row => `继续查上面的台账，MK${String(row).padStart(3, '0')} 的 paid orders 是多少？只回答笔数。`,
    ),
  ]
}

/**
 * Compute the canonical SHA-256 digest of the workload prompts.
 * @param prompts - prompt array returned by {@link buildLedgerWorkload}.
 * @returns lowercase hex SHA-256 digest matching Python's `json.dumps(prompts, ensure_ascii=False)`.
 */
export function computeWorkloadSha256(prompts: readonly string[]): string {
  // Python `json.dumps(..., ensure_ascii=False)` uses `, ` separator between array elements.
  const pythonJson = `[${prompts.map(p => JSON.stringify(p)).join(', ')}]`
  return createHash('sha256').update(pythonJson, 'utf8').digest('hex')
}

/**
 * Validate whether a model answer states the exact paid-orders count for `row` without negation or competing counts.
 * @param answer - raw model answer text.
 * @param row - target row index in `0..127`.
 * @returns `true` if the answer strictly matches the expected count.
 */
export function isCorrectLedgerAnswer(answer: string, row: number): boolean {
  const compact = answer.replace(/[\s*`]/gu, '')
  const rowTag = String(row).padStart(3, '0')
  const expected = 10 + (row % 37)
  const pattern = new RegExp(
    `^(?:根据台账[，,])?(?:MK${rowTag}(?:的)?)?(?:paidorders|(?:已支付|已付款|付费|支付)?订单(?:笔数|数量|数)?)?(?:是|为|有|共计|共)?[：:]?${String(expected)}(?:笔|单)?[。.]?$`,
    'iu',
  )
  return pattern.test(compact)
}

/**
 * Normalize raw provider or runner stage labels into canonical foreground/background buckets.
 * @param rawStage - stage string attached to a usage receipt.
 * @returns normalized {@link ReceiptStage}.
 */
export function classifyStage(rawStage: string): ReceiptStage {
  const s = rawStage.trim().toLowerCase()
  if (s === 'foreground' || s === 'chat' || s === 'agent' || s === 'step') return 'foreground'
  if (s === 'background_summary' || s === 'summary' || s === 'canvas_summary' || s === 'compaction') {
    return 'background_summary'
  }
  if (s === 'background_reviewer' || s === 'reviewer' || s === 'review') {
    return 'background_reviewer'
  }
  return 'other'
}

/**
 * Check whether a usage receipt carries valid integer `inputTokens` and `cacheReadTokens`.
 * @param receipt - usage receipt to check.
 * @returns `true` when both counts are valid integers with `0 <= cacheReadTokens <= inputTokens` and `inputTokens > 0`.
 */
export function isMeasuredReceipt(receipt: UsageReceipt): boolean {
  const { inputTokens, cacheReadTokens } = receipt
  return (
    typeof inputTokens === 'number'
    && Number.isInteger(inputTokens)
    && inputTokens > 0
    && typeof cacheReadTokens === 'number'
    && Number.isInteger(cacheReadTokens)
    && cacheReadTokens >= 0
    && cacheReadTokens <= inputTokens
  )
}

/**
 * Aggregate token counts and hit rate across a list of receipts.
 * @param receipts - usage receipts to aggregate.
 * @returns totals; `hitRate` is `null` if any receipt is unmeasured or total input tokens is zero.
 */
export function aggregateReceipts(receipts: readonly UsageReceipt[]): ReceiptTotals {
  let measuredRequests = 0
  let measuredInputTokens = 0
  let measuredCacheReadTokens = 0
  for (const r of receipts) {
    if (!isMeasuredReceipt(r)) continue
    measuredRequests += 1
    measuredInputTokens += r.inputTokens
    measuredCacheReadTokens += r.cacheReadTokens ?? 0
  }
  const complete = measuredRequests === receipts.length
  const measuredUncachedInputTokens = measuredInputTokens - measuredCacheReadTokens
  const hitRate = complete && measuredInputTokens > 0
    ? Number((measuredCacheReadTokens / measuredInputTokens).toFixed(6))
    : null
  return {
    requests: receipts.length,
    measuredRequests,
    measuredInputTokens,
    measuredCacheReadTokens,
    measuredUncachedInputTokens,
    hitRate,
  }
}

function summarizeTurns(
  turns: readonly BenchmarkTurn[],
  stageFilter?: (stage: ReceiptStage) => boolean,
): ReceiptTotals {
  const receipts: UsageReceipt[] = []
  let hasEmptyTurn = false
  for (const turn of turns) {
    const matching = stageFilter === undefined
      ? turn.receipts
      : turn.receipts.filter(r => stageFilter(classifyStage(r.stage)))
    if (matching.length === 0) hasEmptyTurn = true
    for (const r of matching) receipts.push(r)
  }
  const totals = aggregateReceipts(receipts)
  if (hasEmptyTurn) {
    return { ...totals, hitRate: null }
  }
  return totals
}

/**
 * Inspect foreground receipts turn-by-turn to diagnose cache drops, prefix invalidations, and missing metrics.
 * @param sessions - benchmark sessions to inspect.
 * @param config - threshold settings for per-turn diagnostics.
 * @returns ordered list of per-turn cache-drop diagnostics.
 */
export function diagnoseCacheDrops(
  sessions: readonly BenchmarkSession[],
  config: Pick<CacheGateConfig, 'minFollowupTurnHitRate' | 'maxTurnDropDelta'>,
): readonly CacheDropDiagnostic[] {
  const diagnostics: CacheDropDiagnostic[] = []
  for (const session of sessions) {
    let prevFollowupHitRate: number | null = null
    let prevForegroundInputTokens = 0

    for (const turn of session.turns) {
      const fgReceipts = turn.receipts.filter(r => classifyStage(r.stage) === 'foreground')
      const fgTotals = aggregateReceipts(fgReceipts)
      if (fgReceipts.length === 0 || fgTotals.hitRate === null) {
        diagnostics.push({
          sessionId: session.sessionId,
          turn: turn.turn,
          cause: 'missing_cache_metrics',
          previousHitRate: prevFollowupHitRate,
          currentHitRate: null,
          dropDelta: null,
          uncachedInputTokens: fgTotals.measuredUncachedInputTokens,
          cacheReadTokens: fgTotals.measuredCacheReadTokens,
          inputTokens: fgTotals.measuredInputTokens,
          detail: fgReceipts.length === 0
            ? `Turn ${String(turn.turn)} has zero foreground usage receipts`
            : `Turn ${String(turn.turn)} has ${String(fgReceipts.length - fgTotals.measuredRequests)} unmeasured foreground receipt(s)`,
        })
        continue
      }

      if (turn.turn > 1) {
        const hitRate = fgTotals.hitRate
        const dropDelta = prevFollowupHitRate === null ? null : Number((prevFollowupHitRate - hitRate).toFixed(6))
        // Compare the first foreground step's cache read against the prior turn's final input tokens
        // so prefix breaks on multi-step turns are detected immediately.
        const firstFgCacheRead = fgReceipts[0]?.cacheReadTokens ?? fgTotals.measuredCacheReadTokens
        const prefixShrinkRatio = prevForegroundInputTokens > 0
          ? firstFgCacheRead / prevForegroundInputTokens
          : 1
        if (prefixShrinkRatio < 0.75 && hitRate < config.minFollowupTurnHitRate) {
          diagnostics.push({
            sessionId: session.sessionId,
            turn: turn.turn,
            cause: 'prefix_invalidation',
            previousHitRate: prevFollowupHitRate,
            currentHitRate: hitRate,
            dropDelta,
            uncachedInputTokens: fgTotals.measuredUncachedInputTokens,
            cacheReadTokens: fgTotals.measuredCacheReadTokens,
            inputTokens: fgTotals.measuredInputTokens,
            detail: `Prefix break on turn ${String(turn.turn)}: cache_read=${String(fgTotals.measuredCacheReadTokens)} vs prev_input=${String(prevForegroundInputTokens)} (hit_rate=${(hitRate * 100).toFixed(1)}%)`,
          })
        } else if (hitRate < config.minFollowupTurnHitRate) {
          diagnostics.push({
            sessionId: session.sessionId,
            turn: turn.turn,
            cause: 'hit_rate_below_gate',
            previousHitRate: prevFollowupHitRate,
            currentHitRate: hitRate,
            dropDelta,
            uncachedInputTokens: fgTotals.measuredUncachedInputTokens,
            cacheReadTokens: fgTotals.measuredCacheReadTokens,
            inputTokens: fgTotals.measuredInputTokens,
            detail: `Follow-up turn ${String(turn.turn)} hit_rate ${(hitRate * 100).toFixed(1)}% < floor ${(config.minFollowupTurnHitRate * 100).toFixed(1)}%`,
          })
        } else if (dropDelta !== null && dropDelta > config.maxTurnDropDelta) {
          diagnostics.push({
            sessionId: session.sessionId,
            turn: turn.turn,
            cause: 'turn_over_turn_drop',
            previousHitRate: prevFollowupHitRate,
            currentHitRate: hitRate,
            dropDelta,
            uncachedInputTokens: fgTotals.measuredUncachedInputTokens,
            cacheReadTokens: fgTotals.measuredCacheReadTokens,
            inputTokens: fgTotals.measuredInputTokens,
            detail: `Turn ${String(turn.turn)} hit_rate dropped by ${(dropDelta * 100).toFixed(1)}pp (${((prevFollowupHitRate ?? 0) * 100).toFixed(1)}% -> ${(hitRate * 100).toFixed(1)}%)`,
          })
        }
        prevFollowupHitRate = hitRate
      }

      // Track the last foreground step's input tokens as the expected prefix baseline for the next turn.
      const lastFg = fgReceipts.at(-1)
      if (lastFg !== undefined && isMeasuredReceipt(lastFg)) {
        prevForegroundInputTokens = lastFg.inputTokens
      }
    }
  }
  return diagnostics
}

/**
 * Evaluate the hard KV-cache regression gate over one or more sessions.
 * @param sessions - sessions with scored turns and provider usage receipts.
 * @param config - hard gate configuration.
 * @returns structured gate verdict with foreground/background separation and per-turn diagnostics.
 */
export function evaluateCacheGate(
  sessions: readonly BenchmarkSession[],
  config: CacheGateConfig,
): CacheGateResult {
  const turns = sessions.flatMap(s => s.turns)
  const followupTurns = turns.filter(t => t.turn > 1)
  const isForeground = (stage: ReceiptStage): boolean => stage === 'foreground'
  const isBackground = (stage: ReceiptStage): boolean =>
    stage === 'background_summary' || stage === 'background_reviewer'

  const all = summarizeTurns(turns)
  const followups = summarizeTurns(followupTurns)
  const foregroundAll = summarizeTurns(turns, isForeground)
  const foregroundFollowups = summarizeTurns(followupTurns, isForeground)

  const backgroundReceipts: UsageReceipt[] = []
  const stageBuckets = new Map<string, UsageReceipt[]>()
  for (const turn of turns) {
    for (const receipt of turn.receipts) {
      const canonical = classifyStage(receipt.stage)
      if (isBackground(canonical)) backgroundReceipts.push(receipt)
      const list = stageBuckets.get(canonical) ?? []
      list.push(receipt)
      stageBuckets.set(canonical, list)
    }
  }
  const backgroundAll = aggregateReceipts(backgroundReceipts)
  const byStage: Record<string, ReceiptTotals> = {}
  for (const [stage, list] of [...stageBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byStage[stage] = aggregateReceipts(list)
  }

  const failureReasons: string[] = []
  const uniqueSessionIds = new Set(sessions.map(s => s.sessionId).filter(id => id.length > 0))
  if (sessions.length === 0) {
    failureReasons.push('No benchmark sessions provided')
  }
  if (config.expectedSessions !== undefined && sessions.length !== config.expectedSessions) {
    failureReasons.push(`Expected ${String(config.expectedSessions)} sessions, got ${String(sessions.length)}`)
  }
  if (uniqueSessionIds.size !== sessions.length) {
    failureReasons.push('Session IDs must be non-empty and unique across independent sessions')
  }
  for (const s of sessions) {
    if (config.expectedTurnsPerSession !== undefined && s.turns.length !== config.expectedTurnsPerSession) {
      failureReasons.push(
        `Session ${s.sessionId} has ${String(s.turns.length)} turns, expected ${String(config.expectedTurnsPerSession)}`,
      )
    }
    for (const t of s.turns) {
      if (t.error !== undefined && t.error.length > 0) {
        failureReasons.push(`Session ${s.sessionId} turn ${String(t.turn)} error: ${t.error}`)
      }
      if (!t.correct) {
        failureReasons.push(`Session ${s.sessionId} turn ${String(t.turn)} failed answer correctness`)
      }
      if (t.receipts.length === 0) {
        failureReasons.push(`Session ${s.sessionId} turn ${String(t.turn)} has zero usage receipts`)
      }
    }
  }
  if (all.hitRate === null) {
    failureReasons.push('Unmeasured or incomplete token usage receipts invalidate the cache gate')
  }
  if (config.forbidBackgroundCalls === true && backgroundReceipts.length > 0) {
    failureReasons.push(
      `Unexpected ${String(backgroundReceipts.length)} background receipt(s) in foreground-only mode`,
    )
  }

  const scopeMap: Record<GateScope, ReceiptTotals> = {
    all,
    followups,
    foreground_all: foregroundAll,
    foreground_followups: foregroundFollowups,
  }
  const selectedTotals = scopeMap[config.scope]
  const complete = failureReasons.length === 0

  if (selectedTotals.hitRate === null) {
    failureReasons.push(`Scope "${config.scope}" has no computable hit rate`)
  } else if (selectedTotals.hitRate < config.threshold) {
    failureReasons.push(
      `Scope "${config.scope}" hit rate ${(selectedTotals.hitRate * 100).toFixed(2)}% < gate ${(config.threshold * 100).toFixed(2)}%`,
    )
  }

  const diagnostics = diagnoseCacheDrops(sessions, config)
  for (const diag of diagnostics) {
    failureReasons.push(`[${diag.sessionId} turn ${String(diag.turn)}] ${diag.detail}`)
  }

  return {
    scope: config.scope,
    threshold: config.threshold,
    complete,
    passed: failureReasons.length === 0,
    failureReasons,
    all,
    followups,
    foregroundAll,
    foregroundFollowups,
    backgroundAll,
    byStage,
    diagnostics,
  }
}

/**
 * Build a deterministic 2-session offline fixture modeling healthy Canvas v2 KV-cache reuse
 * with strictly separated background summary/reviewer calls.
 * @returns two 6-turn sessions that pass `foreground_followups >= 0.90`.
 */
export function buildHealthyOfflineFixture(): readonly BenchmarkSession[] {
  const sessions: BenchmarkSession[] = []
  for (let s = 0; s < 2; s += 1) {
    const turns: BenchmarkTurn[] = []
    let prefixTokens = 4_200
    for (let idx = 0; idx < WORKLOAD_ROWS.length; idx += 1) {
      const row = WORKLOAD_ROWS[idx]!
      const turnNum = idx + 1
      const deltaTokens = turnNum === 1 ? 0 : 180
      const inputTokens = prefixTokens + deltaTokens
      const cacheReadTokens = turnNum === 1 ? 0 : Math.floor(prefixTokens * 0.985)
      const expected = 10 + (row % 37)
      const answer = `${String(expected)} 笔`
      const receipts: UsageReceipt[] = [
        {
          stage: 'foreground',
          model: 'deepseek-chat',
          sessionId: `offline-healthy-${String(s + 1)}`,
          turn: turnNum,
          step: 1,
          inputTokens,
          cacheReadTokens,
          outputTokens: 24,
        },
      ]
      // Background summary refresh & reviewer calls run on separate prompts (low cache read),
      // demonstrating why foreground vs background receipts MUST be tracked separately.
      if (turnNum % 2 === 0) {
        receipts.push({
          stage: 'background_summary',
          model: 'deepseek-chat',
          sessionId: `offline-healthy-${String(s + 1)}`,
          turn: turnNum,
          inputTokens: 1_100,
          cacheReadTokens: 120,
          outputTokens: 96,
        })
      }
      if (turnNum === WORKLOAD_ROWS.length) {
        receipts.push({
          stage: 'background_reviewer',
          model: 'deepseek-chat',
          sessionId: `offline-healthy-${String(s + 1)}`,
          turn: turnNum,
          inputTokens: 900,
          cacheReadTokens: 0,
          outputTokens: 64,
        })
      }
      turns.push({
        turn: turnNum,
        expected,
        answer,
        correct: isCorrectLedgerAnswer(answer, row),
        elapsedSeconds: 0.42,
        receipts,
      })
      prefixTokens = inputTokens + 24
    }
    sessions.push({
      sessionId: `offline-healthy-${String(s + 1)}`,
      source: 'builtin:healthy-fixture',
      turns,
    })
  }
  return sessions
}

/**
 * Parse a headless DSH `.ndjson` run file into a {@link BenchmarkSession}.
 * Each `status` event with `phase === 'step_end'` becomes a foreground receipt (or background
 * when `row.stage` indicates summary/reviewer).
 * @param ndjsonPath - path to a DSH headless `.ndjson` log.
 * @returns parsed {@link BenchmarkSession}.
 */
export function loadSessionFromNdjson(ndjsonPath: string): BenchmarkSession {
  const raw = readFileSync(ndjsonPath, 'utf8')
  const lines = raw.split(/\r?\n/u).filter(line => line.trim().length > 0)
  let sessionId = basename(ndjsonPath)
  let finalCompleted = true
  let errorText: string | undefined
  const turnsMap = new Map<number, UsageReceipt[]>()

  for (const line of lines) {
    const row = JSON.parse(line) as Record<string, unknown>
    if (row.type === 'session' && typeof row.sessionId === 'string' && row.sessionId.length > 0) {
      sessionId = row.sessionId
    } else if (row.type === 'status' && row.phase === 'step_end') {
      const turnNum = Number(row.turn ?? 1)
      const stepNum = Number(row.step ?? 1)
      const usage = (row.usage ?? {}) as Record<string, unknown>
      const rawCacheRead = usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cachedInputTokens
      const rawInput = usage.inputTokens
      const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
      const cacheRead = rawCacheRead === undefined ? undefined : Number(rawCacheRead)
      // In DSH usage payloads, `inputTokens` is often uncached input; total prompt input = uncached + cacheRead + cacheWrite.
      const baseInput = Number(rawInput ?? 0)
      const totalInput = cacheRead !== undefined && Number.isFinite(cacheRead)
        ? baseInput + cacheRead + (Number.isFinite(cacheWrite) ? cacheWrite : 0)
        : baseInput
      const receipt: UsageReceipt = {
        stage: typeof row.stage === 'string' ? row.stage : 'foreground',
        ...(typeof row.model === 'string' ? { model: row.model } : {}),
        sessionId,
        turn: turnNum,
        step: stepNum,
        inputTokens: Math.round(totalInput),
        ...(cacheRead === undefined || !Number.isFinite(cacheRead) ? {} : { cacheReadTokens: Math.round(cacheRead) }),
        ...(Number.isFinite(cacheWrite) ? { cacheWriteTokens: Math.round(cacheWrite) } : {}),
        ...(typeof usage.outputTokens === 'number' ? { outputTokens: Math.round(usage.outputTokens) } : {}),
      }
      const list = turnsMap.get(turnNum) ?? []
      list.push(receipt)
      turnsMap.set(turnNum, list)
    } else if (row.type === 'final') {
      const reason = (row.reason ?? {}) as Record<string, unknown>
      const kind = String(reason.kind ?? '')
      if (kind.length > 0 && kind !== 'completed') {
        finalCompleted = false
        errorText = `Run ended with reason=${kind}`
      }
    }
  }

  // If a single-turn multi-step agent run is provided, project each step as a synthetic turn
  // so turn-over-turn KV-cache progression across steps can be gated cleanly.
  const sortedTurnNums = [...turnsMap.keys()].sort((a, b) => a - b)
  const turns: BenchmarkTurn[] = []
  if (sortedTurnNums.length === 1) {
    const onlyReceipts = turnsMap.get(sortedTurnNums[0]!) ?? []
    for (let i = 0; i < onlyReceipts.length; i += 1) {
      turns.push({
        turn: i + 1,
        correct: finalCompleted,
        ...(errorText === undefined ? {} : { error: errorText }),
        receipts: [onlyReceipts[i]!],
      })
    }
  } else {
    for (const turnNum of sortedTurnNums) {
      turns.push({
        turn: turnNum,
        correct: finalCompleted,
        ...(errorText === undefined ? {} : { error: errorText }),
        receipts: turnsMap.get(turnNum) ?? [],
      })
    }
  }

  return {
    sessionId,
    source: ndjsonPath,
    turns,
  }
}

/**
 * Run deterministic offline self-checks verifying workload digest, answer scorer,
 * missing-usage invalidation, foreground/background isolation, and prefix-break detection.
 * @returns structured {@link OfflineInvariantReport}.
 */
export function runOfflineInvariants(): OfflineInvariantReport {
  const prompts = buildLedgerWorkload()
  const digest = computeWorkloadSha256(prompts)
  if (digest !== WORKLOAD_SHA256) {
    throw new Error(`Workload SHA-256 mismatch: expected ${WORKLOAD_SHA256}, got ${digest}`)
  }

  // Answer scorer positive & negative controls.
  if (
    !isCorrectLedgerAnswer('26 笔', 127)
    || !isCorrectLedgerAnswer('MK127 的已支付订单数是 26 单。', 127)
    || isCorrectLedgerAnswer('不是 26 单', 127)
    || isCorrectLedgerAnswer('25 笔', 127)
  ) {
    throw new Error('Ledger answer scorer invariant failed')
  }

  // Missing cache_read_tokens must invalidate the gate.
  const healthy = buildHealthyOfflineFixture()
  const brokenMissing: BenchmarkSession[] = healthy.map((s, sIdx) =>
    sIdx === 0
      ? {
          ...s,
          turns: s.turns.map((t, tIdx) =>
            tIdx === 0
              ? {
                  ...t,
                  receipts: t.receipts.map((r, rIdx) => {
                    if (rIdx !== 0) return r
                    const { cacheReadTokens: _omit, ...rest } = r
                    return rest
                  }),
                }
              : t,
          ),
        }
      : s,
  )
  const missingResult = evaluateCacheGate(brokenMissing, {
    scope: 'foreground_followups',
    threshold: 0.9,
    minFollowupTurnHitRate: 0.85,
    maxTurnDropDelta: 0.15,
    expectedSessions: 2,
    expectedTurnsPerSession: WORKLOAD_ROWS.length,
  })
  if (missingResult.passed) {
    throw new Error('Missing cacheReadTokens failed to invalidate the gate')
  }

  // Background calls must not drag down `foreground_followups`, while `all` reflects them.
  const healthyEval = evaluateCacheGate(healthy, {
    scope: 'foreground_followups',
    threshold: 0.9,
    minFollowupTurnHitRate: 0.85,
    maxTurnDropDelta: 0.15,
    expectedSessions: 2,
    expectedTurnsPerSession: WORKLOAD_ROWS.length,
  })
  if (
    !healthyEval.passed
    || healthyEval.foregroundFollowups.hitRate === null
    || healthyEval.backgroundAll.requests === 0
    || healthyEval.foregroundFollowups.hitRate <= (healthyEval.all.hitRate ?? 1)
  ) {
    throw new Error('Foreground/background receipt separation invariant failed')
  }

  // Prefix churn on turn 4 must trigger a `prefix_invalidation` diagnostic and fail the gate.
  const regressed: BenchmarkSession[] = healthy.map((s, sIdx) =>
    sIdx === 0
      ? {
          ...s,
          turns: s.turns.map((t, tIdx) =>
            tIdx === 3
              ? {
                  ...t,
                  receipts: [
                    {
                      stage: 'foreground',
                      model: 'deepseek-chat',
                      sessionId: s.sessionId,
                      turn: t.turn,
                      step: 1,
                      inputTokens: 4_800,
                      cacheReadTokens: 600,
                      outputTokens: 24,
                    },
                  ],
                }
              : t,
          ),
        }
      : s,
  )
  const regressedEval = evaluateCacheGate(regressed, {
    scope: 'foreground_followups',
    threshold: 0.9,
    minFollowupTurnHitRate: 0.85,
    maxTurnDropDelta: 0.15,
    expectedSessions: 2,
    expectedTurnsPerSession: WORKLOAD_ROWS.length,
  })
  const detectedPrefixBreak = !regressedEval.passed
    && regressedEval.diagnostics.some(d => d.cause === 'prefix_invalidation' && d.turn === 4)
  if (!detectedPrefixBreak) {
    throw new Error('Prefix-invalidation negative control failed to trigger diagnostic')
  }

  return {
    workloadSha256: digest,
    workloadDigestMatch: true,
    scorerChecked: true,
    missingUsageInvalidatesGate: true,
    foregroundBackgroundIsolated: true,
    prefixRegressionDetected: true,
  }
}

interface LiveRunOptions {
  readonly model: string
  readonly timeoutSeconds: number
  readonly patchPath?: string
  readonly sessionsCount: number
}

function runLiveSessions(prompts: readonly string[], options: LiveRunOptions): readonly BenchmarkSession[] {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? ''
  if (apiKey.length === 0) {
    throw new Error('--live requires DEEPSEEK_API_KEY in the environment')
  }
  const workRoot = mkdtempSync(join(tmpdir(), 'dsh-kv-cache-gate-'))
  const sessions: BenchmarkSession[] = []
  try {
    for (let s = 0; s < options.sessionsCount; s += 1) {
      const sessionDir = join(workRoot, `session-${String(s + 1)}`)
      const outNdjson = join(workRoot, `session-${String(s + 1)}.ndjson`)
      const dshArgs = ['dsh', '--profile', 'headless', '--output', 'ndjson']
      if (options.patchPath !== undefined) {
        dshArgs.push('--patch', options.patchPath)
      }
      // Execute the first turn to create a session, then resume for turns 2..N.
      const turns: BenchmarkTurn[] = []
      let sessionId = `live-${String(s + 1)}`
      for (let idx = 0; idx < prompts.length; idx += 1) {
        const prompt = prompts[idx]!
        const row = WORKLOAD_ROWS[idx]!
        const turnNum = idx + 1
        const startMs = Date.now()
        const cmdArgs = turnNum === 1
          ? [...dshArgs, prompt]
          : [...dshArgs, '--resume', sessionId, prompt]
        const res = spawnSync('pnpm', cmdArgs, {
          cwd: process.cwd(),
          env: {
            ...process.env,
            DEEPSEEK_MODEL: options.model,
            DSH_HOME: sessionDir,
          },
          encoding: 'utf8',
          timeout: options.timeoutSeconds * 1000,
          shell: process.platform === 'win32',
        })
        const elapsedSeconds = Number(((Date.now() - startMs) / 1000).toFixed(3))
        if (res.stdout.length > 0) {
          writeFileSync(outNdjson, res.stdout, 'utf8')
        }
        const receipts: UsageReceipt[] = []
        let answer = ''
        let turnError: string | undefined = res.status === 0 ? undefined : `dsh exited with code ${String(res.status)}`
        for (const line of res.stdout.split(/\r?\n/u)) {
          if (line.trim().length === 0) continue
          try {
            const ev = JSON.parse(line) as Record<string, unknown>
            if (ev.type === 'session' && typeof ev.sessionId === 'string') {
              sessionId = ev.sessionId
            } else if (ev.type === 'status' && ev.phase === 'step_end') {
              const usage = (ev.usage ?? {}) as Record<string, unknown>
              const rawCacheRead = usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cachedInputTokens
              const cacheRead = rawCacheRead === undefined ? undefined : Number(rawCacheRead)
              const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
              const baseInput = Number(usage.inputTokens ?? 0)
              const totalInput = cacheRead !== undefined && Number.isFinite(cacheRead)
                ? baseInput + cacheRead + (Number.isFinite(cacheWrite) ? cacheWrite : 0)
                : baseInput
              receipts.push({
                stage: typeof ev.stage === 'string' ? ev.stage : 'foreground',
                model: options.model,
                sessionId,
                turn: turnNum,
                step: Number(ev.step ?? receipts.length + 1),
                inputTokens: Math.round(totalInput),
                ...(cacheRead === undefined || !Number.isFinite(cacheRead)
                  ? {}
                  : { cacheReadTokens: Math.round(cacheRead) }),
                ...(typeof usage.outputTokens === 'number' ? { outputTokens: Math.round(usage.outputTokens) } : {}),
              })
            } else if (ev.type === 'final' && typeof ev.text === 'string') {
              answer = ev.text.trim()
            }
          } catch (err: unknown) {
            // Non-JSON log line emitted to stdout by pnpm or tsx; ignore.
            void err
          }
        }
        if (res.error !== undefined) {
          turnError = res.error.message
        }
        turns.push({
          turn: turnNum,
          expected: 10 + (row % 37),
          answer,
          correct: isCorrectLedgerAnswer(answer, row),
          elapsedSeconds,
          ...(turnError === undefined ? {} : { error: turnError }),
          receipts,
        })
        if (turnError !== undefined) break
      }
      sessions.push({ sessionId, source: 'live:dsh', turns })
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
  return sessions
}

interface CliArgs {
  readonly live: boolean
  readonly model: string
  readonly gate: GateScope
  readonly thresholdPercent: number
  readonly minFollowupTurnPercent: number
  readonly maxTurnDropPercent: number
  readonly timeoutSeconds: number
  readonly forbidBackgroundCalls: boolean
  readonly patchPath?: string
  readonly outputPath?: string
  readonly inputFiles: readonly string[]
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let live = false
  let model = 'deepseek-chat'
  let gate: GateScope = 'foreground_followups'
  let thresholdPercent = 90
  let minFollowupTurnPercent = 85
  let maxTurnDropPercent = 15
  let timeoutSeconds = 320
  let forbidBackgroundCalls = false
  let patchPath: string | undefined
  let outputPath: string | undefined
  const inputFiles: string[] = []

  const validGates = new Set<GateScope>(['all', 'followups', 'foreground_all', 'foreground_followups'])

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--live') {
      live = true
    } else if (arg === '--forbid-background' || arg === '--disable-learning') {
      forbidBackgroundCalls = true
    } else if (arg === '--model' && argv[i + 1] !== undefined) {
      model = argv[i + 1]!
      i += 1
    } else if (arg === '--gate' && argv[i + 1] !== undefined) {
      const candidate = argv[i + 1] as GateScope
      if (!validGates.has(candidate)) {
        throw new Error(`Invalid --gate "${argv[i + 1]!}". Expected one of: ${[...validGates].join(', ')}`)
      }
      gate = candidate
      i += 1
    } else if (arg === '--threshold' && argv[i + 1] !== undefined) {
      thresholdPercent = Number(argv[i + 1]!)
      i += 1
    } else if (arg === '--min-turn-hit-rate' && argv[i + 1] !== undefined) {
      minFollowupTurnPercent = Number(argv[i + 1]!)
      i += 1
    } else if (arg === '--max-turn-drop' && argv[i + 1] !== undefined) {
      maxTurnDropPercent = Number(argv[i + 1]!)
      i += 1
    } else if (arg === '--timeout' && argv[i + 1] !== undefined) {
      timeoutSeconds = Number(argv[i + 1]!)
      i += 1
    } else if (arg === '--patch' && argv[i + 1] !== undefined) {
      patchPath = argv[i + 1]!
      i += 1
    } else if (arg === '--output' && argv[i + 1] !== undefined) {
      outputPath = argv[i + 1]!
      i += 1
    } else if (arg === '--input' && argv[i + 1] !== undefined) {
      inputFiles.push(argv[i + 1]!)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: tsx docx/canvas-bench/benchmark-prompt-cache.ts [options]',
        '  --live                      Execute live DSH sessions (requires DEEPSEEK_API_KEY)',
        '  --input <file.ndjson>       Evaluate recorded headless DSH .ndjson log(s) offline',
        '  --model <id>                Model ID for --live (default: deepseek-chat)',
        '  --gate <scope>              all | followups | foreground_all | foreground_followups (default: foreground_followups)',
        '  --threshold <percent>       Minimum aggregate hit rate % (default: 90)',
        '  --min-turn-hit-rate <pct>   Minimum single follow-up turn foreground hit rate % (default: 85)',
        '  --max-turn-drop <pct>       Max allowed turn-over-turn foreground hit rate drop pp (default: 15)',
        '  --forbid-background         Fail if any background summary/reviewer receipts occur',
        '  --patch <file.yml>          Optional cordis patch overlay for --live',
        '  --timeout <seconds>         Per-turn timeout in seconds for --live (default: 320)',
        '  --output <file.json>        Write JSON report to file instead of stdout',
      ].join('\n'))
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (
    !Number.isFinite(thresholdPercent) || thresholdPercent < 0 || thresholdPercent > 100
    || !Number.isFinite(minFollowupTurnPercent) || minFollowupTurnPercent < 0 || minFollowupTurnPercent > 100
    || !Number.isFinite(maxTurnDropPercent) || maxTurnDropPercent < 0 || maxTurnDropPercent > 100
    || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0
  ) {
    throw new Error('Thresholds must be in [0, 100] and timeout must be > 0')
  }

  return {
    live,
    model,
    gate,
    thresholdPercent,
    minFollowupTurnPercent,
    maxTurnDropPercent,
    timeoutSeconds,
    forbidBackgroundCalls,
    ...(patchPath === undefined ? {} : { patchPath }),
    ...(outputPath === undefined ? {} : { outputPath }),
    inputFiles,
  }
}

/**
 * CLI entrypoint.
 * @param argv - command-line arguments excluding node and script path.
 * @returns exit code (`0` on pass, `1` on gate failure).
 */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const args = parseCliArgs(argv)
  const invariants = runOfflineInvariants()
  const prompts = buildLedgerWorkload()

  let mode: PromptCacheReport['mode'] = 'offline'
  let sessions: readonly BenchmarkSession[]
  let expectedSessions: number | undefined = 2
  let expectedTurnsPerSession: number | undefined = WORKLOAD_ROWS.length

  if (args.live) {
    mode = 'live'
    sessions = runLiveSessions(prompts, {
      model: args.model,
      timeoutSeconds: args.timeoutSeconds,
      sessionsCount: 2,
      ...(args.patchPath === undefined ? {} : { patchPath: args.patchPath }),
    })
  } else if (args.inputFiles.length > 0) {
    mode = 'input'
    sessions = args.inputFiles.map(file => loadSessionFromNdjson(file))
    expectedSessions = undefined
    expectedTurnsPerSession = undefined
  } else {
    sessions = buildHealthyOfflineFixture()
  }

  const evaluation = evaluateCacheGate(sessions, {
    scope: args.gate,
    threshold: args.thresholdPercent / 100,
    minFollowupTurnHitRate: args.minFollowupTurnPercent / 100,
    maxTurnDropDelta: args.maxTurnDropPercent / 100,
    forbidBackgroundCalls: args.forbidBackgroundCalls,
    ...(expectedSessions === undefined ? {} : { expectedSessions }),
    ...(expectedTurnsPerSession === undefined ? {} : { expectedTurnsPerSession }),
  })

  const report: PromptCacheReport = {
    mode,
    workloadSha256: invariants.workloadSha256,
    rows: 128,
    questionsPerSession: prompts.length,
    gate: args.gate,
    thresholdPercent: args.thresholdPercent,
    minFollowupTurnPercent: args.minFollowupTurnPercent,
    maxTurnDropPercent: args.maxTurnDropPercent,
    forbidBackgroundCalls: args.forbidBackgroundCalls,
    invariants,
    evaluation,
    passed: evaluation.passed,
  }

  const json = `${JSON.stringify(report, null, 2)}\n`
  if (args.outputPath !== undefined) {
    writeFileSync(args.outputPath, json, 'utf8')
  } else {
    process.stdout.write(json)
  }
  return report.passed ? 0 : 1
}

const isEntrypoint = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isEntrypoint) {
  process.exitCode = main()
}
