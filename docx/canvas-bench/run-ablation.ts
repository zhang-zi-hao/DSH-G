/**
 * Automated M4 A-E ablation benchmark orchestrator for `dsh-canvas`.
 *
 * Variants (aligned with docx/Plan.md M4):
 *   A  Native baseline (no canvas, compaction-basic disabled)
 *   B  Native + auto-compact (default dsh headless)
 *   C  Native + auto-compact + todo-first task suffix
 *   D  Full Canvas (canvas-bundle + bundled canvas-navigation skill)
 *   E  Canvas tight-budget (2000 tok) eviction vs KV-cache trade-off
 *
 * Usage:
 *   node ./node_modules/tsx/dist/cli.mjs docx/canvas-bench/run-ablation.ts --variants D --tag-prefix m4-v2
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface VariantSpec {
  readonly id: string
  readonly description: string
  readonly extraPatches: readonly string[]
  readonly canvasPatch: boolean
  readonly taskSuffix?: string
}

const REPO = 'D:\\pythonproject\\2'
const BENCH_DIR = join(REPO, 'docx', 'canvas-bench')
const RUNS_DIR = join(BENCH_DIR, 'runs')

const VARIANTS: Record<string, VariantSpec> = {
  A: {
    id: 'A',
    description: 'Native baseline (no canvas, compaction disabled)',
    extraPatches: [
      join(BENCH_DIR, 'magpie-dsflash.patch.yml'),
      join(BENCH_DIR, 'ablation-a-no-compact.patch.yml'),
    ],
    canvasPatch: false,
  },
  B: {
    id: 'B',
    description: 'Native + auto-compact (standard headless)',
    extraPatches: [join(BENCH_DIR, 'magpie-dsflash.patch.yml')],
    canvasPatch: false,
  },
  C: {
    id: 'C',
    description: 'Native + auto-compact + todo-guided',
    extraPatches: [join(BENCH_DIR, 'magpie-dsflash.patch.yml')],
    canvasPatch: false,
    taskSuffix: '\nUse todo_write to track your multi-file plan and mark each step done as you progress.\n',
  },
  D: {
    id: 'D',
    description: 'Full Canvas (12K budget + canvas-navigation skill + windowed-read L4)',
    extraPatches: [join(BENCH_DIR, 'magpie-dsflash.patch.yml')],
    canvasPatch: true,
  },
  E: {
    id: 'E',
    description: 'Canvas tight-budget (2K hysteresis eviction stress)',
    extraPatches: [
      join(BENCH_DIR, 'magpie-dsflash.patch.yml'),
      join(REPO, 'packages', 'experimental', 'canvas-bundle', 'cordis.patch.yml'),
      join(BENCH_DIR, 'ablation-e-irreversible.patch.yml'),
    ],
    canvasPatch: false,
  },
}

const args = process.argv.slice(2)
let variantList = ['A', 'B', 'C', 'D', 'E']
let tagPrefix = 'ablation'
let benchDir = 'D:\\tmp\\bench-indexer'
let taskPath = join(BENCH_DIR, 'task-m4-ab.txt')

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--variants' && args[i + 1]) {
    variantList = args[i + 1]!.split(',').map(v => v.trim().toUpperCase()).filter(Boolean)
    i += 1
  } else if (args[i] === '--tag-prefix' && args[i + 1]) {
    tagPrefix = args[i + 1]!
    i += 1
  } else if (args[i] === '--bench' && args[i + 1]) {
    benchDir = args[i + 1]!
    i += 1
  } else if (args[i] === '--task' && args[i + 1]) {
    taskPath = args[i + 1]!
    i += 1
  }
}

const baseTask = readFileSync(taskPath, 'utf8')
const producedNdjson: string[] = []

for (const id of variantList) {
  const spec = VARIANTS[id]
  if (!spec) {
    console.error(`Unknown variant: ${id}. Valid: ${Object.keys(VARIANTS).join(', ')}`)
    process.exit(1)
  }

  console.log(`\n=== Running Variant ${spec.id}: ${spec.description} (bench=${benchDir}) ===`)
  execFileSync('git', ['-C', benchDir, 'reset', '--hard', 'HEAD'], { stdio: 'inherit' })
  execFileSync('git', ['-C', benchDir, 'clean', '-fd'], { stdio: 'inherit' })

  const outFile = join(RUNS_DIR, `${tagPrefix}-${spec.id.toLowerCase()}.ndjson`)
  const errFile = join(RUNS_DIR, `${tagPrefix}-${spec.id.toLowerCase()}.err`)
  const diffFile = join(RUNS_DIR, `${tagPrefix}-${spec.id.toLowerCase()}.diff`)
  const taskText = baseTask + (spec.taskSuffix ?? '')

  const start = Date.now()
  const patchesExpr = spec.extraPatches.map(p => `'${p.replaceAll("'", "''")}'`).join(',')
  const taskFileTmp = join(RUNS_DIR, `${tagPrefix}-${spec.id.toLowerCase()}.task.txt`)
  writeFileSync(taskFileTmp, taskText, 'utf8')
  const psCmd =
    `$t = Get-Content -Raw '${taskFileTmp.replaceAll("'", "''")}'; `
    + `& '${join(BENCH_DIR, 'run-dsh.ps1').replaceAll("'", "''")}' `
    + `-BenchDir '${benchDir.replaceAll("'", "''")}' `
    + `-OutFile '${outFile.replaceAll("'", "''")}' `
    + `-ErrFile '${errFile.replaceAll("'", "''")}' `
    + `-ExtraPatches @(${patchesExpr}) `
    + `${spec.canvasPatch ? '-CanvasPatch ' : ''}`
    + `-TaskText $t`
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
    stdio: 'inherit',
  })
  const elapsedSec = ((Date.now() - start) / 1000).toFixed(1)
  const diffText = execFileSync('git', ['-C', benchDir, 'diff'], { encoding: 'utf8' })
  writeFileSync(diffFile, diffText, 'utf8')
  console.log(`Variant ${spec.id} finished in ${elapsedSec}s (diff=${diffText.length} bytes)`)
  producedNdjson.push(outFile)
}

execFileSync('git', ['-C', benchDir, 'reset', '--hard', 'HEAD'], { stdio: 'ignore' })
execFileSync('git', ['-C', benchDir, 'clean', '-fd'], { stdio: 'ignore' })

console.log('\n=== Exporting SFT/RL Trajectory Dataset ===')
execFileSync(
  process.execPath,
  [
    join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(BENCH_DIR, 'export-sft-dataset.ts'),
    '--out', join(RUNS_DIR, `${tagPrefix}-trajectories.jsonl`),
    ...producedNdjson,
  ],
  { stdio: 'inherit', cwd: REPO },
)
