/**
 * Analyzes headless dsh A/B benchmark runs (`.ndjson` + persisted `session.v4.jsonl.zstd`).
 *
 * Usage:
 *   corepack pnpm exec tsx docx/canvas-bench/analyze-ab.ts <ndjson1> [<ndjson2> ...]
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

interface StepUsage {
  step: number
  turn: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cacheRead?: number
  cacheWrite?: number
}

interface RunSummary {
  file: string
  sessionId: string
  cwd: string
  completed: boolean
  reason: string
  steps: StepUsage[]
  totalSteps: number
  peakInputTokens: number
  cumulativeInputTokens: number
  cumulativeOutputTokens: number
  cumulativeTotalTokens: number
  totalCacheRead: number
  toolCalls: Record<string, number>
  systemMessageCount: number
  step1HasCanvasMap: boolean
  systemMessagesByteIdentical: boolean
  compactionPruneCount: number
  shadowedTokensTotal: number
  surfaceReplaceCount: number
  canvasSnapshotCount: number
  canvasActions: Record<string, number>
  canvasNoteCount: number
  editGuardRejects: number
  readRewrites: number
  peakCanvasUsedTokens: number
  finalCanvasUsedTokens: number
  finalTextPreview: string
}

function encodeWorkspaceSlug(cwd: string): string {
  // Matches dsh session persistence slug: e.g. D:\tmp\bench-indexer -> --D-tmp-bench-indexer--
  return '--' + cwd.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '') + '--'
}

function readSessionEvents(cwd: string, sessionId: string): Array<Record<string, unknown>> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const slug = encodeWorkspaceSlug(cwd)
  const zstdPath = join(dshHome, 'sessions', slug, sessionId, 'session.v4.jsonl.zstd')
  const compressed = readFileSync(zstdPath)
  const { frames } = scanZstdFrames(compressed)
  const events: Array<Record<string, unknown>> = []
  for (const frame of frames) {
    const chunk = zstdDecompressSync(compressed.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim().length > 0) {
        events.push(JSON.parse(line) as Record<string, unknown>)
      }
    }
  }
  return events
}

function analyzeRun(ndjsonPath: string): RunSummary {
  const lines = readFileSync(ndjsonPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)

  let sessionId = ''
  let cwd = ''
  let completed = false
  let reason = ''
  let finalText = ''
  const steps: StepUsage[] = []

  for (const row of lines) {
    if (row.type === 'session') {
      sessionId = String(row.sessionId ?? '')
      cwd = String(row.cwd ?? '')
    } else if (row.type === 'status' && row.phase === 'step_end') {
      const usage = (row.usage ?? {}) as Record<string, unknown>
      steps.push({
        turn: Number(row.turn ?? 1),
        step: Number(row.step ?? steps.length + 1),
        inputTokens: Number(usage.inputTokens ?? 0),
        outputTokens: Number(usage.outputTokens ?? 0),
        totalTokens: Number(usage.totalTokens ?? 0),
        cacheRead: usage.cacheReadInputTokens !== undefined ? Number(usage.cacheReadInputTokens) : undefined,
        cacheWrite: usage.cacheCreationInputTokens !== undefined ? Number(usage.cacheCreationInputTokens) : undefined,
      })
    } else if (row.type === 'final') {
      const r = (row.reason ?? {}) as Record<string, unknown>
      reason = String(r.kind ?? '')
      completed = reason === 'completed'
      finalText = String(row.text ?? '')
    }
  }

  const events = sessionId && cwd ? readSessionEvents(cwd, sessionId) : []

  const toolCalls: Record<string, number> = {}
  const canvasActions: Record<string, number> = {}
  const systemTexts: string[] = []
  let compactionPruneCount = 0
  let shadowedTokensTotal = 0
  let surfaceReplaceCount = 0
  let canvasSnapshotCount = 0
  let canvasNoteCount = 0
  let editGuardRejects = 0
  let readRewrites = 0
  let peakCanvasUsedTokens = 0
  let finalCanvasUsedTokens = 0
  let totalCacheRead = 0

  for (const ev of events) {
    const type = String(ev.type ?? '')
    const data = (ev.data ?? {}) as Record<string, unknown>
    const surfaceOp = ev.surfaceOp as Record<string, unknown> | string | undefined

    if (typeof surfaceOp === 'object' && surfaceOp !== null && surfaceOp.op === 'replace') {
      surfaceReplaceCount += 1
    }

    if (type === 'system/message') {
      const msg = (data.message ?? {}) as Record<string, unknown>
      const content = msg.content
      const txt = typeof content === 'string' ? content : JSON.stringify(content)
      systemTexts.push(txt)
    } else if (type === 'assistant/message') {
      const usage = (data.usage ?? (data.message as Record<string, unknown> | undefined)?.usage ?? {}) as Record<string, unknown>
      const cr = Number(usage.cacheRead ?? usage.cacheReadInputTokens ?? usage.cachedInputTokens ?? 0)
      if (Number.isFinite(cr) && cr > 0) totalCacheRead += cr
    } else if (type === 'tool/call') {
      const name = String(data.toolName ?? data.name ?? (data.call as Record<string, unknown> | undefined)?.name ?? 'unknown')
      toolCalls[name] = (toolCalls[name] ?? 0) + 1
    } else if (type === 'tool/result') {
      const msg = (data.message ?? {}) as Record<string, unknown>
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
      if (content.includes('Canvas L4 edit guard') || content.includes('CANVAS_EDIT_REQUIRES_SOURCE')) {
        editGuardRejects += 1
      }
      if (content.includes('[canvas-context] Rewrote oversized')) {
        readRewrites += 1
      }
    } else if (type === 'compaction/prune') {
      compactionPruneCount += 1
      shadowedTokensTotal += Number(data.shadowedTokenCount ?? 0)
    } else if (type === 'canvas/snapshot') {
      canvasSnapshotCount += 1
      const action = String(data.action ?? 'unknown')
      canvasActions[action] = (canvasActions[action] ?? 0) + 1
      const state = (data.state ?? {}) as Record<string, unknown>
      const used = Number(state.usedTokens ?? 0)
      if (used > peakCanvasUsedTokens) peakCanvasUsedTokens = used
      finalCanvasUsedTokens = used
    } else if (type === 'canvas/note') {
      canvasNoteCount += 1
    }
  }

  const step1HasCanvasMap = systemTexts.length > 0 && systemTexts[0].includes('<canvas-map')
  const systemMessagesByteIdentical =
    systemTexts.length <= 1 || systemTexts.every((t) => t === systemTexts[0])

  const peakInputTokens = steps.reduce((m, s) => Math.max(m, s.inputTokens), 0)
  const cumulativeInputTokens = steps.reduce((sum, s) => sum + s.inputTokens, 0)
  const cumulativeOutputTokens = steps.reduce((sum, s) => sum + s.outputTokens, 0)
  const cumulativeTotalTokens = steps.reduce((sum, s) => sum + s.totalTokens, 0)

  return {
    file: basename(ndjsonPath),
    sessionId,
    cwd,
    completed,
    reason,
    steps,
    totalSteps: steps.length,
    peakInputTokens,
    cumulativeInputTokens,
    cumulativeOutputTokens,
    cumulativeTotalTokens,
    totalCacheRead,
    toolCalls,
    systemMessageCount: systemTexts.length,
    step1HasCanvasMap,
    systemMessagesByteIdentical,
    compactionPruneCount,
    shadowedTokensTotal,
    surfaceReplaceCount,
    canvasSnapshotCount,
    canvasActions,
    canvasNoteCount,
    editGuardRejects,
    readRewrites,
    peakCanvasUsedTokens,
    finalCanvasUsedTokens,
    finalTextPreview: finalText.slice(0, 400),
  }
}

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error('Usage: tsx analyze-ab.ts <run1.ndjson> [<run2.ndjson> ...]')
  process.exit(1)
}

const results = files.map(analyzeRun)
console.log(JSON.stringify(results, null, 2))
