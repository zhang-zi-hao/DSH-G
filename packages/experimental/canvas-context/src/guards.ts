/**
 * Non-blocking native tool path/span observers and optional oversized output helpers for
 * `@deepseek-ai/dsh-canvas-context`.
 *
 * Native `edit`, `write`, `apply_patch`, and `str_replace_editor` calls are never blocked;
 * successful mutations and windowed `read` calls feed coverage and focus seeds into `canvasView`.
 *
 * @module @deepseek-ai/dsh-canvas-context/guards
 */

import { posix, relative, resolve } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNode, CanvasNodeId, CanvasService } from '@deepseek-ai/dsh-canvas'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** File-mutating tool names observed for post-execute incremental re-indexing and focus updates. */
export const CANVAS_MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'apply_patch',
  'str_replace_editor',
])

/** Shell and code-execution tool names whose execution may create or modify workspace files on disk. */
export const CANVAS_SHELL_EXEC_TOOLS: ReadonlySet<string> = new Set([
  'pwsh',
  'bash',
  'run_code',
  'terminal_run',
  'terminal_write',
])

/** Search tool names whose old oversized dumps can be coarsened during an Epoch compaction pass. */
export const CANVAS_SEARCH_TOOLS: ReadonlySet<string> = new Set([
  'grep',
  'glob',
])

/** Inclusive 1-based line range `[startLine, endLine]` inside one file. */
export type CanvasLineRange = readonly [number, number]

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

  for (const key of ['file_path', 'path', 'filePath'] as const) {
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
 * Return whether a `read` tool invocation explicitly requested a bounded line window (`offset`,
 * `limit`, `start_line`, `end_line`, or `view_range`), which must never be rewritten into a skeleton.
 * @param args - parsed tool arguments.
 * @returns `true` when the caller specified an explicit line window.
 */
export function hasExplicitReadWindow(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false
  const rec = args as Record<string, unknown>
  return typeof rec.offset === 'number'
    || typeof rec.limit === 'number'
    || typeof rec.start_line === 'number'
    || typeof rec.end_line === 'number'
    || Array.isArray(rec.view_range)
    || Array.isArray(rec.lines)
}

/**
 * Find the smallest indexed symbol or segment node in a module whose span covers `range`.
 * @param canvas - active `ctx.canvas` provider.
 * @param workspaceRoot - canonical workspace directory.
 * @param moduleNode - indexed `mod:*` node of the file.
 * @param range - inclusive line range to cover.
 * @param signal - optional cooperative cancellation signal.
 * @returns the innermost covering node, or `moduleNode` when no member covers `range`.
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
  for (let i = 0; i < queue.length && i < 512; i += 1) {
    const node = await canvas.getNode(workspaceRoot, queue[i] as CanvasNodeId, signal)
    /* v8 ignore next -- members of an indexed module are indexed symbol/segment nodes with spans. */
    if (node?.span === undefined) continue
    if (node.span.startLine > range[0] || node.span.endLine < range[1]) continue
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
      if (match === null) continue
      const num = Number.parseInt(match[1] as string, 10)
      if (num < 1) continue
      if (startLine === undefined || num < startLine) startLine = num
      if (num > endLine) endLine = num
    }
  }
  if (startLine === undefined) return undefined
  return [startLine, endLine]
}

/**
 * Optionally rewrite an unwindowed oversized `read` or `grep` output when `thresholdTokens > 0`.
 * Explicit windowed `read` calls (`offset`/`limit`) are always respected verbatim.
 * @param canvas - active `ctx.canvas` provider.
 * @param workspaceRoot - canonical workspace directory.
 * @param toolName - tool name (`read` or `grep`).
 * @param args - parsed tool arguments.
 * @param content - model-facing content blocks.
 * @param thresholdTokens - token ceiling (`<= 0` disables eager rewriting).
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
  if (thresholdTokens <= 0) return undefined
  if (toolName !== 'read' && toolName !== 'grep') return undefined
  if (toolName === 'read' && hasExplicitReadWindow(args)) return undefined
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
  const header = `[canvas-context] Summarized unwindowed ${toolName} output (~${String(estimatedTokens)} tok > ${String(thresholdTokens)} tok) for ${relPath} into its L2 module skeleton. Pass explicit read(offset, limit) or canvas_focus(query) to inspect exact source lines.`
  const footer = symbolHint.length > 0 ? `\nSymbols: ${symbolHint}` : ''
  return [{ type: 'text', text: `${header}\n\n${unfolded.text}${footer}` }]
}
