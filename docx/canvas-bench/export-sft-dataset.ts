/**
 * Exports standardized SFT/RL CanvasTrajectory JSONL records from completed headless dsh runs.
 *
 * Usage:
 *   node ./node_modules/tsx/dist/cli.mjs docx/canvas-bench/export-sft-dataset.ts \
 *     --out docx/canvas-bench/runs/canvas-trajectories.jsonl \
 *     docx/canvas-bench/runs/ab-*.ndjson
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

interface TrajectoryRecord {
  readonly runFile: string
  readonly sessionId: string
  readonly cwd: string
  readonly solved: boolean
  readonly editedFiles: readonly string[]
  readonly editedFilesHitInView: readonly string[]
  readonly contextHitRate: number
  readonly totalSteps: number
  readonly peakContextTokens: number
  readonly cumulativeUncachedInputTokens: number
  readonly cumulativeTotalTokens: number
  readonly rewardPer1kTotalTokens: number
  readonly rewardPer1kPeakTokens: number
  readonly canvasMetrics: {
    readonly unfoldCount: number
    readonly foldCount: number
    readonly evictCount: number
    readonly pinCount: number
    readonly noteCount: number
    readonly compactionPruneCount: number
    readonly shadowedTokensTotal: number
    readonly editGuardRejects: number
    readonly readRewrites: number
    readonly peakUsedTokens: number
    readonly finalUsedTokens: number
  }
  readonly trajectorySteps: ReadonlyArray<{
    readonly seq: number
    readonly action: string
    readonly usedTokens: number
    readonly entryCount: number
    readonly focus: readonly string[]
  }>
}

function encodeWorkspaceSlug(cwd: string): string {
  return '--' + cwd.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '') + '--'
}

function loadSessionEvents(cwd: string, sessionId: string): Array<Record<string, unknown>> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const zstdPath = join(dshHome, 'sessions', encodeWorkspaceSlug(cwd), sessionId, 'session.v4.jsonl.zstd')
  if (!existsSync(zstdPath)) return []
  const compressed = readFileSync(zstdPath)
  const events: Array<Record<string, unknown>> = []
  for (const frame of scanZstdFrames(compressed).frames) {
    const chunk = zstdDecompressSync(compressed.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim().length > 0) events.push(JSON.parse(line) as Record<string, unknown>)
    }
  }
  return events
}

function parseEditedFilesFromDiff(diffPath: string): string[] {
  if (!existsSync(diffPath)) return []
  const raw = readFileSync(diffPath)
  const text = raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe
    ? raw.subarray(2).toString('utf16le')
    : raw.toString('utf8')
  const files: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line)
    if (m?.[1] !== undefined) files.push(m[1].replaceAll('\\', '/'))
  }
  return files
}

function extractRecord(ndjsonPath: string): TrajectoryRecord {
  const rows = readFileSync(ndjsonPath, 'utf8')
    .split(/\r?\n/)
    .filter(l => l.trim().length > 0)
    .map(l => JSON.parse(l) as Record<string, unknown>)

  let sessionId = ''
  let cwd = ''
  let completed = false
  let peakContextTokens = 0
  let cumulativeUncachedInputTokens = 0
  let cumulativeTotalTokens = 0
  let totalSteps = 0

  for (const row of rows) {
    if (row.type === 'session') {
      sessionId = String(row.sessionId ?? '')
      cwd = String(row.cwd ?? '')
    } else if (row.type === 'status' && row.phase === 'step_end') {
      totalSteps += 1
      const usage = (row.usage ?? {}) as Record<string, unknown>
      const input = Number(usage.inputTokens ?? 0)
      const total = Number(usage.totalTokens ?? 0)
      cumulativeUncachedInputTokens += input
      cumulativeTotalTokens += total
      if (total > peakContextTokens) peakContextTokens = total
    } else if (row.type === 'final') {
      const reason = (row.reason ?? {}) as Record<string, unknown>
      completed = String(reason.kind ?? '') === 'completed'
    }
  }

  const diffPath = ndjsonPath.replace(/\.ndjson$/i, '.diff')
  const editedFiles = parseEditedFilesFromDiff(diffPath)
  const solved = completed && editedFiles.length >= 3

  const events = sessionId && cwd ? loadSessionEvents(cwd, sessionId) : []
  const sourcePathsSeen = new Set<string>()
  const trajectorySteps: Array<{
    seq: number
    action: string
    usedTokens: number
    entryCount: number
    focus: string[]
  }> = []

  let unfoldCount = 0
  let foldCount = 0
  let evictCount = 0
  let pinCount = 0
  let noteCount = 0
  let compactionPruneCount = 0
  let shadowedTokensTotal = 0
  let editGuardRejects = 0
  let readRewrites = 0
  let peakUsedTokens = 0
  let finalUsedTokens = 0

  for (const ev of events) {
    const type = String(ev.type ?? '')
    const data = (ev.data ?? {}) as Record<string, unknown>
    if (type === 'canvas/snapshot') {
      const action = String(data.action ?? 'unknown')
      if (action === 'unfold') unfoldCount += 1
      else if (action === 'fold') foldCount += 1
      else if (action === 'evict') evictCount += 1
      else if (action === 'pin') pinCount += 1

      const state = (data.state ?? {}) as Record<string, unknown>
      const used = Number(state.usedTokens ?? 0)
      if (used > peakUsedTokens) peakUsedTokens = used
      finalUsedTokens = used
      const entries = (state.entries ?? {}) as Record<string, Record<string, unknown>>
      for (const entry of Object.values(entries)) {
        const span = entry.span as Record<string, unknown> | undefined
        if (entry.level === 'source' && typeof span?.path === 'string') {
          sourcePathsSeen.add(span.path.replaceAll('\\', '/'))
        }
      }
      trajectorySteps.push({
        seq: Number(ev.seq ?? 0),
        action,
        usedTokens: used,
        entryCount: Object.keys(entries).length,
        focus: Array.isArray(state.focus) ? state.focus.map(String) : [],
      })
    } else if (type === 'canvas/note') {
      noteCount += 1
    } else if (type === 'compaction/prune') {
      compactionPruneCount += 1
      shadowedTokensTotal += Number(data.shadowedTokenCount ?? 0)
    } else if (type === 'tool/result') {
      const msg = (data.message ?? {}) as Record<string, unknown>
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      if (content.includes('Canvas L4 edit guard') || content.includes('CANVAS_EDIT_REQUIRES_SOURCE')) {
        editGuardRejects += 1
      }
      if (content.includes('[canvas-context] Rewrote oversized')) {
        readRewrites += 1
      }
    }
  }

  const editedFilesHitInView = editedFiles.filter(f => sourcePathsSeen.has(f))
  const contextHitRate = editedFiles.length === 0 ? 1 : Number((editedFilesHitInView.length / editedFiles.length).toFixed(4))
  const solvedNum = solved ? 1 : 0
  const rewardPer1kTotalTokens = cumulativeTotalTokens > 0 ? Number((solvedNum / (cumulativeTotalTokens / 1000)).toFixed(6)) : 0
  const rewardPer1kPeakTokens = peakContextTokens > 0 ? Number((solvedNum / (peakContextTokens / 1000)).toFixed(6)) : 0

  return {
    runFile: basename(ndjsonPath),
    sessionId,
    cwd,
    solved,
    editedFiles,
    editedFilesHitInView,
    contextHitRate,
    totalSteps,
    peakContextTokens,
    cumulativeUncachedInputTokens,
    cumulativeTotalTokens,
    rewardPer1kTotalTokens,
    rewardPer1kPeakTokens,
    canvasMetrics: {
      unfoldCount,
      foldCount,
      evictCount,
      pinCount,
      noteCount,
      compactionPruneCount,
      shadowedTokensTotal,
      editGuardRejects,
      readRewrites,
      peakUsedTokens,
      finalUsedTokens,
    },
    trajectorySteps,
  }
}

const args = process.argv.slice(2)
let outPath = 'docx/canvas-bench/runs/canvas-trajectories.jsonl'
const inputFiles: string[] = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out' && args[i + 1] !== undefined) {
    outPath = args[i + 1]!
    i += 1
  } else {
    inputFiles.push(args[i]!)
  }
}

if (inputFiles.length === 0) {
  console.error('Usage: export-sft-dataset.ts [--out <path.jsonl>] <run1.ndjson> [<run2.ndjson> ...]')
  process.exit(1)
}

const records = inputFiles.map(extractRecord)
writeFileSync(outPath, records.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
console.log(`Exported ${records.length} trajectory record(s) to ${outPath}`)
for (const r of records) {
  console.log(
    `  ${r.runFile}: solved=${r.solved} steps=${r.totalSteps} peak=${r.peakContextTokens} total=${r.cumulativeTotalTokens} `
    + `hitRate=${r.contextHitRate} guardRejects=${r.canvasMetrics.editGuardRejects} prunes=${r.canvasMetrics.compactionPruneCount} `
    + `reward/1kPeak=${r.rewardPer1kPeakTokens}`,
  )
}
