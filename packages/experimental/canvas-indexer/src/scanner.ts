/**
 * Comment- and literal-masking lexical helpers shared across brace-delimited language backends
 * (Go, Rust, and C/C++), preserving exact byte offsets and 1-based line numbers.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/scanner
 */

import { compactSingleLine, defined, type ParsedCallSite, type ParsedOutlineItem } from './facts.ts'

/** Brace-delimited language dialect controlling raw-string lexical rules. */
export type BraceDialect = 'go' | 'rust' | 'cpp'

/**
 * Replace comments and string/character literals with spaces while preserving every `\n` byte.
 * Resulting masked text has identical length, line breaks, and brace/identifier offsets as `source`.
 * @param source - normalized `\n`-delimited source text.
 * @param dialect - raw-string syntax rules to apply.
 * @returns masked source string of identical length.
 */
export function maskCommentsAndStrings(source: string, dialect: BraceDialect): string {
  const out = Array.from(source)
  const len = out.length
  let i = 0

  const blankRange = (start: number, endExclusive: number): void => {
    for (let k = start; k < endExclusive && k < len; k += 1) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }

  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]

    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < len && source[i] !== '\n') i += 1
      blankRange(start, i)
      continue
    }

    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1
      i = Math.min(len, i + 2)
      blankRange(start, i)
      continue
    }

    if (dialect === 'go' && ch === '`') {
      const start = i
      i += 1
      while (i < len && source[i] !== '`') i += 1
      i = Math.min(len, i + 1)
      blankRange(start, i)
      continue
    }

    if (dialect === 'rust' && ch === 'r' && (next === '"' || next === '#')) {
      let hashes = 0
      let cursor = i + 1
      while (cursor < len && source[cursor] === '#') {
        hashes += 1
        cursor += 1
      }
      if (source[cursor] === '"') {
        const start = i
        cursor += 1
        const closing = `"${'#'.repeat(hashes)}`
        const found = source.indexOf(closing, cursor)
        i = found === -1 ? len : found + closing.length
        blankRange(start, i)
        continue
      }
    }

    if (dialect === 'cpp' && ch === 'R' && next === '"' && source[i + 2] === '(') {
      const start = i
      const found = source.indexOf(')"', i + 3)
      i = found === -1 ? len : found + 2
      blankRange(start, i)
      continue
    }

    if (ch === '"' || ch === '\'') {
      // Rust lifetime labels (`'a`, `'static`) start with `'` without a closing `'` after one char.
      if (dialect === 'rust' && ch === '\'' && /[A-Za-z_]/u.test(next ?? '') && source[i + 2] !== '\'') {
        i += 2
        while (i < len && /[A-Za-z0-9_]/u.test(source.charAt(i))) i += 1
        continue
      }
      const quote = ch
      const start = i
      i += 1
      while (i < len && source[i] !== quote && source[i] !== '\n') {
        i += source[i] === '\\' ? 2 : 1
      }
      if (i < len && source[i] === quote) i += 1
      blankRange(start, i)
      continue
    }

    i += 1
  }

  return out.join('')
}

/**
 * Compute 0-based start offsets for each 1-based line in `source`.
 * @param source - `\n`-normalized source string.
 * @returns sorted start offsets where index `0` is line 1.
 */
export function buildLineOffsets(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1)
  }
  return starts
}

/**
 * Map a 0-based character index to a 1-based line number via binary search.
 * @param lineOffsets - array from {@link buildLineOffsets}.
 * @param index - 0-based character offset.
 * @returns 1-based line number.
 */
export function lineAtOffset(lineOffsets: readonly number[], index: number): number {
  let low = 0
  let high = lineOffsets.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const start = defined(lineOffsets[mid])
    if (start <= index) low = mid + 1
    else high = mid - 1
  }
  return Math.max(1, high + 1)
}

/**
 * Find the matching closing `}` for the `{` at `openIndex` in masked text.
 * @param masked - comment/literal-masked source string.
 * @param openIndex - index of `{` in `masked`.
 * @returns index of the matching `}`, or `masked.length - 1` when unbalanced.
 */
export function findMatchingBrace(masked: string, openIndex: number): number {
  let depth = 0
  for (let i = openIndex; i < masked.length; i += 1) {
    const ch = masked[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return Math.max(openIndex, masked.length - 1)
}

/**
 * Extract a concise single-line doc summary immediately above 1-based `declLine`.
 * @param rawLines - original source lines (0-indexed array).
 * @param declLine - 1-based line of the symbol declaration.
 * @returns first summary sentence/line, or `undefined` when undocumented.
 */
export function extractDocCommentBefore(rawLines: readonly string[], declLine: number): string | undefined {
  let cursor = Math.min(rawLines.length - 1, declLine - 2)
  while (cursor >= 0) {
    const trimmed = defined(rawLines[cursor]).trim()
    // Skip Rust/C++ attributes immediately preceding the item (`#[...]`, `[[...]]`).
    if (trimmed.startsWith('#[') || trimmed.startsWith('[[')) {
      cursor -= 1
      continue
    }
    break
  }
  if (cursor < 0) return undefined

  const line = defined(rawLines[cursor]).trim()
  if (line.startsWith('//')) {
    const docLines: string[] = []
    while (cursor >= 0) {
      const candidate = defined(rawLines[cursor]).trim()
      if (!candidate.startsWith('//')) break
      const cleaned = candidate.replace(/^\/+[!<]?\s?/u, '').trim()
      if (cleaned.length > 0) docLines.unshift(cleaned)
      cursor -= 1
    }
    return docLines[0] === undefined ? undefined : compactSingleLine(docLines[0], 140)
  }

  if (line.endsWith('*/')) {
    const blockLines: string[] = []
    while (cursor >= 0) {
      const candidate = defined(rawLines[cursor]).trim()
      const cleaned = candidate
        .replace(/^\/\*+[<*]?\s?/u, '')
        .replace(/\*+\/$/u, '')
        .replace(/^\*\s?/u, '')
        .trim()
      if (cleaned.length > 0 && !cleaned.startsWith('@')) blockLines.unshift(cleaned)
      if (candidate.startsWith('/*')) break
      cursor -= 1
    }
    return blockLines[0] === undefined ? undefined : compactSingleLine(blockLines[0], 140)
  }

  return undefined
}

/**
 * Extract top-level file header comment from leading `//` or `/* ... *\/` comments.
 * @param rawLines - original source lines.
 * @returns first summary line of the leading module comment, when present.
 */
export function extractLeadingModuleComment(rawLines: readonly string[]): string | undefined {
  let idx = 0
  while (idx < rawLines.length && defined(rawLines[idx]).trim().length === 0) idx += 1
  if (idx >= rawLines.length) return undefined
  const first = defined(rawLines[idx]).trim()
  if (first.startsWith('//')) {
    const cleaned = first.replace(/^\/+[!<]?\s?/u, '').trim()
    return cleaned.length > 0 ? compactSingleLine(cleaned, 140) : undefined
  }
  if (first.startsWith('/*')) {
    for (let k = idx; k < Math.min(rawLines.length, idx + 12); k += 1) {
      const rawLine = defined(rawLines[k])
      const cleaned = rawLine
        .trim()
        .replace(/^\/\*+[<*]?\s?/u, '')
        .replace(/\*+\/$/u, '')
        .replace(/^\*\s?/u, '')
        .trim()
      if (cleaned.length > 0 && !cleaned.startsWith('@')) return compactSingleLine(cleaned, 140)
      if (rawLine.includes('*/')) break
    }
  }
  return undefined
}

/**
 * Extract control-flow landmarks, statement spans, and call sites inside a brace-delimited function body.
 * @param rawLines - unmasked source lines.
 * @param maskedLines - comment/literal-masked source lines.
 * @param bodyStartLine - 1-based start line of the function body.
 * @param bodyEndLine - 1-based end line of the function body.
 * @param controlPattern - regex matching leading control-flow keywords on a masked line.
 * @param nonCallKeywords - reserved words that precede `(` without being function calls.
 * @returns extracted outline items, statement line spans, and call sites.
 */
export function scanBraceFunctionBody(
  rawLines: readonly string[],
  maskedLines: readonly string[],
  bodyStartLine: number,
  bodyEndLine: number,
  controlPattern: RegExp,
  nonCallKeywords: ReadonlySet<string>,
): {
  outlineItems: ParsedOutlineItem[]
  statementSpans: Array<readonly [number, number]>
  calls: ParsedCallSite[]
} {
  const outlineItems: ParsedOutlineItem[] = []
  const statementSpans: Array<readonly [number, number]> = []
  const calls: ParsedCallSite[] = []

  const firstInner = Math.min(bodyEndLine, bodyStartLine + 1)
  const lastInner = Math.max(firstInner, bodyEndLine - 1)
  let stmtStart: number | null = null
  let relDepth = 0

  const callRegex = /(?:([A-Za-z_]\w*)\s*(?:::|\.|->)\s*)?([A-Za-z_]\w*)\s*\(/gu

  for (let lineNum = bodyStartLine; lineNum <= bodyEndLine; lineNum += 1) {
    const maskedLine = defined(maskedLines[lineNum - 1])
    const rawLine = defined(rawLines[lineNum - 1])
    const trimmedMasked = maskedLine.trim()

    if (lineNum > bodyStartLine && lineNum < bodyEndLine && trimmedMasked.length > 0) {
      if (stmtStart === null) stmtStart = lineNum
      if (controlPattern.test(trimmedMasked)) {
        outlineItems.push({
          line: lineNum,
          text: compactSingleLine(rawLine.trim(), 96),
        })
      }
      for (const ch of maskedLine) {
        if (ch === '{') relDepth += 1
        else if (ch === '}') relDepth = Math.max(0, relDepth - 1)
      }
      if (relDepth === 0) {
        statementSpans.push([stmtStart, lineNum])
        stmtStart = null
      }
    }

    // Skip the signature line itself so the function's own `name(` is not recorded as a self-call.
    if (lineNum === bodyStartLine) continue
    callRegex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = callRegex.exec(maskedLine)) !== null) {
      const receiver = match[1]
      const callee = defined(match[2])
      if (nonCallKeywords.has(callee)) continue
      const calleeOffset = match.index + match[0].lastIndexOf(callee)
      calls.push({
        callee,
        line: lineNum,
        character: calleeOffset + 1,
        ...(receiver === undefined ? {} : { receiver }),
      })
    }
  }

  if (stmtStart !== null) {
    statementSpans.push([stmtStart, lastInner])
  }

  return { outlineItems, statementSpans, calls }
}

/** Side-effect detector rule pairing a category name with a source regex. */
export interface SideEffectRule {
  /** Canonical category label (`fs`, `network`, `process`, `db`, `env`, `random`, `logging`). */
  readonly category: string
  /** Pattern tested against source text. */
  readonly pattern: RegExp
}

/**
 * Evaluate side-effect rules deterministically and return sorted category names.
 * @param source - raw or masked source text.
 * @param rules - language-specific side-effect pattern table.
 * @returns sorted unique side-effect labels.
 */
export function detectSideEffects(source: string, rules: readonly SideEffectRule[]): string[] {
  const detected = new Set<string>()
  for (const rule of rules) {
    if (rule.pattern.test(source)) detected.add(rule.category)
  }
  return [...detected].sort()
}
