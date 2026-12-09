/**
 * Analyzes headless dsh A–E benchmark runs (`.ndjson` + persisted `session.v4.jsonl.zstd`),
 * supporting both v2 `plugin:canvas/*` records and `<canvas-map>` runtime context injection.
 *
 * Usage:
 *   pnpm exec tsx docx/canvas-bench/analyze-ab.ts <ndjson1> [<ndjson2> ...]
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { scanZstdFrames } from '../../packages/session/session-persistence-jsonl/src/zstd.ts'

interface StepUsage {
  readonly step: number
  readonly turn: number
  readonly uncachedInputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
}

interface RunSummary {
  readonly file: string
  readonly sessionId: string
  readonly cwd: string
  readonly completed: boolean
  readonly reason: string
  readonly steps: readonly StepUsage[]
  readonly totalSteps: number
  readonly peakContextTokens: number
  readonly cumulativeUncachedInputTokens: number
  readonly cumulativeCachedInputTokens: number
  readonly cumulativeOutputTokens: number
  readonly cumulativeTotalTokens: number
  readonly toolCalls: Readonly<Record<string, number>>
  readonly systemMessageCount: number
  readonly step1HasCanvasMap: boolean
  readonly systemMessagesByteIdentical: boolean
  readonly compactionPruneCount: number
  readonly shadowedTokensTotal: number
  readonly surfaceReplaceCount: number
  readonly canvasSnapshotCount: number
  readonly canvasActions: Readonly<Record<string, number>>
  readonly canvasNoteCount: number
  readonly peakCanvasUsedTokens: number
  readonly finalCanvasUsedTokens: number
  readonly finalTextPreview: string
}

function encodeWorkspaceSlug(cwd: string): string {
  return `--${cwd.replace(/[:\\/]+/gu, '-').replace(/^-+|-+$/gu, '')}--`
}

function readSessionEvents(cwd: string, sessionId: string): Array<Record<string, unknown>> {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const zstdPath = join(dshHome, 'sessions', encodeWorkspaceSlug(cwd), sessionId, 'session.v4.jsonl.zstd')
  if (!existsSync(zstdPath)) return []
  const compressed = readFileSync(zstdPath)
  const { frames } = scanZstdFrames(compressed)
  const events: Array<Record<string, unknown>> = []
  for (const frame of frames) {
    const chunk = zstdDecompressSync(compressed.subarray(frame.start, frame.end)).toString('utf8')
    for (const line of chunk.split(/\r?\n/u)) {
      if (line.trim().length > 0) {
        events.push(JSON.parse(line) as Record<string, unknown>)
      }
    }
  }
  return events
}

function analyzeRun(ndjsonPath: string): RunSummary {
  const lines = readFileSync(ndjsonPath, 'utf8')
    .split(/\r?\n/u)
    .filter(l => l.trim().length > 0)
    .map(l => JSON.parse(l) as Record<string, unknown>)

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
      const uncached = Number(usage.inputTokens ?? 0) + Number(usage.cacheWriteTokens ?? 0)
      const cached = Number(usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cachedInputTokens ?? 0)
      const out = Number(usage.outputTokens ?? 0)
      const total = Number(usage.totalTokens ?? uncached + cached + out)
      steps.push({
        turn: Number(row.turn ?? 1),
        step: Number(row.step ?? steps.length + 1),
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        outputTokens: out,
        totalTokens: total,
      })
    } else if (row.type === 'final') {
      const r = (row.reason ?? {}) as Record<string, unknown>
      reason = String(r.kind ?? '')
      completed = reason === 'completed'
      finalText = String(row.text ?? '')
    }
  }

  const events = sessionId.length > 0 && cwd.length > 0 ? readSessionEvents(cwd, sessionId) : []

  const toolCalls: Record<string, number> = {}
  const canvasActions: Record<string, number> = {}
  const systemTexts: string[] = []
  let firstStepSawCanvasMap = false
  let seenFirstStepEnd = false
  let compactionPruneCount = 0
  let shadowedTokensTotal = 0
  let surfaceReplaceCount = 0
  let canvasSnapshotCount = 0
  let canvasNoteCount = 0
  let peakCanvasUsedTokens = 0
  let finalCanvasUsedTokens = 0

  for (const ev of events) {
    const type = String(ev.type ?? '')
    const data = (ev.data ?? {}) as Record<string, unknown>
    const surfaceOp = ev.surfaceOp as Record<string, unknown> | string | undefined

    if (typeof surfaceOp === 'object' && surfaceOp !== null && surfaceOp.op === 'replace') {
      surfaceReplaceCount += 1
    }

    if (type === 'step/end') {
      seenFirstStepEnd = true
    } else if (type === 'system/message') {
      const msg = (data.message ?? data) as Record<string, unknown>
      const txt = JSON.stringify(msg.content ?? '')
      systemTexts.push(txt)
      if (!seenFirstStepEnd && txt.includes('<canvas-map')) firstStepSawCanvasMap = true
    } else if (type === 'user/message') {
      const msg = (data.message ?? data) as Record<string, unknown>
      const txt = JSON.stringify(msg.content ?? '')
      if (!seenFirstStepEnd && txt.includes('<canvas-map')) firstStepSawCanvasMap = true
    } else if (type === 'tool/call') {
      const name = String(data.toolName ?? data.name ?? 'unknown')
      toolCalls[name] = (toolCalls[name] ?? 0) + 1
    } else if (type === 'compaction/prune') {
      compactionPruneCount += 1
      shadowedTokensTotal += Number(data.shadowedTokenCount ?? 0)
    } else if (type === 'plugin:canvas/snapshot' || type === 'canvas/snapshot') {
      canvasSnapshotCount += 1
      const action = String(data.action ?? 'unknown')
      canvasActions[action] = (canvasActions[action] ?? 0) + 1
      const state = (data.state ?? {}) as Record<string, unknown>
      const used = Number(state.usedTokens ?? 0)
      if (used > peakCanvasUsedTokens) peakCanvasUsedTokens = used
      finalCanvasUsedTokens = used
    } else if (type === 'plugin:canvas/note' || type === 'canvas/note') {
      canvasNoteCount += 1
    }
  }

  const systemMessagesByteIdentical =
    systemTexts.length <= 1 || systemTexts.every(t => t === systemTexts[0])

  const peakContextTokens = steps.reduce((m, s) => Math.max(m, s.totalTokens), 0)
  const cumulativeUncachedInputTokens = steps.reduce((sum, s) => sum + s.uncachedInputTokens, 0)
  const cumulativeCachedInputTokens = steps.reduce((sum, s) => sum + s.cachedInputTokens, 0)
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
    peakContextTokens,
    cumulativeUncachedInputTokens,
    cumulativeCachedInputTokens,
    cumulativeOutputTokens,
    cumulativeTotalTokens,
    toolCalls,
    systemMessageCount: systemTexts.length,
    step1HasCanvasMap: firstStepSawCanvasMap,
    systemMessagesByteIdentical,
    compactionPruneCount,
    shadowedTokensTotal,
    surfaceReplaceCount,
    canvasSnapshotCount,
    canvasActions,
    canvasNoteCount,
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
