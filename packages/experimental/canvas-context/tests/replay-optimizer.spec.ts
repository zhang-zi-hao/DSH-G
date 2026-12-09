import { brandString } from '@deepseek-ai/dsh-brand'
import { CanvasError, type CanvasNodeId, type CanvasTrajectory } from '@deepseek-ai/dsh-canvas'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BASELINE_POLICY,
  DEFAULT_CANDIDATE_POLICIES,
  computeAdaptiveEpochTrigger,
  evaluateCandidatePolicies,
  replayCaseFromTrajectory,
  replayPolicyOnCase,
  type CanvasEpochPolicy,
  type ReplayCase,
} from '../src/replay-optimizer.ts'

const nid = (raw: string): CanvasNodeId => brandString<CanvasNodeId>(raw)

describe('replay-optimizer', () => {
  it('validates policy parameters and handles empty trajectories/cases cleanly', () => {
    const emptyCase: ReplayCase = { id: 'empty', budgetTokens: 32_000, steps: [], editedFiles: [] }
    expect(replayPolicyOnCase(emptyCase, DEFAULT_BASELINE_POLICY)).toEqual({
      peakTokens: 0,
      uncachedRewriteTokens: 0,
      totalTokens: 0,
      contextHitRate: 1,
      epochSweeps: 0,
    })

    expect(() => replayPolicyOnCase(emptyCase, { ...DEFAULT_BASELINE_POLICY, epochTriggerTokens: 0 })).toThrow(CanvasError)
    expect(() => replayPolicyOnCase(emptyCase, { ...DEFAULT_BASELINE_POLICY, evictCooldownSteps: -1 })).toThrow(CanvasError)
    expect(() => replayPolicyOnCase(emptyCase, { ...DEFAULT_BASELINE_POLICY, hotAttentionFloor: 1.5 })).toThrow(CanvasError)
    expect(() => replayPolicyOnCase(emptyCase, { ...DEFAULT_BASELINE_POLICY, cutAmortizationFactor: 0 })).toThrow(CanvasError)

    const emptyVerdict = evaluateCandidatePolicies([], DEFAULT_BASELINE_POLICY, DEFAULT_CANDIDATE_POLICIES)
    expect(emptyVerdict.outcome).toBe('retained')
    expect(emptyVerdict.selected).toEqual(DEFAULT_BASELINE_POLICY)
  })

  it('converts CanvasTrajectory into a ReplayCase across mod/sym/seg/blk targets', () => {
    const traj: CanvasTrajectory = {
      sessionId: 'traj-1',
      indexVersion: 2,
      totalSteps: 4,
      unfoldCount: 3,
      foldCount: 0,
      evictCount: 0,
      pinCount: 0,
      noteCount: 1,
      peakUsedTokens: 45_000,
      finalUsedTokens: 45_000,
      budgetTokens: 32_000,
      editedFiles: ['src/a.ts', 'src/b.ts'],
      editedFilesHitInView: ['src/a.ts', 'src/b.ts'],
      contextHitRate: 1,
      steps: [
        { seq: 1 as SessionSeq, action: 'unfold', target: nid('mod:src/a.ts'), usedTokens: 15_000, budgetTokens: 32_000, openEntries: 1 },
        { seq: 2 as SessionSeq, action: 'focus', target: nid('sym:src/b.ts#run'), usedTokens: 30_000, budgetTokens: 32_000, openEntries: 2 },
        { seq: 3 as SessionSeq, action: 'unfold', target: nid('seg:src/c.ts'), usedTokens: 45_000, budgetTokens: 32_000, openEntries: 3 },
        { seq: 4 as SessionSeq, action: 'note', target: nid('blk:core'), usedTokens: 45_000, budgetTokens: 32_000, openEntries: 3, noteText: 'keep' },
        { seq: 5 as SessionSeq, action: 'fold', usedTokens: 45_000, budgetTokens: 32_000, openEntries: 2 },
      ],
    }

    const replayCase = replayCaseFromTrajectory(traj)
    expect(replayCase.id).toBe('traj-1')
    expect(replayCase.steps).toHaveLength(5)
    expect(replayCase.steps[0]?.unfoldedPaths).toEqual(['src/a.ts'])
    expect(replayCase.steps[1]?.unfoldedPaths).toEqual(['src/b.ts'])
    expect(replayCase.steps[2]?.unfoldedPaths).toEqual(['src/c.ts'])
    expect(replayCase.steps[3]?.deltaTokens).toBe(64)
    expect(replayCase.steps[4]?.deltaTokens).toBe(0)
  })

  it('evaluates candidates with strict zero-regression promotion and blocks regressing policies', () => {
    const heavyCase: ReplayCase = {
      id: 'heavy-1',
      budgetTokens: 20_000,
      editedFiles: ['src/core.ts'],
      steps: Array.from({ length: 18 }, (_, i) => ({
        stepIndex: i,
        deltaTokens: i === 0 ? 48_000 : 2_000,
        reclaimableTokens: i === 0 ? 14_000 : 1_800,
        hotTokens: 10_000,
        ...(i === 0 ? { unfoldedPaths: ['src/core.ts', 'src/cold.ts'], attentionByPath: { 'src/core.ts': 0.85, 'src/cold.ts': 0.2 } } : {}),
        ...(i === 15 ? { editedPaths: ['src/core.ts'] } : {}),
      })),
    }

    const aggressiveBaseline: CanvasEpochPolicy = {
      name: 'aggressive-baseline',
      epochTriggerTokens: 24_000,
      evictCooldownSteps: 1,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.05,
    }
    const betterCandidate: CanvasEpochPolicy = {
      name: 'amortized-kv',
      epochTriggerTokens: 24_000,
      evictCooldownSteps: 4,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.15,
    }
    const hitRegressingCandidate: CanvasEpochPolicy = {
      name: 'drops-hot-file',
      epochTriggerTokens: 24_000,
      evictCooldownSteps: 2,
      hotAttentionFloor: 0.95,
      cutAmortizationFactor: 0.05,
    }

    const verdict = evaluateCandidatePolicies(
      [heavyCase],
      aggressiveBaseline,
      [hitRegressingCandidate, betterCandidate],
    )
    expect(verdict.outcome).toBe('promoted')
    expect(verdict.selected.name).toBe('amortized-kv')
    expect(verdict.comparisons[0]?.zeroRegression).toBe(false)
    expect(verdict.comparisons[1]?.zeroRegression).toBe(true)
    expect(verdict.comparisons[1]?.candidateMetrics.uncachedRewriteTokens).toBeLessThan(
      verdict.comparisons[1]?.baselineMetrics.uncachedRewriteTokens ?? 0,
    )

    // Retaining baseline when only a regressing candidate is offered
    const retained = evaluateCandidatePolicies([heavyCase], aggressiveBaseline, [hitRegressingCandidate])
    expect(retained.outcome).toBe('retained')
    expect(retained.selected.name).toBe('aggressive-baseline')

    // Cover default step fields, deferred low-yield sweep, empty editedFiles, peak/rewrite regressions, and multi-case peak aggregation
    const smallCase: ReplayCase = {
      id: 'small-1',
      budgetTokens: 20_000,
      editedFiles: [],
      steps: [
        { stepIndex: 0, deltaTokens: 10_000, unfoldedPaths: ['src/x.ts'] },
        { stepIndex: 1, deltaTokens: 15_000 },
        { stepIndex: 2, deltaTokens: 1_000, reclaimableTokens: 500 },
      ],
    }
    const peakRegressPolicy: CanvasEpochPolicy = {
      name: 'peak-regress',
      epochTriggerTokens: 200_000,
      evictCooldownSteps: 10,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.1,
    }
    const rewriteRegressPolicy: CanvasEpochPolicy = {
      name: 'rewrite-regress',
      epochTriggerTokens: 20_000,
      evictCooldownSteps: 0,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.01,
    }
    const multiVerdict = evaluateCandidatePolicies(
      [heavyCase, smallCase],
      betterCandidate,
      [peakRegressPolicy, rewriteRegressPolicy, betterCandidate],
    )
    expect(multiVerdict.comparisons[0]?.zeroRegression).toBe(false)
    expect(multiVerdict.comparisons[1]?.improved).toBe(false)
    expect(multiVerdict.comparisons[2]?.zeroRegression).toBe(true)

    // Late-sweeping policy regresses on BOTH uncachedRewriteTokens and totalTokens vs early-sweeping baseline
    const lateCase: ReplayCase = {
      id: 'late-1',
      budgetTokens: 10_000,
      editedFiles: [],
      steps: [
        { stepIndex: 0, deltaTokens: 12_000, reclaimableTokens: 8_000, hotTokens: 2_000 },
        { stepIndex: 1, deltaTokens: 10_000, reclaimableTokens: 0, hotTokens: 2_000 },
        { stepIndex: 2, deltaTokens: 10_000, reclaimableTokens: 0, hotTokens: 2_000 },
      ],
    }
    const earlyBaseline: CanvasEpochPolicy = {
      name: 'early',
      epochTriggerTokens: 12_000,
      evictCooldownSteps: 0,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.05,
    }
    const lateCandidate: CanvasEpochPolicy = {
      name: 'late',
      epochTriggerTokens: 22_000,
      evictCooldownSteps: 0,
      hotAttentionFloor: 0.65,
      cutAmortizationFactor: 0.05,
    }
    const lateVerdict = evaluateCandidatePolicies([lateCase], earlyBaseline, [lateCandidate])
    expect(lateVerdict.comparisons[0]?.zeroRegression).toBe(false)
  })

  it('scales adaptive epochTriggerTokens smoothly across 128K, 256K, and 1M context windows', () => {
    expect(() => computeAdaptiveEpochTrigger(0, 128_000)).toThrow(CanvasError)
    expect(computeAdaptiveEpochTrigger(80_000)).toBe(80_000)
    expect(computeAdaptiveEpochTrigger(80_000, -10)).toBe(80_000)
    expect(computeAdaptiveEpochTrigger(80_000, 128_000)).toBe(79_360)
    expect(computeAdaptiveEpochTrigger(80_000, 262_144)).toBe(110_100)
    expect(computeAdaptiveEpochTrigger(80_000, 1_000_000)).toBe(320_000)
  })
})
