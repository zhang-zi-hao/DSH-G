/**
 * Reproducible hot-kernel micro-benchmark harness for DeepSeek Harness + Multi-Resolution Code Canvas v2.
 *
 * Benchmarks all 7 core hot paths with warmup, median (p50), p95, mean, and throughput (ops/s):
 *   1. projectChecks    (`discoverWorkspaceProjectChecks` + ancestor lookup over 40-package polyglot repo)
 *   2. codingChecks     (`extractRequestedChecks` + `TurnCodingCheckTracker` 50-op invalidation trace)
 *   3. replayOptimizer  (`evaluateCandidatePolicies` over 16 x 48-step replay cases x 4 policies)
 *   4. ppr              (`computeGraphAttention` over 1,000-node / 4,500-edge precompiled CSR graph)
 *   5. enforceBudget    (`planBudgetEvictions` over 400-entry working set with PPR attention)
 *   6. trajectory       (`advanceTrajectoryAccumulator` incremental scan over 500 session events)
 *   7. layout           (`layoutCanvasGraph` Sugiyama DAG layout over 120-node / 360-edge cyclic graph)
 *
 * Usage:
 *   pnpm exec tsx docx/canvas-bench/bench-hotkernels.mjs
 *   pnpm exec tsx docx/canvas-bench/bench-hotkernels.mjs --iterations 80 --json
 *
 * @module canvas-bench/bench-hotkernels
 */

import { performance } from 'node:perf_hooks'
import { brandString } from '../../packages/util/brand/src/index.ts'
import { CANVAS_NOTE_RECORD, CANVAS_SNAPSHOT_RECORD } from '../../packages/experimental/canvas/src/types.ts'
import { discoverWorkspaceProjectChecks } from '../../packages/experimental/canvas-indexer/src/project-checks.ts'
import { buildPprCsrGraph, computeGraphAttention } from '../../packages/experimental/canvas-indexer/src/ppr.ts'
import { extractRequestedChecks, TurnCodingCheckTracker } from '../../packages/experimental/canvas-context/src/coding-checks.ts'
import {
  DEFAULT_BASELINE_POLICY,
  DEFAULT_CANDIDATE_POLICIES,
  evaluateCandidatePolicies,
} from '../../packages/experimental/canvas-context/src/replay-optimizer.ts'
import { planBudgetEvictions } from '../../packages/experimental/canvas-context/src/scheduler.ts'
import {
  advanceTrajectoryAccumulator,
  createTrajectoryAccumulator,
} from '../../packages/experimental/canvas-context/src/trajectory.ts'
import { layoutCanvasGraph } from '../../packages/experimental/client-ui-canvas/src/client/layout.ts'

function parseArgs(argv) {
  let iterations = 60
  let warmup = 10
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--iterations' && argv[i + 1] !== undefined) {
      iterations = Math.max(5, Number(argv[i + 1]))
      i += 1
    } else if (arg === '--warmup' && argv[i + 1] !== undefined) {
      warmup = Math.max(1, Number(argv[i + 1]))
      i += 1
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: tsx docx/canvas-bench/bench-hotkernels.mjs [options]',
        '  --iterations <n>   Measured samples per kernel (default: 60)',
        '  --warmup <n>       Warmup calls before measuring (default: 10)',
        '  --json             Emit JSON instead of Markdown table',
      ].join('\n'))
      process.exit(0)
    }
  }
  return { iterations, warmup, json }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function benchKernel(name, workloadDesc, fn, { warmup, iterations }) {
  let sink = 0
  for (let i = 0; i < warmup; i += 1) {
    sink += Number(Boolean(fn()))
  }
  const samplesMs = new Array(iterations)
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now()
    const out = fn()
    const dt = performance.now() - t0
    samplesMs[i] = dt
    sink += Number(Boolean(out))
  }
  samplesMs.sort((a, b) => a - b)
  const medianMs = percentile(samplesMs, 50)
  const p95Ms = percentile(samplesMs, 95)
  const meanMs = samplesMs.reduce((acc, v) => acc + v, 0) / samplesMs.length
  const opsPerSec = medianMs > 0 ? Math.round(1000 / medianMs) : 0
  return {
    name,
    workload: workloadDesc,
    iterations,
    medianMs: Number(medianMs.toFixed(4)),
    p95Ms: Number(p95Ms.toFixed(4)),
    meanMs: Number(meanMs.toFixed(4)),
    opsPerSec,
    _sink: sink,
  }
}

// 1. projectChecks fixture: 40-package polyglot monorepo.
function makeProjectChecksFixture() {
  const manifests = new Map()
  const presentFiles = new Set(['pnpm-lock.yaml'])
  manifests.set('package.json', JSON.stringify({
    name: 'monorepo-root',
    packageManager: 'pnpm@10.0.0',
    scripts: { test: 'vitest run', lint: 'oxlint', typecheck: 'tsc --noEmit', build: 'tsdown' },
  }))
  const lookupDirs = []
  for (let i = 0; i < 40; i += 1) {
    const dir = `packages/pkg-${String(i).padStart(2, '0')}`
    lookupDirs.push(`${dir}/src/sub`)
    if (i % 4 === 0) {
      manifests.set(`${dir}/package.json`, JSON.stringify({
        name: `pkg-${String(i)}`,
        scripts: { test: 'vitest run', build: 'tsc -b', lint: 'oxlint' },
      }))
    } else if (i % 4 === 1) {
      manifests.set(`${dir}/pyproject.toml`, '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n')
    } else if (i % 4 === 2) {
      presentFiles.add(`${dir}/Cargo.toml`)
    } else {
      presentFiles.add(`${dir}/go.mod`)
    }
  }
  return { manifests, presentFiles, lookupDirs }
}

// 2. codingChecks fixture: 20 prompts + 50-op turn tracker.
function makeCodingChecksFixture() {
  const prompts = [
    'Please fix the parser bug and run `pnpm run test` and `pnpm run typecheck`.',
    'Do not run `rm -rf /` or `pnpm test && echo hi`; only run `cargo test` after editing.',
    'Explain why `pytest -q` fails, do not execute it. Instead run `go test ./...`.',
    'Update the schema, verify with `npm run lint` and `vitest run packages/core`.',
    'After refactoring, run `pnpm run build:check` to confirm zero regressions.',
  ]
  const allPrompts = Array.from({ length: 20 }, (_, i) => prompts[i % prompts.length])
  return { allPrompts }
}

// 3. replayOptimizer fixture: 16 x 48-step replay cases.
function makeReplayCasesFixture() {
  return Array.from({ length: 16 }, (_, c) => {
    const editedFiles = [`packages/mod-${String(c)}/a.ts`, `packages/mod-${String(c)}/b.ts`]
    const steps = Array.from({ length: 48 }, (_, s) => ({
      stepIndex: s,
      deltaTokens: 3_600 + ((s + c) % 7) * 420,
      reclaimableTokens: 1_900 + ((s * 3) % 5) * 200,
      hotTokens: 1_100,
      ...(s < 2 ? { unfoldedPaths: [editedFiles[s]], attentionByPath: { [editedFiles[s]]: 0.85 } } : {}),
      ...(s === 47 ? { editedPaths: editedFiles } : {}),
    }))
    return { id: `bench-case-${String(c)}`, budgetTokens: 8_000, steps, editedFiles }
  })
}

// 4. PPR fixture: 1,000-node / 4,500-edge precompiled CSR graph.
function makePprFixture() {
  const sysId = brandString('sys:')
  const nodes = []
  const nodeMap = new Map()
  const baseTokens = { l0: 5, l1: 10, l2: 20, l3: 40, l4: 80 }
  for (let i = 0; i < 1000; i += 1) {
    const blkIdx = i % 25
    const id = i < 25
      ? brandString(`blk:b${String(i)}`)
      : i < 225
        ? brandString(`mod:b${String(blkIdx)}/m${String(i)}.ts`)
        : brandString(`sym:b${String(blkIdx)}/m${String(25 + (i % 200))}.ts#fn${String(i)}`)
    const parent = i < 25
      ? sysId
      : i < 225
        ? brandString(`blk:b${String(blkIdx)}`)
        : brandString(`mod:b${String(blkIdx)}/m${String(25 + (i % 200))}.ts`)
    const kind = i < 25 ? 'block' : i < 225 ? 'module' : 'function'
    const level = i < 25 ? 1 : i < 225 ? 2 : 3
    const node = {
      id, kind, level, name: `n${String(i)}`, parent, members: [],
      repr: {}, tokens: baseTokens, contentHash: 'h', subtreeHash: 'h', stale: false, notes: [],
    }
    nodes.push(node)
    nodeMap.set(id, node)
  }
  const edgeTypes = ['calls', 'imports', 'dataflow', 'tests', 'inherits']
  const edges = []
  for (let i = 0; i < 4500; i += 1) {
    const from = nodes[(i * 7) % 1000].id
    const to = nodes[(i * 13 + 17) % 1000].id
    if (from === to) continue
    edges.push({ from, to, type: edgeTypes[i % edgeTypes.length], weight: 1 + (i % 4) })
  }
  const csr = buildPprCsrGraph(nodes, edges, [])
  const view = {
    getNode: id => nodeMap.get(id),
    allNodes: () => nodes,
    allEdges: () => edges,
    search: () => ({ indexVersion: 1, total: 0, hits: [] }),
    getPprCsr: () => csr,
  }
  const seeds = [
    { node: nodes[300].id, weight: 1.0 },
    { node: nodes[450].id, weight: 0.7 },
    { node: nodes[600].id, weight: 0.5 },
  ]
  return { view, seeds }
}

// 5. enforceBudget (`planBudgetEvictions`) fixture: 400-entry working set.
function makeEnforceBudgetFixture() {
  const entries = {}
  const attention = {}
  const distances = new Map()
  let usedTokens = 0
  for (let i = 0; i < 400; i += 1) {
    const id = brandString(`mod:pkg${String(i % 20)}/file${String(i)}.ts`)
    const tokens = 120 + (i % 7) * 65
    usedTokens += tokens
    entries[id] = {
      node: id,
      level: i % 3 === 0 ? 'source' : 'module',
      tokens,
      pinned: i % 25 === 0,
      lastAccessStep: i % 40,
      reason: 'bench',
      span: { path: `pkg${String(i % 20)}/file${String(i)}.ts`, startLine: 1, endLine: 40 },
    }
    attention[id] = Number(((i % 100) / 100).toFixed(2))
    distances.set(id, i % 5)
  }
  const view = {
    indexVersion: 1,
    budgetTokens: 8_000,
    usedTokens,
    entries,
    focus: [brandString('mod:pkg0/file0.ts')],
    notes: [],
    attention,
  }
  const protectedTerms = ['auth', 'pkg0', 'scheduler', 'token']
  return { view, distances, protectedTerms }
}

// 6. trajectory (`advanceTrajectoryAccumulator`) fixture: 500 session events.
function makeTrajectoryFixture() {
  const events = []
  for (let i = 0; i < 500; i += 1) {
    if (i % 10 === 9) {
      events.push({
        seq: i,
        time: 1_700_000_000_000 + i,
        ignorable: true,
        type: CANVAS_NOTE_RECORD,
        data: { note: { seq: i, text: 'finding', author: 'agent' } },
      })
    } else {
      const action = i % 5 === 0 ? 'focus' : i % 5 === 4 ? 'fold' : 'unfold'
      const nodeId = brandString(`mod:pkg${String(i % 12)}/f${String(i % 40)}.ts`)
      events.push({
        seq: i,
        time: 1_700_000_000_000 + i,
        ignorable: true,
        type: CANVAS_SNAPSHOT_RECORD,
        data: {
          action,
          target: nodeId,
          state: {
            indexVersion: 1,
            budgetTokens: 8_000,
            usedTokens: 400 + (i % 25) * 150,
            entries: {
              [nodeId]: {
                node: nodeId,
                level: 'source',
                tokens: 180,
                pinned: false,
                lastAccessStep: i,
                reason: 'r',
                span: { path: `pkg${String(i % 12)}/f${String(i % 40)}.ts`, startLine: 1, endLine: 20 },
              },
            },
            focus: [nodeId],
            notes: [],
          },
        },
      })
    }
  }
  const fakeSession = {
    id: brandString('bench-trajectory-session'),
    seq: events.length,
    eventAt: seq => events[seq],
  }
  return { fakeSession }
}

// 7. layout (`layoutCanvasGraph`) fixture: 120-node / 360-edge cyclic graph.
function makeLayoutFixture() {
  const nodes = Array.from({ length: 120 }, (_, i) => ({
    id: brandString(`mod:layer${String(i % 8)}/n${String(i)}.ts`),
    name: `node_${String(i)}`,
    kind: 'module',
    level: 2,
    summary: `Summary for module ${String(i)}`,
    memberCount: i % 5,
    attention: Number(((i * 17) % 100) / 100),
    stale: i % 11 === 0,
    pinned: i % 15 === 0,
    focused: i < 3,
  }))
  const edgeTypes = ['calls', 'imports', 'dataflow', 'tests']
  const edges = []
  for (let i = 0; i < 360; i += 1) {
    const from = nodes[(i * 5) % 120].id
    const to = nodes[(i * 7 + 3) % 120].id
    if (from === to) continue
    edges.push({ from, to, type: edgeTypes[i % edgeTypes.length], weight: 1 + (i % 5) })
  }
  return { nodes, edges }
}

function formatTable(results) {
  const headers = ['Kernel', 'Workload', 'Median (ms)', 'p95 (ms)', 'Mean (ms)', 'Ops/sec']
  const rows = results.map(r => [
    r.name,
    r.workload,
    r.medianMs.toFixed(4),
    r.p95Ms.toFixed(4),
    r.meanMs.toFixed(4),
    r.opsPerSec.toLocaleString('en-US'),
  ])
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)))
  const line = cols => `| ${cols.map((c, i) => (i <= 1 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join(' | ')} |`
  const sep = `|-${widths.map(w => '-'.repeat(w)).join('-|-')}-|`
  return [line(headers), sep, ...rows.map(line)].join('\n')
}

const opts = parseArgs(process.argv.slice(2))
const pcFix = makeProjectChecksFixture()
const ccFix = makeCodingChecksFixture()
const roFix = makeReplayCasesFixture()
const pprFix = makePprFixture()
const ebFix = makeEnforceBudgetFixture()
const trFix = makeTrajectoryFixture()
const lyFix = makeLayoutFixture()

const results = [
  benchKernel(
    'projectChecks',
    '40-pkg polyglot + 40 lookups',
    () => {
      const idx = discoverWorkspaceProjectChecks(pcFix.manifests, pcFix.presentFiles)
      let found = 0
      for (const d of pcFix.lookupDirs) {
        if (idx.resolveForDirectory(d) !== undefined) found += 1
      }
      return found
    },
    opts,
  ),
  benchKernel(
    'codingChecks',
    '20 prompts + 50-op invalidation',
    () => {
      let total = 0
      for (const p of ccFix.allPrompts) total += extractRequestedChecks(p).length
      const tracker = new TurnCodingCheckTracker()
      tracker.beginTurn('Please run `pnpm run test` and `pnpm run typecheck`.')
      const passContent = [{ type: 'text', text: 'PASS\n[exit 0]' }]
      const okContent = [{ type: 'text', text: 'ok' }]
      for (let i = 0; i < 25; i += 1) {
        tracker.observeToolResult('shell', { command: 'pnpm run test' }, false, passContent, `c-${String(i * 2)}`)
        tracker.observeToolResult('edit', { path: 'src/a.ts' }, false, okContent, `c-${String(i * 2 + 1)}`)
      }
      return total + tracker.snapshot().length
    },
    opts,
  ),
  benchKernel(
    'replayOptimizer',
    '16 x 48-step cases x 4 policies',
    () => evaluateCandidatePolicies(roFix, DEFAULT_BASELINE_POLICY, DEFAULT_CANDIDATE_POLICIES).comparisons.length,
    opts,
  ),
  benchKernel(
    'ppr',
    '1,000-node / 4,500-edge CSR',
    () => Object.keys(computeGraphAttention(pprFix.view, '/repo', pprFix.seeds, { iterations: 20 })).length,
    opts,
  ),
  benchKernel(
    'enforceBudget',
    '400-entry Epoch eviction plan',
    () => planBudgetEvictions(ebFix.view, ebFix.distances, ebFix.protectedTerms, { forceEpoch: true }).length,
    opts,
  ),
  benchKernel(
    'trajectory',
    '500-event incremental scan',
    () => {
      const acc = createTrajectoryAccumulator(8_000)
      advanceTrajectoryAccumulator(acc, trFix.fakeSession)
      if (acc.steps.length === 0) throw new Error('trajectory benchmark processed 0 steps')
      return acc.steps.length
    },
    opts,
  ),
  benchKernel(
    'layout',
    '120-node / 360-edge Sugiyama DAG',
    () => layoutCanvasGraph(lyFix.nodes, lyFix.edges).nodes.length,
    opts,
  ),
]

if (opts.json) {
  console.log(JSON.stringify({
    node: process.version,
    iterations: opts.iterations,
    warmup: opts.warmup,
    results: results.map(({ _sink: _omit, ...rest }) => rest),
  }, null, 2))
} else {
  console.log(`Hot-Kernel Benchmark Suite (Node ${process.version}, warmup=${String(opts.warmup)}, iterations=${String(opts.iterations)})\n`)
  console.log(formatTable(results))
}
