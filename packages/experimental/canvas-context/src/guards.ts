/**
 * L4 Edit Guard path extraction/verification and oversized `read`/`grep` output rewriting
 * helpers for `@deepseek-ai/dsh-canvas-context`.
 *
 * @module @deepseek-ai/dsh-canvas-context/guards
 */

import { readFile } from 'node:fs/promises'
import { posix, relative, resolve } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNode, CanvasNodeId, CanvasService, CanvasViewState } from '@deepseek-ai/dsh-canvas'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Edit tool names subject to the L4 edit guard and post-edit index invalidation. */
export const CANVAS_GUARDED_EDIT_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'apply_patch',
  'str_replace_editor',
])

/** Read/search tool names whose oversized indexed-file dumps can be rewritten to L2 skeletons. */
export const CANVAS_REWRITABLE_READ_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
])

function toPosixPath(p: string): string {
  return p.replaceAll('\\', '/')
}

/**
 * Normalize an arbitrary path relative to `workspaceRoot`, returning `undefined` when outside.
 * @param workspaceRoot - canonical workspace directory.
 * @param rawPath - absolute or workspace-relative file path.
 * @returns workspace-relative POSIX path, or `undefined` if outside the workspace.
 */
export function normalizeWorkspaceRelPath(workspaceRoot: string, rawPath: string): string | undefined {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return undefined
  const abs = resolve(workspaceRoot, trimmed)
  const rel = toPosixPath(relative(workspaceRoot, abs))
  if (rel.length === 0 || rel.startsWith('..') || posix.isAbsolute(rel)) return undefined
  return rel
}

/**
 * Extract workspace-relative target file paths from a tool invocation's arguments.
 * @param toolName - invoked tool name.
 * @param args - parsed tool arguments.
 * @param workspaceRoot - canonical workspace directory.
 * @returns deduplicated workspace-relative POSIX paths.
 */
export function extractToolTargetPaths(
  toolName: string,
  args: unknown,
  workspaceRoot: string,
): readonly string[] {
  if (typeof args !== 'object' || args === null) return []
  const record = args as Record<string, unknown>
  const found = new Set<string>()

  const directKeys = ['file_path', 'path', 'filePath'] as const
  for (const key of directKeys) {
    const val = record[key]
    if (typeof val === 'string') {
      const rel = normalizeWorkspaceRelPath(workspaceRoot, val)
      if (rel !== undefined) found.add(rel)
    }
  }

  if (toolName === 'apply_patch') {
    const patchText = typeof record.patch === 'string'
      ? record.patch
      : typeof record.input === 'string'
        ? record.input
        : ''
    for (const line of patchText.split(/\r?\n/u)) {
      const updateMatch = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/u.exec(line)
      if (updateMatch?.[1] !== undefined) {
        const rel = normalizeWorkspaceRelPath(workspaceRoot, updateMatch[1])
        if (rel !== undefined) found.add(rel)
        continue
      }
      const diffMatch = /^\+\+\+ b\/(.+)$/u.exec(line)
      if (diffMatch?.[1] !== undefined) {
        const rel = normalizeWorkspaceRelPath(workspaceRoot, diffMatch[1])
        if (rel !== undefined) found.add(rel)
      }
    }
  }

  return [...found]
}

/**
 * Return whether `relPath` currently has an L4 `source` unfold in `view`.
 * @param view - current projected canvas view state.
 * @param relPath - workspace-relative POSIX file path.
 * @returns `true` when at least one `source`-level entry covers `relPath`.
 */
export function hasSourceUnfoldForPath(view: CanvasViewState, relPath: string): boolean {
  const modId = `mod:${relPath}`
  const symPrefix = `sym:${relPath}#`
  const segPrefix = `seg:${relPath}#`
  for (const entry of Object.values(view.entries)) {
    if (entry.level !== 'source') continue
    if (entry.span?.path === relPath) return true
    if (entry.node === modId || entry.node.startsWith(symPrefix) || entry.node.startsWith(segPrefix)) {
      return true
    }
  }
  return false
}

/** Inclusive 1-based line range `[startLine, endLine]` inside one file. */
export type CanvasLineRange = readonly [number, number]

/**
 * Return whether `view` holds a `source`-level entry for `relPath` whose span covers `range`.
 * Without `range`, any `source`-level entry for the path counts (path-level coverage).
 * @param view - current projected canvas view state.
 * @param relPath - workspace-relative POSIX file path.
 * @param range - optional inclusive line range that must be fully covered by one entry's span.
 * @returns `true` when the required source coverage exists.
 */
export function hasSourceCoverage(view: CanvasViewState, relPath: string, range?: CanvasLineRange): boolean {
  if (range === undefined) return hasSourceUnfoldForPath(view, relPath)
  for (const entry of Object.values(view.entries)) {
    if (entry.level !== 'source' || entry.span?.path !== relPath) continue
    if (entry.span.startLine <= range[0] && entry.span.endLine >= range[1]) return true
  }
  return false
}

/**
 * Find the inclusive line range a literal-replacement edit targets in `source`.
 * Line endings are normalized to `\n` on both sides before matching.
 * @param source - current file text.
 * @param needle - literal text the edit replaces.
 * @returns the unique match's line range, or `undefined` when the text is empty, absent, or ambiguous.
 */
export function lineRangeOfLiteral(source: string, needle: string): CanvasLineRange | undefined {
  const text = source.replaceAll('\r\n', '\n')
  const target = needle.replaceAll('\r\n', '\n')
  if (target.trim().length === 0) return undefined
  const at = text.indexOf(target)
  if (at < 0 || text.indexOf(target, at + 1) >= 0) return undefined
  const startLine = text.slice(0, at).split('\n').length
  const spanned = target.endsWith('\n') ? target.slice(0, -1) : target
  return [startLine, startLine + spanned.split('\n').length - 1]
}

/**
 * Resolve the exact line range an edit tool call will modify, when it is a single unambiguous
 * literal replacement (`edit` without `replace_all`, `str_replace_editor` `str_replace`) or a
 * single-line `str_replace_editor` `insert`. Other edits (whole-file `write`, `apply_patch`,
 * `replace_all`) return `undefined` and fall back to path-level coverage.
 * @param toolName - invoked edit tool name.
 * @param args - parsed tool arguments.
 * @param workspaceRoot - canonical workspace directory.
 * @param relPath - workspace-relative POSIX path of the edited file.
 * @returns the targeted inclusive line range, or `undefined` for path-level edits.
 */
export async function locateEditLines(
  toolName: string,
  args: unknown,
  workspaceRoot: string,
  relPath: string,
): Promise<CanvasLineRange | undefined> {
  if (typeof args !== 'object' || args === null) return undefined
  const record = args as Record<string, unknown>
  if (toolName === 'str_replace_editor' && record.command === 'insert' && typeof record.insert_line === 'number') {
    const line = Math.max(1, Math.trunc(record.insert_line))
    return [line, line]
  }
  let needle: unknown
  if (toolName === 'edit' && record.replace_all !== true) needle = record.old_string
  else if (toolName === 'str_replace_editor' && record.command === 'str_replace') needle = record.old_str
  if (typeof needle !== 'string') return undefined
  let source: string
  try {
    source = await readFile(resolve(workspaceRoot, relPath), 'utf8')
  } catch (_error: unknown) {
    // Unreadable or missing file: the edit tool reports its own error; the guard falls back to path-level coverage.
    return undefined
  }
  return lineRangeOfLiteral(source, needle)
}

/**
 * Find the smallest indexed symbol or segment node in a module whose span covers `range`.
 * @param canvas - active `ctx.canvas` provider.
 * @param workspaceRoot - canonical workspace directory.
 * @param moduleNode - indexed `mod:*` node of the edited file.
 * @param range - inclusive line range to cover.
 * @param signal - optional cooperative cancellation signal.
 * @returns the innermost covering node, or the module itself when no member covers the range.
 */
export async function findInnermostCoveringNode(
  canvas: CanvasService,
  workspaceRoot: string,
  moduleNode: CanvasNode,
  range: CanvasLineRange,
  signal?: AbortSignal,
): Promise<CanvasNode> {
  let best = moduleNode
  const queue: CanvasNodeId[] = [...moduleNode.members]
  // Breadth-first over covering nodes only: a covering node's children are nested inside it, so
  // the last covering node visited is the innermost one.
  for (let i = 0; i < queue.length && i < 512; i += 1) {
    const node = await canvas.getNode(workspaceRoot, queue[i] as CanvasNodeId, signal)
    /* v8 ignore next -- members of an indexed module are indexed symbol/segment nodes with spans. */
    if (node?.span === undefined) continue
    const span = node.span
    if (span.startLine > range[0] || span.endLine < range[1]) continue
    best = node
    queue.push(...node.members)
  }
  return best
}

function extractPathFromReadContent(workspaceRoot: string, fullText: string): string | undefined {
  const match = /<path>([^<\r\n]+)<\/path>/u.exec(fullText)
  if (match?.[1] === undefined) return undefined
  return normalizeWorkspaceRelPath(workspaceRoot, match[1])
}

/**
 * Extract the inclusive 1-based line range visible in a `read` tool text output.
 * Recognizes both `<line>: ...` (`tool-fs` `read`) and `<line>| ...` numbered formats.
 * @param content - model-facing content blocks returned by `read`.
 * @returns inclusive `[startLine, endLine]`, or `undefined` when no numbered lines are present.
 */
export function extractReadLineSpan(content: readonly ContentBlock[]): CanvasLineRange | undefined {
  if (!content.every(block => block.type === 'text')) return undefined
  let startLine: number | undefined
  let endLine = 0
  for (const block of content) {
    for (const line of block.text.split(/\r?\n/u)) {
      const match = /^\s*(\d+)(?::|\|)/u.exec(line)
      if (match?.[1] === undefined) continue
      const num = Number.parseInt(match[1], 10)
      if (num < 1) continue
      if (startLine === undefined || num < startLine) startLine = num
      if (num > endLine) endLine = num
    }
  }
  if (startLine === undefined) return undefined
  return [startLine, endLine]
}

/**
 * Rewrite an oversized `read` or `grep` text output targeting an indexed file into its L2 module
 * skeleton and symbol IDs, preserving smaller outputs or unindexed targets unchanged.
 * @param canvas - active `ctx.canvas` provider.
 * @param workspaceRoot - canonical workspace directory.
 * @param toolName - tool name (`read` or `grep`).
 * @param args - parsed tool arguments.
 * @param content - model-facing content blocks.
 * @param thresholdTokens - estimated token ceiling above which rewriting triggers.
 * @param signal - optional cooperative cancellation signal.
 * @returns replacement content blocks, or `undefined` when no rewrite applies.
 */
export async function maybeRewriteOversizedReadOutput(
  canvas: CanvasService,
  workspaceRoot: string,
  toolName: string,
  args: unknown,
  content: readonly ContentBlock[],
  thresholdTokens: number,
  signal?: AbortSignal,
): Promise<ContentBlock[] | undefined> {
  if (!CANVAS_REWRITABLE_READ_TOOLS.has(toolName)) return undefined
  if (!content.every(block => block.type === 'text')) return undefined

  const fullText = content.map(block => block.text).join('\n')
  const estimatedTokens = Math.ceil(fullText.length / 4)
  if (estimatedTokens <= thresholdTokens) return undefined

  const paths = extractToolTargetPaths(toolName, args, workspaceRoot)
  const relPath = paths.length === 1
    ? paths[0]
    : (paths.length === 0 && toolName === 'read' ? extractPathFromReadContent(workspaceRoot, fullText) : undefined)
  if (relPath === undefined) return undefined

  const modId = brandString<CanvasNodeId>(`mod:${relPath}`)
  const node = await canvas.getNode(workspaceRoot, modId, signal)
  if (node === undefined) return undefined

  const spec = canvas.resolveUnfold({
    workspaceRoot,
    node: modId,
    to: 'module',
    reason: `rewrite oversized ${toolName} output`,
  })
  const unfolded = await canvas.unfold(spec, signal)
  const symbolHint = node.members.slice(0, 12).join(', ')
  const header = `[canvas-context] Rewrote oversized ${toolName} output (~${String(estimatedTokens)} tok > ${String(thresholdTokens)} tok) for ${relPath} into its L2 module skeleton. Use canvas_unfold(node, to: "source", lines: [start, end]) to inspect exact lines.`
  const footer = symbolHint.length > 0 ? `\nSymbols: ${symbolHint}` : ''
  return [{ type: 'text', text: `${header}\n\n${unfolded.text}${footer}` }]
}
