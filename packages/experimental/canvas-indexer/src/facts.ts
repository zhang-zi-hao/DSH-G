/**
 * Language-neutral per-file extracted static analysis facts and deterministic hashing/token helpers.
 *
 * Every language backend lowers source text into {@link FileFacts}; downstream partitioning, edge
 * resolution, hyperedge synthesis, and SQLite persistence operate exclusively on these structures.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/facts
 */

import { createHash } from 'node:crypto'
import type { CanvasHyperedgeResource, CanvasHyperedgeRole } from '@deepseek-ai/dsh-canvas'

/** Approximate characters per token used across M1 static budget estimation. */
export const CHARS_PER_TOKEN = 3.6

/** Imported binding or module dependency extracted from one source file. */
export interface ParsedImport {
  /** Raw module specifier as written in source (`./foo.ts`, `pkg.sub`, `std::io`, `"header.h"`). */
  readonly specifier: string
  /** Imported symbol name in the target module, `'*'` for wildcard/namespace imports, or `undefined` for bare file includes. */
  readonly importedName?: string
  /** Local alias introduced in the importing file. */
  readonly localName?: string
  /** Whether the file re-exports this binding as part of its own public module interface. */
  readonly isReExport?: boolean
}

/** One control-flow landmark line inside a function or method body. */
export interface ParsedOutlineItem {
  /** 1-based source line number. */
  readonly line: number
  /** Compact control-flow header (`if (x > 0)`, `for item in items:`, `match state`). */
  readonly text: string
}

/** Call expression recorded inside a module or symbol body, excluding decorators. */
export interface ParsedCallSite {
  /** Simple callee identifier (`apply`, `dijkstra`). */
  readonly callee: string
  /** Optional receiver or namespace qualifier (`Refund`, `nx`, `fs`, `this`, `self`). */
  readonly receiver?: string
  /** 1-based line number of the call site. */
  readonly line: number
  /** 1-based UTF-16 column of the callee identifier, used for optional `ctx.lsp` definition lookup. */
  readonly character?: number
}

/** Read, write, or definition of a module-shared global, environment variable, or named resource. */
export interface ParsedSharedAccess {
  /** Canonical resource key (`env:DEEPSEEK_API_KEY`, `global:src/cache.ts#REGISTRY`). */
  readonly key: string
  /** Human-readable resource label. */
  readonly label: string
  /** Resource category. */
  readonly resource: CanvasHyperedgeResource
  /** Access role performed by the symbol or module. */
  readonly role: CanvasHyperedgeRole
}

/** Contiguous statement range inside an oversized function used to mint `seg:*@k` child nodes. */
export interface ParsedSegment {
  /** 1-based segment ordinal (`1`, `2`, ...). */
  readonly index: number
  /** 1-based inclusive start line. */
  readonly startLine: number
  /** 1-based inclusive end line. */
  readonly endLine: number
  /** Compact summary of the segment's control flow and statement count. */
  readonly outline: string
}

/** Class, struct, trait, interface, function, or method extracted from one file. */
export interface ParsedSymbol {
  /** Qualified symbol name within the file (`Graph`, `Graph.add_edge`, `impl#Type.method`). */
  readonly qualname: string
  /** Unqualified short symbol name (`Graph`, `add_edge`, `method`). */
  readonly name: string
  /** Structural symbol category mapped onto canvas `class` or `function` nodes. */
  readonly kind: 'class' | 'function'
  /** Enclosing `qualname` when this symbol is a method or nested member, otherwise `null`. */
  readonly parentQualname: string | null
  /** 1-based inclusive start line in the file. */
  readonly startLine: number
  /** 1-based inclusive end line in the file. */
  readonly endLine: number
  /** Single-line normalized declaration signature. */
  readonly signature: string
  /** First summary line of the symbol's docstring or JSDoc, when present. */
  readonly doc?: string
  /** Whether the symbol is publicly exported or visible outside its module/package. */
  readonly exported: boolean
  /** Base class, trait, or interface names declared in heritage clauses. */
  readonly bases: readonly string[]
  /** Control-flow landmark lines inside the symbol body. */
  readonly outlineItems: readonly ParsedOutlineItem[]
  /** 1-based inclusive `[startLine, endLine]` spans of top-level statements inside a function body. */
  readonly statementSpans: readonly (readonly [number, number])[]
  /** Outgoing call sites inside the symbol body. */
  readonly calls: readonly ParsedCallSite[]
  /** Shared-resource accesses performed inside the symbol body. */
  readonly sharedAccesses: readonly ParsedSharedAccess[]
}

/** Complete static facts extracted from a single workspace source file. */
export interface FileFacts {
  /** Workspace-relative POSIX file path. */
  readonly path: string
  /** Canonical language id (`typescript`, `javascript`, `python`, `go`, `rust`, `c`, `cpp`). */
  readonly language: string
  /** Total 1-based line count of the file. */
  readonly totalLines: number
  /** SHA-256 hex prefix of the raw file content. */
  readonly contentHash: string
  /** Optional first-line module docstring or header comment summary. */
  readonly moduleDoc?: string
  /** Imported modules and bindings. */
  readonly imports: readonly ParsedImport[]
  /** Explicit export allowlist when declared (such as Python `__all__` or TS named exports). */
  readonly explicitExports?: readonly string[]
  /** Extracted class and function/method symbols in source order. */
  readonly symbols: readonly ParsedSymbol[]
  /** Top-level module-scope call sites outside any symbol body. */
  readonly moduleCalls: readonly ParsedCallSite[]
  /** Module-level shared mutable variables defined in this file (candidate hyperedge targets). */
  readonly moduleGlobals: readonly string[]
  /** Detected side-effect categories (`fs`, `network`, `process`, `db`, `env`, `random`, `logging`). */
  readonly sideEffects: readonly string[]
}

/** Pluggable per-language static fact extractor registered with `CanvasIndexerService`. */
export interface CanvasLanguageBackend {
  /** Unique backend identifier (`typescript`, `python`, `go`, `rust`, `cpp`). */
  readonly id: string
  /** Lowercase file extensions without leading dots handled by this backend (`['ts', 'tsx']`). */
  readonly extensions: readonly string[]
  /**
   * Parse one UTF-8 source file into language-neutral {@link FileFacts}.
   * @param relPath - workspace-relative POSIX path of the file.
   * @param source - decoded UTF-8 file text.
   * @returns extracted static file facts.
   */
  parse(relPath: string, source: string): FileFacts
}

/**
 * Narrow a value established by loop bounds, regex capture groups, or populated map invariants.
 * @param value - value statically widened to include `undefined`.
 * @returns narrowed value without introducing a runtime fallback branch.
 */
export function defined<T>(value: T | undefined): T {
  return value as T
}

/**
 * Compute a deterministic 16-hex-character SHA-256 digest prefix.
 * @param input - UTF-8 string to hash.
 * @returns lowercase 16-character hex digest.
 */
export function shortHash(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Estimate model token count using the calibrated M1 ratio (`chars / 3.6`).
 * @param text - rendered representation or raw source text.
 * @returns non-negative integer token estimate (`0` only for empty text).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN))
}

/**
 * Split normalized UTF-8 source text into 1-based lines without trailing `\r`.
 * An empty string yields zero lines; a trailing `\n` does not add a phantom blank line.
 * @param source - raw UTF-8 text.
 * @returns array of lines without line terminators.
 */
export function splitSourceLines(source: string): string[] {
  if (source.length === 0) return []
  const normalized = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return trimmed.split('\n')
}

/**
 * Collapse internal whitespace and trim a single-line preview to `maxChars`.
 * @param value - raw signature or comment text.
 * @param maxChars - maximum character length before ellipsis.
 * @returns single-line normalized preview.
 */
export function compactSingleLine(value: string, maxChars = 160): string {
  const collapsed = value.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`
}

/**
 * Partition an oversized function into ~`targetLines`-line segments along statement boundaries.
 * Returns an empty array when the function span does not exceed `thresholdLines`.
 * @param symbol - parsed function symbol.
 * @param thresholdLines - minimum line count before splitting (`> thresholdLines`).
 * @param targetLines - target line count per segment (defaults to `80`).
 * @returns ordered segment descriptors (`@1`, `@2`, ...).
 */
export function splitSymbolSegments(
  symbol: ParsedSymbol,
  thresholdLines: number,
  targetLines = 80,
): ParsedSegment[] {
  const spanLines = symbol.endLine - symbol.startLine + 1
  if (symbol.kind !== 'function' || spanLines <= thresholdLines) return []

  const rawSpans: Array<readonly [number, number]> = symbol.statementSpans.length > 0
    ? [...symbol.statementSpans]
    : buildUniformLineWindows(symbol.startLine, symbol.endLine, targetLines)

  const grouped: Array<{ start: number; end: number; count: number }> = []
  for (const [stmtStart, stmtEnd] of rawSpans) {
    const current = grouped.at(-1)
    if (current === undefined) {
      grouped.push({ start: stmtStart, end: stmtEnd, count: 1 })
      continue
    }
    if (stmtEnd - current.start + 1 <= targetLines || current.end - current.start + 1 < Math.floor(targetLines / 2)) {
      current.end = Math.max(current.end, stmtEnd)
      current.count += 1
    } else {
      grouped.push({ start: stmtStart, end: stmtEnd, count: 1 })
    }
  }

  if (grouped.length < 2) {
    const midpoint = symbol.startLine + Math.floor(spanLines / 2)
    return [
      formatSegment(symbol, 1, symbol.startLine, midpoint, 1),
      formatSegment(symbol, 2, midpoint + 1, symbol.endLine, 1),
    ]
  }

  return grouped.map((group, idx) =>
    formatSegment(symbol, idx + 1, group.start, group.end, group.count))
}

function buildUniformLineWindows(
  startLine: number,
  endLine: number,
  targetLines: number,
): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = []
  for (let line = startLine; line <= endLine; line += targetLines) {
    spans.push([line, Math.min(endLine, line + targetLines - 1)])
  }
  return spans
}

function formatSegment(
  symbol: ParsedSymbol,
  index: number,
  startLine: number,
  endLine: number,
  stmtCount: number,
): ParsedSegment {
  const landmarks = symbol.outlineItems
    .filter(item => item.line >= startLine && item.line <= endLine)
    .slice(0, 6)
    .map(item => `  L${String(item.line)} ${item.text}`)
  const header = `${symbol.qualname} · segment ${String(index)} · L${String(startLine)}-${String(endLine)} (${String(stmtCount)} block${stmtCount === 1 ? '' : 's'})`
  return {
    index,
    startLine,
    endLine,
    outline: landmarks.length > 0 ? `${header}\n${landmarks.join('\n')}` : header,
  }
}
