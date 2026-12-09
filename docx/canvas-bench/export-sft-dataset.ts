/**
 * Exports full message-level + tool-call + multi-resolution canvas frustum SFT/RL trajectories
 * from completed headless `dsh` runs and their multi-frame Zstd `session.v4.jsonl.zstd` logs.
 *
 * Usage:
 *   node ./node_modules/tsx/dist/cli.mjs docx/canvas-bench/export-sft-dataset.ts \
 *     --out docx/canvas-bench/runs/canvas-trajectories.jsonl \
 *     docx/canvas-bench/runs/ablation-*.ndjson
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

interface ExportedMessageEvent {
  readonly seq: number
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: unknown
  readonly shadowedByCompaction: boolean
}

interface ExportedToolCallEvent {
  readonly seq: number
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly isError: boolean
}

interface ExportedFrustumStep {
  readonly seq: number
  readonly action: string
  readonly target?: string
  readonly usedTokens: number
  readonly entryCount: number
  readonly focus: readonly string[]
  readonly topAttention: Readonly<Record<string, number>>
}

interface TrajectoryRecord {
  readonly runFile: string
  readonly sessionId: string
  readonly cwd: string
  readonly solved: boolean
  readonly editedFiles: readonly string[]
  readonly editedFilesHitInView: readonly string[]
  readonly contextHitRate: number
  readonly totalSteps: number
  readonly systemMessageCount: number
  readonly peakContextTokens: number
  readonly uncachedInputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly rewardPer1kTotalTokens: number
  readonly rewardPer1kPeakTokens: number
  readonly canvasMetrics: {
    readonly focusCount: number
    readonly unfoldCount: number
    readonly foldCount: number
    readonly epochCount: number
    readonly pinCount: number
    readonly noteCount: number
    readonly compactionPruneCount: number
    readonly shadowedTokensTotal: number
    readonly peakUsedTokens: number
    readonly finalUsedTokens: number
  }
  readonly messages: readonly ExportedMessageEvent[]
  readonly toolCalls: readonly ExportedToolCallEvent[]
  readonly trajectorySteps: readonly ExportedFrustumStep[]
}

function encodeWorkspaceSlug(cwd: string): string {
  return `--${cwd.replace(/[:\\/]+/gu, '-').replace(/^-+|-+$/gu, '')}--`
}

function loadSessionEvents(cwd: string, sessionId: string): Array<Record<string, unknown>> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const zstdPath = join(dshHome, 'sessions', encodeWorkspaceSlug(cwd), sessionId, 'session.v4.jsonl.zstd')
  if (!existsSync(zstdPath)) return []
  const compressed = readFileSync(zstdPath)
  const events: Array<Record<string, unknown>> = []
  for (const frame of scanZstdFrames(compressed).frames) {
    const chunk = zstdDecompressSync(compressed.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of chunk.split(/\r?\n/u)) {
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
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\+\+\+ b\/(.+)$/u.exec(line)
    if (m?.[1] !== undefined) files.push(m[1].replaceAll('\\', '/'))
  }
  return files
}

function extractRecord(ndjsonPath: string): TrajectoryRecord {
  const rows = readFileSync(ndjsonPath, 'utf8')
    .split(/\r?\n/u)
    .filter(l => l.trim().length > 0)
    .map(l => JSON.parse(l) as Record<string, unknown>)

  let sessionId = ''
  let cwd = ''
  let completed = false
  let peakContextTokens = 0
  let uncachedInputTokens = 0
  let cachedInputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let totalSteps = 0

  for (const row of rows) {
    if (row.type === 'session') {
      sessionId = String(row.sessionId ?? '')
      cwd = String(row.cwd ?? '')
    } else if (row.type === 'status' && row.phase === 'step_end') {
      totalSteps += 1
      const usage = (row.usage ?? {}) as Record<string, unknown>
      const input = Number(usage.inputTokens ?? 0)
      const cacheRead = Number(usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cachedInputTokens ?? 0)
      const cacheWrite = Number(usage.cacheWriteTokens ?? 0)
      const out = Number(usage.outputTokens ?? 0)
      const total = Number(usage.totalTokens ?? input + cacheRead + cacheWrite + out)
      uncachedInputTokens += input + cacheWrite
      cachedInputTokens += cacheRead
      outputTokens += out
      totalTokens += total
      if (total > peakContextTokens) peakContextTokens = total
    } else if (row.type === 'final') {
      const reason = (row.reason ?? {}) as Record<string, unknown>
      completed = String(reason.kind ?? '') === 'completed'
    }
  }

  const diffPath = ndjsonPath.replace(/\.ndjson$/iu, '.diff')
  const editedFiles = parseEditedFilesFromDiff(diffPath)
  const solved = completed && editedFiles.length >= 1

  const events = sessionId.length > 0 && cwd.length > 0 ? loadSessionEvents(cwd, sessionId) : []
  const shadowedSeqs = new Set<number>()
  for (const ev of events) {
    if (ev.type === 'compaction/prune' || ev.type === 'compaction/summary') {
      const data = (ev.data ?? {}) as Record<string, unknown>
      if (Array.isArray(data.shadowedSeqs)) {
        for (const s of data.shadowedSeqs) shadowedSeqs.add(Number(s))
      }
    }
    const surfaceOp = ev.surfaceOp as Record<string, unknown> | string | undefined
    if (typeof surfaceOp === 'object' && surfaceOp !== null && surfaceOp.op === 'replace') {
      if (Array.isArray(ev.sourceEventSeqs)) {
        for (const s of ev.sourceEventSeqs) shadowedSeqs.add(Number(s))
      }
      if (typeof surfaceOp.startSeq === 'number' && typeof surfaceOp.endSeq === 'number') {
        for (let s = Number(surfaceOp.startSeq); s <= Number(surfaceOp.endSeq); s += 1) {
          shadowedSeqs.add(s)
        }
      }
    }
  }

  const sourcePathsSeen = new Set<string>()
  const messages: ExportedMessageEvent[] = []
  const pendingCalls = new Map<string, { seq: number; name: string; arguments: unknown }>()
  const toolCalls: ExportedToolCallEvent[] = []
  const trajectorySteps: ExportedFrustumStep[] = []

  let systemMessageCount = 0
  let focusCount = 0
  let unfoldCount = 0
  let foldCount = 0
  let epochCount = 0
  let pinCount = 0
  let noteCount = 0
  let compactionPruneCount = 0
  let shadowedTokensTotal = 0
  let peakUsedTokens = 0
  let finalUsedTokens = 0

  for (const ev of events) {
    const seq = Number(ev.seq ?? 0)
    const type = String(ev.type ?? '')
    const data = (ev.data ?? {}) as Record<string, unknown>

    if (type === 'system/message') {
      systemMessageCount += 1
      const msg = (data.message ?? data) as Record<string, unknown>
      messages.push({ seq, role: 'system', content: msg.content, shadowedByCompaction: shadowedSeqs.has(seq) })
    } else if (type === 'user/message') {
      const msg = (data.message ?? data) as Record<string, unknown>
      messages.push({ seq, role: 'user', content: msg.content, shadowedByCompaction: shadowedSeqs.has(seq) })
    } else if (type === 'assistant/message') {
      const msg = (data.message ?? data) as Record<string, unknown>
      messages.push({ seq, role: 'assistant', content: msg.content, shadowedByCompaction: shadowedSeqs.has(seq) })
    } else if (type === 'tool/call') {
      const callId = String(data.callId ?? '')
      const name = String(data.name ?? data.toolName ?? 'unknown')
      pendingCalls.set(callId, { seq, name, arguments: data.arguments })
    } else if (type === 'tool/result') {
      const msg = (data.message ?? {}) as Record<string, unknown>
      const callId = String(msg.toolCallId ?? '')
      const isError = Boolean(msg.isError)
      messages.push({ seq, role: 'tool', content: msg.content, shadowedByCompaction: shadowedSeqs.has(seq) })
      const pending = pendingCalls.get(callId)
      if (pending !== undefined) {
        pendingCalls.delete(callId)
        toolCalls.push({
          seq: pending.seq,
          callId,
          name: pending.name,
          arguments: pending.arguments,
          isError,
        })
      }
    } else if (type === 'plugin:canvas/snapshot' || type === 'canvas/snapshot') {
      const action = String(data.action ?? 'unknown')
      const target = typeof data.target === 'string' ? data.target : undefined
      if (action === 'focus') focusCount += 1
      else if (action === 'unfold') unfoldCount += 1
      else if (action === 'fold') foldCount += 1
      else if (action === 'evict' || action === 'epoch') epochCount += 1
      else if (action === 'pin' || action === 'unpin') pinCount += 1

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
      const rawAttention = (state.attention ?? {}) as Record<string, number>
      const topAttention = Object.fromEntries(
        Object.entries(rawAttention)
          .sort((a, b) => Number(b[1]) - Number(a[1]))
          .slice(0, 8)
          .map(([k, v]) => [k, Number(v)]),
      )

      trajectorySteps.push({
        seq,
        action,
        ...(target === undefined ? {} : { target }),
        usedTokens: used,
        entryCount: Object.keys(entries).length,
        focus: Array.isArray(state.focus) ? state.focus.map(String) : [],
        topAttention,
      })
    } else if (type === 'plugin:canvas/note' || type === 'canvas/note') {
      noteCount += 1
    } else if (type === 'compaction/prune') {
      compactionPruneCount += 1
      shadowedTokensTotal += Number(data.shadowedTokenCount ?? 0)
    }
  }

  const editedFilesHitInView = editedFiles.filter(f => sourcePathsSeen.has(f))
  const contextHitRate = editedFiles.length === 0
    ? 1
    : Number((editedFilesHitInView.length / editedFiles.length).toFixed(4))
  const solvedNum = solved ? 1 : 0
  const rewardPer1kTotalTokens = totalTokens > 0 ? Number((solvedNum / (totalTokens / 1000)).toFixed(6)) : 0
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
    systemMessageCount,
    peakContextTokens,
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    rewardPer1kTotalTokens,
    rewardPer1kPeakTokens,
    canvasMetrics: {
      focusCount,
      unfoldCount,
      foldCount,
      epochCount,
      pinCount,
      noteCount,
      compactionPruneCount,
      shadowedTokensTotal,
      peakUsedTokens,
      finalUsedTokens,
    },
    messages,
    toolCalls,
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
writeFileSync(outPath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8')
console.log(`Exported ${String(records.length)} full trajectory record(s) to ${outPath}`)
for (const r of records) {
  console.log(
    `  ${r.runFile}: solved=${String(r.solved)} steps=${String(r.totalSteps)} sysMsgs=${String(r.systemMessageCount)} `
    + `peak=${String(r.peakContextTokens)} uncachedIn=${String(r.uncachedInputTokens)} total=${String(r.totalTokens)} `
    + `msgs=${String(r.messages.length)} tools=${String(r.toolCalls.length)} hitRate=${String(r.contextHitRate)}`,
  )
}
