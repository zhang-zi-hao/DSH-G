/**
 * Pure, deterministic counterfactual replay optimizer for Canvas Epoch compaction policies
 * and model-window-aware adaptive `epochTriggerTokens` scaling.
 *
 * Evaluates candidate `(epochTriggerTokens, evictCooldownSteps, hotAttentionFloor, cutAmortizationFactor)`
 * tuples over `CanvasTrajectory` or Session event summaries and enforces a strict zero-regression
 * promotion gate across all historical replay cases.
 *
 * @module @deepseek-ai/dsh-canvas-context/replay-optimizer
 */

import { CanvasError, type CanvasTrajectory } from '@deepseek-ai/dsh-canvas'

/** Candidate Epoch compaction policy evaluated by the counterfactual replay engine. */
export interface CanvasEpochPolicy {
  /** Human-readable policy identifier. */
  readonly name: string
  /** Session token watermark triggering one Epoch coarsening sweep (`>= 1`). */
  readonly epochTriggerTokens: number
  /** Minimum model steps between two Epoch sweeps (`>= 0`). */
  readonly evictCooldownSteps: number
  /** PPR attention floor (`[0, 1]`) above which hot nodes resist coarsening. */
  readonly hotAttentionFloor: number
  /** Prefix KV-cache invalidation amortization ratio (`(0, 1]`, e.g. `0.08`). */
  readonly cutAmortizationFactor: number
}

/** One chronological step inside a {@link ReplayCase}. */
export interface ReplayStepEvent {
  /** Monotonic 0-based step index. */
  readonly stepIndex: number
  /** Net newly appended tokens in this step (`>= 0`). */
  readonly deltaTokens: number
  /** Cold/older tokens eligible for coarsening if an Epoch sweep runs at this step (`>= 0`). */
  readonly reclaimableTokens?: number
  /** Hot working-set tokens protected by high PPR attention (`>= 0`). */
  readonly hotTokens?: number
  /** Workspace-relative file paths edited during this step. */
  readonly editedPaths?: readonly string[]
  /** Workspace-relative file paths unfolded to L4 source during this step. */
  readonly unfoldedPaths?: readonly string[]
  /** Optional PPR attention score per unfolded path at this step (`[0, 1]`). */
  readonly attentionByPath?: Readonly<Record<string, number>>
}

/** Self-contained replay case derived from a `CanvasTrajectory` or Session log summary. */
export interface ReplayCase {
  /** Stable case identifier. */
  readonly id: string
  /** Working-set token budget ceiling for this task. */
  readonly budgetTokens: number
  /** Chronological step events. */
  readonly steps: readonly ReplayStepEvent[]
  /** Workspace-relative files edited across the task. */
  readonly editedFiles: readonly string[]
}

/** Exact deterministic metrics computed by replaying one {@link CanvasEpochPolicy} on a {@link ReplayCase}. */
export interface ReplayMetrics {
  /** Maximum active Session tokens observed across all steps. */
  readonly peakTokens: number
  /** Cumulative tail tokens rewritten by Epoch `SurfaceOp.replace` sweeps (KV-cache misses). */
  readonly uncachedRewriteTokens: number
  /** Cumulative active tokens billed across all steps (sum of per-step context sizes). */
  readonly totalTokens: number
  /** Fraction of edited files retained in L4 source view (`[0, 1]`). */
  readonly contextHitRate: number
  /** Total number of Epoch sweeps executed during the replay. */
  readonly epochSweeps: number
}

/** Comparison of one candidate policy against the baseline across a replay corpus. */
export interface PolicyComparison {
  /** Evaluated candidate policy. */
  readonly candidate: CanvasEpochPolicy
  /** Aggregate baseline metrics summed/averaged across the corpus. */
  readonly baselineMetrics: ReplayMetrics
  /** Aggregate candidate metrics summed/averaged across the corpus. */
  readonly candidateMetrics: ReplayMetrics
  /** Number of individual cases where the candidate regressed against baseline. */
  readonly historicalRegressions: number
  /** Whether the candidate strictly improved the aggregate objective over baseline. */
  readonly improved: boolean
  /** Whether `historicalRegressions === 0`. */
  readonly zeroRegression: boolean
}

/** Strict zero-regression promotion verdict returned by {@link evaluateCandidatePolicies}. */
export interface PolicyPromotionVerdict {
  /** `'promoted'` only when a candidate beats baseline with zero historical regressions. */
  readonly outcome: 'promoted' | 'retained'
  /** Baseline policy before evaluation. */
  readonly baseline: CanvasEpochPolicy
  /** Winning policy (`baseline` when `'retained'`). */
  readonly selected: CanvasEpochPolicy
  /** Per-candidate comparison records in input order. */
  readonly comparisons: readonly PolicyComparison[]
  /** Concise explanation of the verdict. */
  readonly reason: string
}

/** Default baseline Epoch policy matching `@deepseek-ai/dsh-canvas-context` defaults. */
export const DEFAULT_BASELINE_POLICY: CanvasEpochPolicy = {
  name: 'baseline-default',
  epochTriggerTokens: 80_000,
  evictCooldownSteps: 10,
  hotAttentionFloor: 0.65,
  cutAmortizationFactor: 0.08,
}

/** Standard grid of candidate Epoch policies for offline Pareto comparison. */
export const DEFAULT_CANDIDATE_POLICIES: readonly CanvasEpochPolicy[] = [
  {
    name: 'cache-conservative',
    epochTriggerTokens: 110_000,
    evictCooldownSteps: 14,
    hotAttentionFloor: 0.6,
    cutAmortizationFactor: 0.12,
  },
  {
    name: 'balanced-kv',
    epochTriggerTokens: 96_000,
    evictCooldownSteps: 12,
    hotAttentionFloor: 0.65,
    cutAmortizationFactor: 0.1,
  },
  {
    name: 'tight-window',
    epochTriggerTokens: 64_000,
    evictCooldownSteps: 8,
    hotAttentionFloor: 0.7,
    cutAmortizationFactor: 0.06,
  },
]

function validatePolicy(policy: CanvasEpochPolicy): void {
  if (!Number.isSafeInteger(policy.epochTriggerTokens) || policy.epochTriggerTokens < 1) {
    throw new CanvasError('replay-optimizer: epochTriggerTokens must be an integer >= 1', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isSafeInteger(policy.evictCooldownSteps) || policy.evictCooldownSteps < 0) {
    throw new CanvasError('replay-optimizer: evictCooldownSteps must be an integer >= 0', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isFinite(policy.hotAttentionFloor) || policy.hotAttentionFloor < 0 || policy.hotAttentionFloor > 1) {
    throw new CanvasError('replay-optimizer: hotAttentionFloor must be in [0, 1]', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isFinite(policy.cutAmortizationFactor) || policy.cutAmortizationFactor <= 0 || policy.cutAmortizationFactor > 1) {
    throw new CanvasError('replay-optimizer: cutAmortizationFactor must be in (0, 1]', 'CANVAS_INVALID_ARGUMENT')
  }
}

function pathFromNodeTarget(target: string | undefined): string | undefined {
  if (target === undefined) return undefined
  if (target.startsWith('mod:')) return target.slice(4)
  if (target.startsWith('sym:') || target.startsWith('seg:')) {
    const rest = target.slice(4)
    const hash = rest.indexOf('#')
    return hash === -1 ? rest : rest.slice(0, hash)
  }
  return undefined
}

/**
 * Convert a committed {@link CanvasTrajectory} into a deterministic {@link ReplayCase}.
 * @param trajectory - lossless trajectory exported by `ctx.canvasContext.exportTrajectory`.
 * @param id - optional case identifier (defaults to `trajectory.sessionId`).
 * @returns normalized replay case.
 */
export function replayCaseFromTrajectory(trajectory: CanvasTrajectory, id?: string): ReplayCase {
  const steps: ReplayStepEvent[] = []
  let prevUsed = 0
  for (let i = 0; i < trajectory.steps.length; i += 1) {
    const step = trajectory.steps[i] as (typeof trajectory.steps)[number]
    const deltaTokens = Math.max(0, step.usedTokens - prevUsed)
    const reclaimableTokens = Math.max(0, Math.floor(step.usedTokens * 0.45))
    const hotTokens = Math.max(0, step.usedTokens - reclaimableTokens)
    const path = pathFromNodeTarget(step.target)
    const unfoldedPaths = (step.action === 'unfold' || step.action === 'focus') && path !== undefined
      ? [path]
      : undefined
    steps.push({
      stepIndex: i,
      deltaTokens: deltaTokens > 0 ? deltaTokens : (step.action === 'note' ? 64 : 0),
      reclaimableTokens,
      hotTokens,
      ...(unfoldedPaths === undefined ? {} : { unfoldedPaths }),
    })
    prevUsed = step.usedTokens
  }
  return {
    id: id ?? trajectory.sessionId,
    budgetTokens: Math.max(1, trajectory.budgetTokens),
    steps,
    editedFiles: [...trajectory.editedFiles],
  }
}

/**
 * Deterministically simulate one {@link CanvasEpochPolicy} on a single {@link ReplayCase}.
 * @param replayCase - task trace to replay.
 * @param policy - candidate Epoch compaction policy.
 * @returns exact {@link ReplayMetrics} for the replay.
 */
export function replayPolicyOnCase(replayCase: ReplayCase, policy: CanvasEpochPolicy): ReplayMetrics {
  validatePolicy(policy)
  if (replayCase.steps.length === 0) {
    return {
      peakTokens: 0,
      uncachedRewriteTokens: 0,
      totalTokens: 0,
      contextHitRate: 1,
      epochSweeps: 0,
    }
  }

  let activeTokens = 0
  let peakTokens = 0
  let uncachedRewriteTokens = 0
  let totalTokens = 0
  let epochSweeps = 0
  let stepsSinceSweep = Number.POSITIVE_INFINITY
  let pendingReclaimable = 0

  const retainedPaths = new Map<string, number>()
  const hitEditedPaths = new Set<string>()
  const allEdited = new Set<string>(replayCase.editedFiles)

  for (const step of replayCase.steps) {
    const delta = Math.max(0, Math.round(step.deltaTokens))
    activeTokens += delta
    pendingReclaimable += Math.max(0, Math.round(step.reclaimableTokens ?? Math.floor(delta * 0.5)))

    if (step.unfoldedPaths !== undefined) {
      for (const path of step.unfoldedPaths) {
        const attn = step.attentionByPath?.[path] ?? 0.75
        retainedPaths.set(path, Math.max(retainedPaths.get(path) ?? 0, attn))
      }
    }
    if (step.editedPaths !== undefined) {
      for (const path of step.editedPaths) {
        allEdited.add(path)
        if (retainedPaths.has(path)) hitEditedPaths.add(path)
      }
    }

    if (activeTokens > peakTokens) peakTokens = activeTokens

    const hotProtected = Math.max(0, Math.round(step.hotTokens ?? Math.floor(activeTokens * policy.hotAttentionFloor * 0.4)))
    const eligibleReclaim = Math.min(pendingReclaimable, Math.max(0, activeTokens - hotProtected))
    const canSweep = activeTokens >= policy.epochTriggerTokens
      && stepsSinceSweep >= policy.evictCooldownSteps
      && eligibleReclaim > 0

    if (canSweep) {
      const estimatedTail = Math.max(0, activeTokens - eligibleReclaim)
      const minBatchSavings = Math.max(
        Math.floor(replayCase.budgetTokens * 0.15),
        Math.floor(estimatedTail * policy.cutAmortizationFactor),
      )
      const highPressure = activeTokens >= policy.epochTriggerTokens * 3
      if (highPressure || eligibleReclaim >= minBatchSavings) {
        activeTokens = Math.max(0, activeTokens - eligibleReclaim)
        pendingReclaimable = Math.max(0, pendingReclaimable - eligibleReclaim)
        uncachedRewriteTokens += estimatedTail
        epochSweeps += 1
        stepsSinceSweep = 0

        for (const [path, attn] of retainedPaths) {
          if (attn < policy.hotAttentionFloor) {
            retainedPaths.delete(path)
          }
        }
      } else {
        stepsSinceSweep += 1
      }
    } else {
      stepsSinceSweep += 1
    }

    totalTokens += activeTokens
  }

  for (const edited of replayCase.editedFiles) {
    if (retainedPaths.has(edited)) hitEditedPaths.add(edited)
  }

  const contextHitRate = allEdited.size === 0
    ? 1
    : Math.round((hitEditedPaths.size / allEdited.size) * 1000) / 1000

  return {
    peakTokens,
    uncachedRewriteTokens,
    totalTokens,
    contextHitRate,
    epochSweeps,
  }
}

function objectiveCost(metrics: ReplayMetrics): number {
  return metrics.uncachedRewriteTokens + Math.round(metrics.totalTokens * 0.25)
}

function isCaseRegression(baseline: ReplayMetrics, candidate: ReplayMetrics): boolean {
  if (candidate.contextHitRate < baseline.contextHitRate) return true
  if (candidate.peakTokens > Math.ceil(baseline.peakTokens * 1.05)) return true
  if (candidate.uncachedRewriteTokens > baseline.uncachedRewriteTokens && candidate.totalTokens >= baseline.totalTokens) {
    return true
  }
  return false
}

function aggregateMetrics(items: readonly ReplayMetrics[]): ReplayMetrics {
  let peakTokens = 0
  let uncachedRewriteTokens = 0
  let totalTokens = 0
  let hitSum = 0
  let epochSweeps = 0
  for (const m of items) {
    if (m.peakTokens > peakTokens) peakTokens = m.peakTokens
    uncachedRewriteTokens += m.uncachedRewriteTokens
    totalTokens += m.totalTokens
    hitSum += m.contextHitRate
    epochSweeps += m.epochSweeps
  }
  return {
    peakTokens,
    uncachedRewriteTokens,
    totalTokens,
    contextHitRate: Math.round((hitSum / items.length) * 1000) / 1000,
    epochSweeps,
  }
}

/**
 * Evaluate candidate Epoch policies against `baseline` over `cases` using a strict zero-regression
 * promotion gate. A candidate promotes only when it has zero per-case regressions and strictly
 * reduces the combined KV-cache rewrite + total-token cost.
 * @param cases - historical replay cases.
 * @param baseline - current active policy.
 * @param candidates - candidate policies to compare.
 * @returns deterministic {@link PolicyPromotionVerdict}.
 */
export function evaluateCandidatePolicies(
  cases: readonly ReplayCase[],
  baseline: CanvasEpochPolicy,
  candidates: readonly CanvasEpochPolicy[],
): PolicyPromotionVerdict {
  validatePolicy(baseline)
  for (const candidate of candidates) validatePolicy(candidate)

  if (cases.length === 0) {
    return {
      outcome: 'retained',
      baseline,
      selected: baseline,
      comparisons: [],
      reason: 'No replay cases provided; retaining baseline policy.',
    }
  }

  const baselinePerCase = cases.map(c => replayPolicyOnCase(c, baseline))
  const baselineAgg = aggregateMetrics(baselinePerCase)
  const baselineCost = objectiveCost(baselineAgg)

  let bestPolicy = baseline
  let bestCost = baselineCost
  let bestPeak = baselineAgg.peakTokens
  let bestHit = baselineAgg.contextHitRate
  const comparisons: PolicyComparison[] = []

  for (const candidate of candidates) {
    const candidatePerCase = cases.map(c => replayPolicyOnCase(c, candidate))
    let regressions = 0
    for (let i = 0; i < cases.length; i += 1) {
      if (isCaseRegression(baselinePerCase[i] as ReplayMetrics, candidatePerCase[i] as ReplayMetrics)) {
        regressions += 1
      }
    }
    const candidateAgg = aggregateMetrics(candidatePerCase)
    const candidateCost = objectiveCost(candidateAgg)
    const improved = candidateCost < baselineCost
      || (candidateCost === baselineCost && candidateAgg.peakTokens < baselineAgg.peakTokens)
    const zeroRegression = regressions === 0

    comparisons.push({
      candidate,
      baselineMetrics: baselineAgg,
      candidateMetrics: candidateAgg,
      historicalRegressions: regressions,
      improved,
      zeroRegression,
    })

    if (
      zeroRegression
      && (
        candidateCost < bestCost
        || (candidateCost === bestCost && candidateAgg.peakTokens < bestPeak)
        || (candidateCost === bestCost && candidateAgg.peakTokens === bestPeak && candidateAgg.contextHitRate > bestHit)
      )
    ) {
      bestPolicy = candidate
      bestCost = candidateCost
      bestPeak = candidateAgg.peakTokens
      bestHit = candidateAgg.contextHitRate
    }
  }

  const promoted = bestPolicy !== baseline
  return {
    outcome: promoted ? 'promoted' : 'retained',
    baseline,
    selected: bestPolicy,
    comparisons,
    reason: promoted
      ? `Promoted "${bestPolicy.name}" with zero historical regressions across ${String(cases.length)} case(s).`
      : `Retained "${baseline.name}": no candidate strictly improved cost with zero regressions across ${String(cases.length)} case(s).`,
  }
}

/**
 * Compute model-window-aware adaptive `epochTriggerTokens` scaling.
 * Keeps 128K/256K windows tight near `baseTriggerTokens` while scaling smoothly for larger
 * 512K/1M context windows so long sessions avoid premature mid-history KV-cache rewrites.
 * @param baseTriggerTokens - configured base `epochTriggerTokens` (`>= 1`).
 * @param contextWindowTokens - optional model context window size in tokens.
 * @returns effective Epoch trigger threshold in tokens.
 */
export function computeAdaptiveEpochTrigger(
  baseTriggerTokens: number,
  contextWindowTokens?: number,
): number {
  if (!Number.isSafeInteger(baseTriggerTokens) || baseTriggerTokens < 1) {
    throw new CanvasError('replay-optimizer: baseTriggerTokens must be an integer >= 1', 'CANVAS_INVALID_ARGUMENT')
  }
  if (contextWindowTokens === undefined || !Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
    return baseTriggerTokens
  }
  // Keep <= 128K tight at 62% of window (capped at baseTriggerTokens), 256K near baseTriggerTokens,
  // and scale 512K/1M windows up to 40% of window (capped at 4x baseTriggerTokens) to protect KV cache.
  if (contextWindowTokens <= 131_072) {
    return Math.max(1, Math.min(baseTriggerTokens, Math.floor(contextWindowTokens * 0.62)))
  }
  if (contextWindowTokens <= 262_144) {
    return Math.max(baseTriggerTokens, Math.floor(contextWindowTokens * 0.42))
  }
  const scaled = Math.floor(contextWindowTokens * 0.4)
  return Math.min(baseTriggerTokens * 4, Math.max(baseTriggerTokens, scaled))
}
