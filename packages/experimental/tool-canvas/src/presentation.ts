/**
 * Pure, replay-safe Host UI card presenters (`presentCall` / `presentResult`) and metadata
 * projectors for `canvas_focus` and `canvas_note`.
 *
 * @module @deepseek-ai/dsh-tool-canvas/presentation
 */

import type { FileLocation, ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** Structural focus output fields shared by `CanvasFocusResult` and serialized tool outputs. */
export interface CanvasFocusOutputLike {
  readonly indexVersion: number
  readonly query: string
  readonly usedTokens: number
  readonly budgetTokens: number
  readonly truncated: boolean
  readonly items: ReadonlyArray<{
    readonly node: string
    readonly kind: string
    readonly resolvedLevel: string
    readonly attention: number
    readonly estimatedTokens: number
    readonly path?: string | undefined
    readonly startLine?: number | undefined
  }>
}

/** Structural note output fields shared by `canvas_note` tool results. */
export interface CanvasNoteOutputLike {
  readonly noteId: string
  readonly node?: string | undefined
  readonly contentHash?: string | undefined
  readonly pinned?: boolean | undefined
  readonly usedTokens: number
  readonly budgetTokens: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Extract an editor follow-along file location from a SCIP-style `CanvasNodeId` or relative file path query.
 * @param queryOrNodeId - raw node id (`mod:path`, `sym:path#qual`, `seg:path#qual@k`) or path query string.
 * @param explicitLines - optional `[startLine, endLine]` tuple from tool arguments.
 * @returns single-item `FileLocation` list when a file path is recognized, otherwise `undefined`.
 */
export function locationsFromNodeId(queryOrNodeId: string, explicitLines?: readonly unknown[]): FileLocation[] | undefined {
  let body = ''
  if (queryOrNodeId.startsWith('mod:')) {
    body = queryOrNodeId.slice('mod:'.length)
  } else if (queryOrNodeId.startsWith('sym:') || queryOrNodeId.startsWith('seg:')) {
    const rest = queryOrNodeId.slice(4)
    const hash = rest.indexOf('#')
    body = hash === -1 ? rest : rest.slice(0, hash)
  } else if (/^[\w./-]+\.[a-z0-9]{1,8}$/iu.test(queryOrNodeId.trim())) {
    body = queryOrNodeId.trim()
  }
  const trimmed = body.trim()
  if (trimmed.length === 0) return undefined
  const firstLine = Array.isArray(explicitLines)
    && typeof explicitLines[0] === 'number'
    && Number.isSafeInteger(explicitLines[0])
    && explicitLines[0] >= 1
    ? explicitLines[0]
    : undefined
  return [{ path: trimmed, ...(firstLine === undefined ? {} : { line: firstLine }) }]
}

/**
 * Project durable presentation metadata for `canvas_focus`.
 * @param value - canonical focus slice output.
 * @returns replayable JSON metadata for Host UI cards.
 */
export function projectFocusMeta(value: CanvasFocusOutputLike): JsonValue {
  const sourceCount = value.items.filter(item => item.resolvedLevel === 'source').length
  const topPath = value.items.find(item => item.path !== undefined)?.path
  return {
    itemCount: value.items.length,
    sourceCount,
    usedTokens: value.usedTokens,
    budgetTokens: value.budgetTokens,
    truncated: value.truncated,
    ...(topPath === undefined ? {} : { topPath }),
  }
}

/**
 * Present a pending `canvas_focus` call.
 * @param args - parsed tool arguments.
 * @returns generic read/search card view with optional file location.
 */
export function presentFocusCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.query !== 'string' || args.query.trim().length === 0) return undefined
  const query = args.query.trim()
  const lines = Array.isArray(args.lines) ? args.lines : undefined
  const locations = locationsFromNodeId(query, lines)
  return {
    card: 'generic',
    title: `Focus code canvas: ${query}`,
    kind: 'read',
    ...(locations === undefined ? {} : { locations }),
  }
}

/**
 * Present a completed `canvas_focus` result.
 * @param args - parsed tool arguments.
 * @param result - completed tool result with optional `meta`.
 * @returns generic completed focus summary card.
 */
export function presentFocusResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(args) || typeof args.query !== 'string' || !isRecord(result.meta)) return undefined
  const count = typeof result.meta.itemCount === 'number' ? result.meta.itemCount : undefined
  const used = typeof result.meta.usedTokens === 'number' ? result.meta.usedTokens : undefined
  const budget = typeof result.meta.budgetTokens === 'number' ? result.meta.budgetTokens : undefined
  if (count === undefined || used === undefined || budget === undefined) return undefined
  const suffix = result.meta.truncated === true ? ' [capped]' : ''
  return {
    card: 'generic',
    title: `Canvas focus: ${String(count)} node${count === 1 ? '' : 's'} (${String(used)}/${String(budget)} tok)${suffix} for "${args.query.trim()}"`,
  }
}

/**
 * Project durable presentation metadata for `canvas_note`.
 * @param value - canonical note output.
 * @returns replayable JSON summary.
 */
export function projectNoteMeta(value: CanvasNoteOutputLike): JsonValue {
  return {
    noteId: value.noteId,
    ...(value.node === undefined ? {} : { node: value.node }),
    ...(value.contentHash === undefined ? {} : { contentHash: value.contentHash }),
    ...(value.pinned === undefined ? {} : { pinned: value.pinned }),
    usedTokens: value.usedTokens,
    budgetTokens: value.budgetTokens,
  }
}

/**
 * Present a pending `canvas_note` call.
 * @param args - parsed tool arguments.
 * @returns generic note card view.
 */
export function presentNoteCall(args: unknown): ToolCallView | undefined {
  if (!isRecord(args) || typeof args.text !== 'string' || args.text.trim().length === 0) return undefined
  const node = typeof args.node === 'string' && args.node.trim().length > 0 ? args.node.trim() : undefined
  const locations = node === undefined ? undefined : locationsFromNodeId(node)
  const target = node === undefined ? 'session' : node
  return {
    card: 'generic',
    title: `Canvas note (${target})`,
    kind: 'other',
    ...(locations === undefined ? {} : { locations }),
  }
}

/**
 * Present a completed `canvas_note` result.
 * @param _args - parsed tool arguments.
 * @param result - completed tool result.
 * @returns generic completed note summary card.
 */
export function presentNoteResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError || !isRecord(result.meta) || typeof result.meta.noteId !== 'string') return undefined
  const node = typeof result.meta.node === 'string' ? result.meta.node : 'session'
  const pinBadge = typeof result.meta.pinned === 'boolean'
    ? (result.meta.pinned ? ' [pinned]' : ' [unpinned]')
    : ''
  return {
    card: 'generic',
    title: `Saved canvas note ${result.meta.noteId} on ${node}${pinBadge}`,
  }
}
