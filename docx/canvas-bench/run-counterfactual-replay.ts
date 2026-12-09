/**
 * Counterfactual Replay CLI for Canvas Epoch Compaction Policies.
 *
 * Loads real `session.v4.jsonl.zstd` logs, `CanvasTrajectory` JSON/JSONL files, or exported
 * trajectory datasets (falling back to a built-in deterministic synthetic corpus when no inputs
 * are passed), evaluates candidate `(epochTriggerTokens, evictCooldownSteps, hotAttentionFloor,
 * cutAmortizationFactor)` policies via `@deepseek-ai/dsh-canvas-context/replay-optimizer`, and
 * prints a Pareto comparison table + strict zero-regression promotion verdict.
 *
 * Usage:
 *   pnpm exec tsx docx/canvas-bench/run-counterfactual-replay.ts
 *   pnpm exec tsx docx/canvas-bench/run-counterfactual-replay.ts --input runs/trajectories.jsonl --window 1000000
 *   pnpm exec tsx docx/canvas-bench/run-counterfactual-replay.ts --input ~/.dsh/sessions/.../session.v4.jsonl.zstd --json
 *
 * @module canvas-bench/run-counterfactual-replay
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import type { CanvasTrajectory } from '../../packages/experimental/canvas/src/types.ts'
import {
  computeAdaptiveEpochTrigger,
  DEFAULT_BASELINE_POLICY,
  DEFAULT_CANDIDATE_POLICIES,
  evaluateCandidatePolicies,
  replayCaseFromTrajectory,
  type CanvasEpochPolicy,
  type PolicyPromotionVerdict,
  type ReplayCase,
  type ReplayStepEvent,
} from '../../packages/experimental/canvas-context/src/replay-optimizer.ts'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

/** Built-in deterministic synthetic corpus covering short, medium, and long 120K+ coding sessions. */
export function buildSyntheticReplayCorpus(): readonly ReplayCase[] {
  const buildTrace = (
    id: string,
    stepCount: number,
    baseDelta: number,
    reclaimRatio: number,
    editedFiles: readonly string[],
    hotPaths: readonly string[],
  ): ReplayCase => {
    const steps: ReplayStepEvent[] = []
    for (let i = 0; i < stepCount; i += 1) {
      const deltaTokens = baseDelta + ((i % 5) * 450)
      const reclaimableTokens = Math.floor(deltaTokens * reclaimRatio)
      const hotTokens = Math.floor(deltaTokens * 0.28)
      const attentionByPath: Record<string, number> = {}
      const unfoldedPaths: string[] = []
      if (i < editedFiles.length) {
        const p = editedFiles[i]!
        unfoldedPaths.push(p)
        attentionByPath[p] = 0.82
      }
      if (i % 4 === 0 && hotPaths.length > 0) {
        const hp = hotPaths[i % hotPaths.length]!
        unfoldedPaths.push(hp)
        attentionByPath[hp] = 0.52
      }
      const editedPaths = i === stepCount - 1 ? editedFiles : undefined
      steps.push({
        stepIndex: i,
        deltaTokens,
        reclaimableTokens,
        hotTokens,
        ...(unfoldedPaths.length > 0 ? { unfoldedPaths, attentionByPath } : {}),
        ...(editedPaths !== undefined ? { editedPaths } : {}),
      })
    }
    return {
      id,
      budgetTokens: 8_000,
      steps,
      editedFiles,
    }
  }

  return [
    buildTrace(
      'synth-short-bugfix',
      14,
      3_200,
      0.45,
      ['packages/core/auth.ts'],
      ['packages/core/session.ts', 'packages/core/token.ts'],
    ),
    buildTrace(
      'synth-medium-refactor',
      32,
      4_100,
      0.55,
      ['packages/indexer/graph.ts', 'packages/indexer/render.ts'],
      ['packages/indexer/scanner.ts', 'packages/indexer/ppr.ts'],
    ),
    buildTrace(
      'synth-long-monorepo-120k',
      48,
      4_600,
      0.62,
      ['packages/context/index.ts', 'packages/context/scheduler.ts', 'packages/tools/canvas.ts'],
      ['packages/canvas/types.ts', 'packages/client/CanvasTab.tsx'],
    ),
    buildTrace(
      'synth-burst-exploration',
      26,
      5_400,
      0.58,
      ['packages/shell/runner.ts', 'packages/shell/policy.ts'],
      ['packages/shell/parser.ts', 'packages/shell/sandbox.ts'],
    ),
  ]
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/')
}

/**
 * Load one `session.v4.jsonl.zstd` file and project its events into a {@link ReplayCase}.
 * @param zstdPath - path to a compressed multi-frame Zstd session log.
 * @returns normalized {@link ReplayCase}.
 */
export function loadReplayCaseFromZstd(zstdPath: string): ReplayCase {
  const compressed = readFileSync(zstdPath)
  const events: Array<Record<string, unknown>> = []
  for (const frame of scanZstdFrames(compressed).frames) {
    const chunk = zstdDecompressSync(compressed.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of chunk.split(/\r?\n/u)) {
      if (line.trim().length > 0) events.push(JSON.parse(line) as Record<string, unknown>)
    }
  }

  const steps: ReplayStepEvent[] = []
  const editedFiles = new Set<string>()
  let prevUsed = 0
  let budgetTokens = 8_000
  let stepIndex = 0

  for (const ev of events) {
    const type = String(ev.type ?? '')
    const data = (ev.data ?? {}) as Record<string, unknown>

    if (type === 'tool/call') {
      const name = String(data.name ?? data.toolName ?? '')
      const args = (data.arguments ?? {}) as Record<string, unknown>
      if ((name === 'edit' || name === 'write' || name === 'apply_patch') && typeof args.path === 'string') {
        editedFiles.add(normalizePath(args.path))
      }
    } else if (type === 'plugin:canvas/snapshot' || type === 'canvas/snapshot') {
      const state = (data.state ?? {}) as Record<string, unknown>
      const used = Number(state.usedTokens ?? 0)
      const budget = Number(state.budgetTokens ?? budgetTokens)
      if (Number.isFinite(budget) && budget > 0) budgetTokens = budget
      const deltaTokens = Math.max(0, used - prevUsed)
      const target = typeof data.target === 'string' ? data.target : undefined
      const unfoldedPaths: string[] = []
      const attentionByPath: Record<string, number> = {}
      const rawAttn = (state.attention ?? {}) as Record<string, number>
      if (target !== undefined && (target.startsWith('mod:') || target.startsWith('sym:'))) {
        const clean = target.slice(4).split('#')[0]
        if (clean !== undefined && clean.length > 0) {
          unfoldedPaths.push(clean)
          attentionByPath[clean] = Number(rawAttn[target] ?? 0.75)
        }
      }
      steps.push({
        stepIndex,
        deltaTokens: deltaTokens > 0 ? deltaTokens : 128,
        reclaimableTokens: Math.max(0, Math.floor(used * 0.45)),
        hotTokens: Math.max(0, Math.floor(used * 0.35)),
        ...(unfoldedPaths.length > 0 ? { unfoldedPaths, attentionByPath } : {}),
      })
      prevUsed = used
      stepIndex += 1
    } else if (type === 'step/end') {
      const usage = (data.usage ?? {}) as Record<string, unknown>
      const stepDelta = Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)
      if (stepDelta > 0) {
        steps.push({
          stepIndex,
          deltaTokens: Math.min(stepDelta, 12_000),
          reclaimableTokens: Math.floor(Math.min(stepDelta, 12_000) * 0.5),
        })
        stepIndex += 1
      }
    }
  }

  return {
    id: basename(zstdPath, '.zstd'),
    budgetTokens,
    steps,
    editedFiles: [...editedFiles],
  }
}

function isCanvasTrajectoryRecord(obj: Record<string, unknown>): obj is Record<string, unknown> & CanvasTrajectory {
  return typeof obj.sessionId === 'string' && Array.isArray(obj.steps) && typeof obj.budgetTokens === 'number'
}

/**
 * Load one or more {@link ReplayCase} records from a `.zstd`, `.json`, or `.jsonl` file.
 * Supports `session.v4.jsonl.zstd`, raw `CanvasTrajectory` JSON/JSONL, and `export-sft-dataset.ts` JSONL.
 * @param filePath - path to an input log file.
 * @returns extracted replay cases.
 */
export function loadReplayCasesFromFile(filePath: string): readonly ReplayCase[] {
  if (filePath.endsWith('.zstd')) {
    return [loadReplayCaseFromZstd(filePath)]
  }
  const text = readFileSync(filePath, 'utf8').trim()
  if (text.length === 0) return []

  const rawRecords: Array<Record<string, unknown>> = []
  if (text.startsWith('[')) {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'object' && item !== null) rawRecords.push(item as Record<string, unknown>)
      }
    }
  } else {
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim().length > 0) {
        rawRecords.push(JSON.parse(line) as Record<string, unknown>)
      }
    }
  }

  const cases: ReplayCase[] = []
  for (let idx = 0; idx < rawRecords.length; idx += 1) {
    const rec = rawRecords[idx]!
    if (isCanvasTrajectoryRecord(rec)) {
      cases.push(replayCaseFromTrajectory(rec))
      continue
    }
    // Support `export-sft-dataset.ts` TrajectoryRecord format (`trajectorySteps[]`).
    if (Array.isArray(rec.trajectorySteps)) {
      const trajSteps = rec.trajectorySteps as Array<Record<string, unknown>>
      const steps: ReplayStepEvent[] = []
      let prevUsed = 0
      for (let i = 0; i < trajSteps.length; i += 1) {
        const st = trajSteps[i]!
        const used = Number(st.usedTokens ?? 0)
        const delta = Math.max(0, used - prevUsed)
        const target = typeof st.target === 'string' ? st.target : undefined
        const cleanPath = target !== undefined && (target.startsWith('mod:') || target.startsWith('sym:'))
          ? target.slice(4).split('#')[0]
          : undefined
        steps.push({
          stepIndex: i,
          deltaTokens: delta > 0 ? delta : 256,
          reclaimableTokens: Math.floor(used * 0.45),
          hotTokens: Math.floor(used * 0.35),
          ...(cleanPath !== undefined && cleanPath.length > 0 ? { unfoldedPaths: [cleanPath] } : {}),
        })
        prevUsed = used
      }
      const editedFiles = Array.isArray(rec.editedFiles) ? rec.editedFiles.map(String) : []
      const id = typeof rec.sessionId === 'string' && rec.sessionId.length > 0
        ? rec.sessionId
        : `${basename(filePath)}#${String(idx + 1)}`
      cases.push({
        id,
        budgetTokens: 8_000,
        steps,
        editedFiles,
      })
    }
  }
  return cases
}

function formatNum(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * Render a crisp Markdown/ASCII Pareto comparison table + zero-regression promotion decision.
 * @param verdict - verdict returned by {@link evaluateCandidatePolicies}.
 * @param caseCount - number of replay cases evaluated.
 * @param windowTokens - optional model context window used for adaptive trigger inspection.
 * @returns formatted multi-line report string.
 */
export function formatParetoReport(
  verdict: PolicyPromotionVerdict,
  caseCount: number,
  windowTokens?: number,
): string {
  const baselineMetrics = verdict.comparisons[0]?.baselineMetrics ?? {
    peakTokens: 0,
    uncachedRewriteTokens: 0,
    totalTokens: 0,
    contextHitRate: 1,
    epochSweeps: 0,
  }

  const rows: Array<readonly string[]> = [
    [
      verdict.baseline.name,
      formatNum(verdict.baseline.epochTriggerTokens),
      String(verdict.baseline.evictCooldownSteps),
      verdict.baseline.hotAttentionFloor.toFixed(2),
      verdict.baseline.cutAmortizationFactor.toFixed(2),
      formatNum(baselineMetrics.peakTokens),
      formatNum(baselineMetrics.uncachedRewriteTokens),
      formatNum(baselineMetrics.totalTokens),
      `${(baselineMetrics.contextHitRate * 100).toFixed(1)}%`,
      String(baselineMetrics.epochSweeps),
      '0',
      verdict.selected.name === verdict.baseline.name ? 'SELECTED (BASELINE)' : 'BASELINE',
    ],
  ]

  for (const cmp of verdict.comparisons) {
    let status = 'RETAINED'
    if (verdict.outcome === 'promoted' && verdict.selected.name === cmp.candidate.name) {
      status = 'PROMOTED'
    } else if (!cmp.zeroRegression) {
      status = 'REJECTED (REGR)'
    } else if (cmp.improved) {
      status = 'PARETO-IMPROVED'
    }
    rows.push([
      cmp.candidate.name,
      formatNum(cmp.candidate.epochTriggerTokens),
      String(cmp.candidate.evictCooldownSteps),
      cmp.candidate.hotAttentionFloor.toFixed(2),
      cmp.candidate.cutAmortizationFactor.toFixed(2),
      formatNum(cmp.candidateMetrics.peakTokens),
      formatNum(cmp.candidateMetrics.uncachedRewriteTokens),
      formatNum(cmp.candidateMetrics.totalTokens),
      `${(cmp.candidateMetrics.contextHitRate * 100).toFixed(1)}%`,
      String(cmp.candidateMetrics.epochSweeps),
      String(cmp.historicalRegressions),
      status,
    ])
  }

  const headers = [
    'Policy',
    'Trigger',
    'Cooldown',
    'HotFloor',
    'CutFactor',
    'PeakTok',
    'UncachedRewrite',
    'TotalTok',
    'HitRate',
    'Sweeps',
    'Regr',
    'Decision',
  ]
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i]!.length)))
  const renderRow = (cols: readonly string[]): string =>
    `| ${cols.map((c, i) => (i === 0 || i === cols.length - 1 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join(' | ')} |`
  const sep = `|-${widths.map(w => '-'.repeat(w)).join('-|-')}-|`

  const lines: string[] = [
    `Counterfactual Replay Policy Evaluation (${String(caseCount)} case(s))`,
    ...(windowTokens === undefined
      ? []
      : [
          `Adaptive trigger for ${formatNum(windowTokens)}-token window: ${formatNum(computeAdaptiveEpochTrigger(verdict.selected.epochTriggerTokens, windowTokens))} tokens`,
        ]),
    '',
    renderRow(headers),
    sep,
    ...rows.map(renderRow),
    '',
    `Outcome:  ${verdict.outcome.toUpperCase()}`,
    `Selected: ${verdict.selected.name}`,
    `Reason:   ${verdict.reason}`,
  ]
  return `${lines.join('\n')}\n`
}

interface CliOptions {
  readonly inputs: readonly string[]
  readonly json: boolean
  readonly outputPath?: string
  readonly windowTokens?: number
}

function parseArgs(argv: readonly string[]): CliOptions {
  const inputs: string[] = []
  let json = false
  let outputPath: string | undefined
  let windowTokens: number | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--json') {
      json = true
    } else if (arg === '--input' && argv[i + 1] !== undefined) {
      inputs.push(argv[i + 1]!)
      i += 1
    } else if (arg === '--output' && argv[i + 1] !== undefined) {
      outputPath = argv[i + 1]!
      i += 1
    } else if (arg === '--window' && argv[i + 1] !== undefined) {
      windowTokens = Number(argv[i + 1]!)
      if (!Number.isFinite(windowTokens) || windowTokens <= 0) {
        throw new Error('--window must be a positive number of tokens')
      }
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: tsx docx/canvas-bench/run-counterfactual-replay.ts [options]',
        '  --input <path>     Load .zstd session log, CanvasTrajectory JSON, or JSONL (repeatable)',
        '  --window <tokens>  Evaluate adaptive epochTriggerTokens for the given context window',
        '  --json             Emit machine-readable JSON verdict instead of Pareto table',
        '  --output <path>    Write output to file instead of stdout',
      ].join('\n'))
      process.exit(0)
    } else {
      inputs.push(arg)
    }
  }
  return {
    inputs,
    json,
    ...(outputPath === undefined ? {} : { outputPath }),
    ...(windowTokens === undefined ? {} : { windowTokens }),
  }
}

/**
 * CLI entrypoint.
 * @param argv - CLI arguments excluding node and script path.
 * @returns exit code (`0` on success).
 */
export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const opts = parseArgs(argv)
  const cases: readonly ReplayCase[] = opts.inputs.length > 0
    ? opts.inputs.flatMap(file => loadReplayCasesFromFile(file))
    : buildSyntheticReplayCorpus()

  const candidates: CanvasEpochPolicy[] = [...DEFAULT_CANDIDATE_POLICIES]
  if (opts.windowTokens !== undefined) {
    const adaptiveTrigger = computeAdaptiveEpochTrigger(DEFAULT_BASELINE_POLICY.epochTriggerTokens, opts.windowTokens)
    if (adaptiveTrigger !== DEFAULT_BASELINE_POLICY.epochTriggerTokens) {
      candidates.push({
        name: `adaptive-${String(Math.round(opts.windowTokens / 1000))}k`,
        epochTriggerTokens: adaptiveTrigger,
        evictCooldownSteps: 12,
        hotAttentionFloor: 0.65,
        cutAmortizationFactor: 0.08,
      })
    }
  }

  const verdict = evaluateCandidatePolicies(cases, DEFAULT_BASELINE_POLICY, candidates)
  const output = opts.json
    ? `${JSON.stringify({
        source: opts.inputs.length > 0 ? opts.inputs : ['builtin:synthetic-corpus'],
        caseCount: cases.length,
        ...(opts.windowTokens === undefined
          ? {}
          : {
              windowTokens: opts.windowTokens,
              adaptiveTriggerTokens: computeAdaptiveEpochTrigger(verdict.selected.epochTriggerTokens, opts.windowTokens),
            }),
        verdict,
      }, null, 2)}\n`
    : formatParetoReport(verdict, cases.length, opts.windowTokens)

  if (opts.outputPath !== undefined) {
    writeFileSync(opts.outputPath, output, 'utf8')
  } else {
    process.stdout.write(output)
  }
  return 0
}

const isEntrypoint = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isEntrypoint) {
  process.exitCode = main()
}
