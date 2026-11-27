/**
 * Pure, replay-safe Host UI card presenters (`presentCall` / `presentResult`) and metadata
 * projectors for `canvas_search`, `canvas_unfold`, and `canvas_trace`.
 *
 * @module @deepseek-ai/dsh-tool-canvas/presentation
 */

import { readLangHintForPath } from '@deepseek-ai/dsh-util-code-language'
import type { FileLocation, ReadFileLine, ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Structural search output fields shared by `CanvasSearchResult` and serialized tool outputs. */
export interface CanvasSearchOutputLike {
  readonly indexVersion: number
  readonly total: number
  readonly truncated: boolean
  readonly hits: ReadonlyArray<{
    readonly id: string
    readonly kind: string
    readonly score: number
    readonly why: string
    readonly preview: string
  }>
}

/** Structural unfold output fields shared by `CanvasUnfoldResult` and serialized tool outputs. */
export interface CanvasUnfoldOutputLike {
  readonly resolvedLevel: string
  readonly text: string
  readonly estimatedTokens: number
  readonly budgetExceeded: boolean
  readonly span?: {
    readonly path: string
    readonly startLine: number
    readonly endLine: number
  } | undefined
  readonly totalFileLines?: number | undefined
}

/** Structural trace output fields shared by `CanvasTraceResult` and serialized tool outputs. */
export interface CanvasTraceOutputLike {
  readonly truncated: boolean
  readonly neighbors: readonly unknown[]
  readonly hyperedges: readonly unknown[]
}

/** Structural fold output fields shared by `canvas_fold` tool results. */
export interface CanvasFoldOutputLike {
  readonly node: string
  readonly to: string
  readonly reclaimedTokens: number
  readonly replacedSeqs: readonly number[]
}

/** Structural view output fields shared by `canvas_view` tool results. */
export interface CanvasViewOutputLike {
  readonly action: string
  readonly usedTokens: number
  readonly budgetTokens: number
  readonly entryCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract a follow-along file location purely from a SCIP-style `CanvasNodeId` (`mod:path`, `sym:path#qual`, `seg:path#qual@k`).
 * @param nodeId - raw node id string from tool arguments.
 * @param explicitLines - optional `[startLine, endLine]` tuple from unfold arguments.
 * @returns single-item `FileLocation` list when the id encodes a file path, otherwise `undefined`.
 */
export function locationsFromNodeId(nodeId: string, explicitLines?: readonly unknown[]): FileLocation[] | undefined {
  let body = ''
  if (nodeId.startsWith('mod:')) body = nodeId.slice('mod:'.length)
  else if (nodeId.startsWith('sym:')) {
    const rest = nodeId.slice('sym:'.length)
    const hash = rest.indexOf('#')
    body = hash === -1 ? rest : rest.slice(0, hash)
  } else if (nodeId.startsWith('seg:')) {
    const rest = nodeId.slice('seg:'.length)
    const hash = rest.indexOf('#')
    body = hash === -1 ? rest : rest.slice(0, hash)
  }
  const trimmed = body.trim()
  if (trimmed.length === 0) return undefined
  const firstLine = Array.isArray(explicitLines) && typeof explicitLines[0] === 'number' && Number.isSafeInteger(explicitLines[0]) && explicitLines[0] >= 1
    ? explicitLines[0]
    : undefined
  return [{ path: trimmed, ...(firstLine === undefined ? {} : { line: firstLine }) }]
}

/**
 * Project durable presentation metadata for `canvas_search`.
 * @param value - canonical search output.
 * @returns replayable JSON summary.
 */
export function projectSearchMeta(value: CanvasSearchOutputLike): JsonValue {
  return {
    hitCount: value.hits.length,
    total: value.total,
    truncated: value.truncated,
  }
}

/**
 * Present a pending `canvas_search` call.
 * @param args - parsed tool arguments.
 * @returns generic search card view.
 */
export function presentSearchCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.query !== 'string' || args.query.trim().length === 0) return undefined
  return {
    card: 'generic',
    title: `Search code canvas: ${args.query.trim()}`,
    kind: 'search',
  }
}

/**
 * Present a completed `canvas_search` result.
 * @param args - parsed tool arguments.
 * @param result - completed tool result with optional `meta`.
 * @returns generic completed card with hit count title.
 */
export function presentSearchResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(args) || typeof args.query !== 'string') return undefined
  const meta = isRecord(result.meta) ? result.meta : undefined
  const count = typeof meta?.hitCount === 'number' ? meta.hitCount : undefined
  if (count === undefined) return undefined
  const capped = meta?.truncated === true && typeof meta.total === 'number'
    ? ` of ${String(meta.total)}`
    : ''
  return {
    card: 'generic',
    title: `Canvas search: ${String(count)}${capped} hit${count === 1 ? '' : 's'} for "${args.query.trim()}"`,
  }
}

function parseNumberedSourceLines(renderedText: string): ReadFileLine[] {
  const rawLines = renderedText.split('\n')
  const parsed: ReadFileLine[] = []
  for (const line of rawLines) {
    if (line.startsWith('<source ') || line === '</source>') continue
    const match = /^\s*(\d+)\|\s?(.*)$/u.exec(line)
    if (match !== null) {
      const [, rawNum, rawText] = match
      parsed.push({ number: Number.parseInt(rawNum as string, 10), text: rawText as string })
    }
  }
  return parsed
}

/**
 * Project durable presentation metadata for `canvas_unfold`, preserving `ReadResultView` fields for L4 `source` unfolds.
 * @param value - canonical unfold output.
 * @returns replayable JSON metadata.
 */
export function projectUnfoldMeta(value: CanvasUnfoldOutputLike): JsonValue {
  if (value.resolvedLevel === 'source' && !value.budgetExceeded && value.span !== undefined) {
    const lines = parseNumberedSourceLines(value.text).map(l => ({ number: l.number, text: l.text }))
    const lang = readLangHintForPath(value.span.path)
    return {
      resolvedLevel: value.resolvedLevel,
      path: value.span.path,
      offset: value.span.startLine,
      totalLines: value.totalFileLines ?? value.span.endLine,
      lines,
      ...(lang === undefined ? {} : { lang }),
    }
  }
  return {
    resolvedLevel: value.resolvedLevel,
    estimatedTokens: value.estimatedTokens,
    budgetExceeded: value.budgetExceeded,
  }
}

/**
 * Present a pending `canvas_unfold` call with editor follow-along file locations when available.
 * @param args - parsed tool arguments.
 * @returns generic read card view.
 */
export function presentUnfoldCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.node !== 'string' || args.node.trim().length === 0) return undefined
  const node = args.node.trim()
  const level = typeof args.to === 'string' ? args.to : 'auto'
  const lines = Array.isArray(args.lines) ? args.lines : undefined
  const locations = locationsFromNodeId(node, lines)
  return {
    card: 'generic',
    title: `Unfold ${node} (${level})`,
    kind: 'read',
    ...(locations === undefined ? {} : { locations }),
  }
}

/**
 * Present a completed `canvas_unfold` result, upgrading L4 source windows to a syntax-highlighted `read` card.
 * @param args - parsed tool arguments.
 * @param result - completed tool result.
 * @returns `read` card for L4 source windows or `generic` card for L1–L3 representations.
 */
export function presentUnfoldResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(args) || typeof args.node !== 'string' || !isRecord(result.meta)) return undefined
  const meta = result.meta
  if (
    meta.resolvedLevel === 'source'
    && typeof meta.path === 'string'
    && typeof meta.offset === 'number'
    && typeof meta.totalLines === 'number'
    && Array.isArray(meta.lines)
  ) {
    const lines: ReadFileLine[] = []
    for (const item of meta.lines) {
      if (isRecord(item) && typeof item.number === 'number' && typeof item.text === 'string') {
        lines.push({ number: item.number, text: item.text })
      }
    }
    return {
      card: 'read',
      title: `Unfolded ${args.node.trim()} (source)`,
      path: meta.path,
      offset: meta.offset,
      lines,
      totalLines: meta.totalLines,
      content: result.content,
      ...(typeof meta.lang === 'string' ? { lang: meta.lang } : {}),
    }
  }
  if (typeof meta.resolvedLevel === 'string') {
    const suffix = meta.budgetExceeded === true ? ' [segment cap]' : ''
    return {
      card: 'generic',
      title: `Unfolded ${args.node.trim()} (${meta.resolvedLevel})${suffix}`,
    }
  }
  return undefined
}

/**
 * Project durable presentation metadata for `canvas_trace`.
 * @param value - canonical trace output.
 * @returns replayable JSON summary.
 */
export function projectTraceMeta(value: CanvasTraceOutputLike): JsonValue {
  return {
    neighborCount: value.neighbors.length,
    hyperedgeCount: value.hyperedges.length,
    truncated: value.truncated,
  }
}

/**
 * Present a pending `canvas_trace` call.
 * @param args - parsed tool arguments.
 * @returns generic search/trace card view.
 */
export function presentTraceCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.node !== 'string' || args.node.trim().length === 0) return undefined
  const node = args.node.trim()
  const locations = locationsFromNodeId(node)
  return {
    card: 'generic',
    title: `Trace ${node}`,
    kind: 'search',
    ...(locations === undefined ? {} : { locations }),
  }
}

/**
 * Present a completed `canvas_trace` result.
 * @param args - parsed tool arguments.
 * @param result - completed tool result.
 * @returns generic completed trace summary card.
 */
export function presentTraceResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(args) || typeof args.node !== 'string' || !isRecord(result.meta)) return undefined
  const count = typeof result.meta.neighborCount === 'number' ? result.meta.neighborCount : undefined
  if (count === undefined) return undefined
  return {
    card: 'generic',
    title: `Canvas trace: ${String(count)} neighbor${count === 1 ? '' : 's'} from ${args.node.trim()}`,
  }
}

/**
 * Project durable presentation metadata for `canvas_fold`.
 * @param value - canonical fold output.
 * @returns replayable JSON summary.
 */
export function projectFoldMeta(value: CanvasFoldOutputLike): JsonValue {
  return {
    node: value.node,
    to: value.to,
    reclaimedTokens: value.reclaimedTokens,
    replacedCount: value.replacedSeqs.length,
  }
}

/**
 * Present a pending `canvas_fold` call.
 * @param args - parsed tool arguments.
 * @returns generic fold card view.
 */
export function presentFoldCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.node !== 'string' || args.node.trim().length === 0) return undefined
  const node = args.node.trim()
  const target = typeof args.to === 'string' ? args.to : 'map'
  return {
    card: 'generic',
    title: `Fold ${node} -> ${target}`,
    kind: 'other',
  }
}

/**
 * Present a completed `canvas_fold` result.
 * @param args - parsed tool arguments.
 * @param result - completed tool result.
 * @returns generic fold summary card.
 */
export function presentFoldResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(args) || typeof args.node !== 'string' || !isRecord(result.meta)) return undefined
  const target = typeof result.meta.to === 'string' ? result.meta.to : 'map'
  const reclaimed = typeof result.meta.reclaimedTokens === 'number' ? result.meta.reclaimedTokens : 0
  return {
    card: 'generic',
    title: `Folded ${args.node.trim()} -> ${target} (-${String(reclaimed)} tok)`,
  }
}

/**
 * Project durable presentation metadata for `canvas_view`.
 * @param value - canonical view output.
 * @returns replayable JSON summary.
 */
export function projectViewMeta(value: CanvasViewOutputLike): JsonValue {
  return {
    action: value.action,
    usedTokens: value.usedTokens,
    budgetTokens: value.budgetTokens,
    entryCount: value.entryCount,
  }
}

/**
 * Present a pending `canvas_view` call.
 * @param args - parsed tool arguments.
 * @returns generic view card.
 */
export function presentViewCall(args: unknown): ToolCallView | undefined {
  const action = isRecord(args) && typeof args.action === 'string' ? args.action : 'inspect'
  const node = isRecord(args) && typeof args.node === 'string' && args.node.trim().length > 0
    ? ` ${args.node.trim()}`
    : ''
  return {
    card: 'generic',
    title: `Canvas view (${action})${node}`,
    kind: 'read',
  }
}

/**
 * Present a completed `canvas_view` result.
 * @param _args - parsed tool arguments.
 * @param result - completed tool result.
 * @returns generic view summary card.
 */
export function presentViewResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(result.meta)) return undefined
  const used = typeof result.meta.usedTokens === 'number' ? result.meta.usedTokens : undefined
  const budget = typeof result.meta.budgetTokens === 'number' ? result.meta.budgetTokens : undefined
  const count = typeof result.meta.entryCount === 'number' ? result.meta.entryCount : undefined
  if (used === undefined || budget === undefined || count === undefined) return undefined
  return {
    card: 'generic',
    title: `Canvas view: ${String(count)} opened (${String(used)}/${String(budget)} tok)`,
  }
}
