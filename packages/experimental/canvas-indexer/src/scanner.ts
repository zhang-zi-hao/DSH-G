/**
 * Comment- and literal-masking lexical helpers shared across language backends, preserving exact
 * byte offsets, 1-based line numbers, and filtering decorative/license comment banners.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/scanner
 */

import { compactSingleLine, defined, type ParsedCallSite, type ParsedOutlineItem } from './facts.ts'

/** Brace-delimited language dialect controlling raw-string lexical rules. */
export type BraceDialect = 'go' | 'rust' | 'cpp'

const LICENSE_BOILERPLATE_RE = new RegExp(
  `^(?:${[
    String.raw`copyright\b|\(c\)\s*\d{4}|©\s*\d{4}|all\s+rights\s+reserved\b`,
    String.raw`spdx-license-identifier\s*:|licensed\s+under\b|permission\s+is\s+hereby\s+granted\b`,
    String.raw`redistribution\s+and\s+use\b|without\s+warrant(?:y|ies)\s+of\s+any\s+kind\b`,
    String.raw`(?:apache|mit|bsd|mozilla\s+public|gnu\s+(?:general|lesser)\s+public)\s+license\b`,
    String.raw`cui(?:\b|\/\/)|unclassified\b|updated\s+by\b|the\s+use,\s+dissemination\s+or\s+disclosure\b`,
    String.raw`author\s*:|created\s+(?:on|by)\s*:`,
  ].join('|')})`,
  'iu',
)

function isDecorativeBorderLine(raw: string): boolean {
  const trimmed = raw.trim()
  return trimmed.length >= 8 && /^[/*#=\-_~<>!|\s]+$/u.test(trimmed)
}

/**
 * Normalize one stripped comment line into a clean doc summary sentence, or `undefined` when the
 * line is purely decorative (`****`, `====`, `----`), a `@tag` directive other than `@brief`, or
 * legal/copyright boilerplate.
 * @param raw - raw comment line with outer `//` or `/*` markers removed.
 * @returns cleaned summary line, or `undefined` when non-descriptive.
 */
export function cleanDocSummaryLine(raw: string): string | undefined {
  let cleaned = raw
    .trim()
    .replace(/^[/*#=\-_~<>!|\s]+/u, '')
    .replace(/[/*#=\-_~<>|\s]+$/u, '')
    .trim()
  if (cleaned.length === 0) return undefined
  if (/^[@\\]brief\s+/iu.test(cleaned)) {
    cleaned = cleaned.replace(/^[@\\]brief\s+/iu, '').trim()
  } else if (cleaned.startsWith('@') || cleaned.startsWith('\\')) {
    return undefined
  }
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return undefined
  if (LICENSE_BOILERPLATE_RE.test(cleaned)) return undefined
  return compactSingleLine(cleaned, 140)
}

function emitBlankPreservingNewlines(source: string, start: number, end: number, chunks: string[]): void {
  let cursor = start
  while (cursor < end) {
    const nl = source.indexOf('\n', cursor)
    if (nl === -1 || nl >= end) {
      chunks.push(' '.repeat(end - cursor))
      return
    }
    if (nl > cursor) chunks.push(' '.repeat(nl - cursor))
    chunks.push('\n')
    cursor = nl + 1
  }
}

function isAsciiIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isAsciiIdentPart(code: number): boolean {
  return isAsciiIdentStart(code) || (code >= 48 && code <= 57)
}

/**
 * Replace comments and string/character literals with spaces while preserving every `\n` byte.
 * Resulting masked text has identical UTF-16 length, line breaks, and brace/identifier offsets as `source`.
 * @param source - normalized `\n`-delimited source text.
 * @param dialect - raw-string syntax rules to apply.
 * @returns masked source string of identical length.
 */
export function maskCommentsAndStrings(source: string, dialect: BraceDialect): string {
  const len = source.length
  const chunks: string[] = []
  let lastFlush = 0
  let i = 0

  const flushAndBlank = (start: number, end: number, singleLine: boolean): void => {
    if (start > lastFlush) chunks.push(source.slice(lastFlush, start))
    if (singleLine) {
      chunks.push(' '.repeat(end - start))
    } else {
      emitBlankPreservingNewlines(source, start, end, chunks)
    }
    lastFlush = end
  }

  while (i < len) {
    const code = source.charCodeAt(i)
    const next = i + 1 < len ? source.charCodeAt(i + 1) : 0

    // `//` line comment
    if (code === 47 && next === 47) {
      const start = i
      const nl = source.indexOf('\n', i + 2)
      i = nl === -1 ? len : nl
      flushAndBlank(start, i, true)
      continue
    }

    // `/* ... */` block comment
    if (code === 47 && next === 42) {
      const start = i
      const close = source.indexOf('*/', i + 2)
      i = close === -1 ? len : close + 2
      flushAndBlank(start, i, false)
      continue
    }

    // Go raw backtick string
    if (dialect === 'go' && code === 96) {
      const start = i
      const close = source.indexOf('`', i + 1)
      i = close === -1 ? len : close + 1
      flushAndBlank(start, i, false)
      continue
    }

    // Rust raw string `r"..."` or `r#"..."#`
    if (dialect === 'rust' && code === 114 && (next === 34 || next === 35)) {
      let hashes = 0
      let cursor = i + 1
      while (cursor < len && source.charCodeAt(cursor) === 35) {
        hashes += 1
        cursor += 1
      }
      if (cursor < len && source.charCodeAt(cursor) === 34) {
        const start = i
        cursor += 1
        const closing = `"${'#'.repeat(hashes)}`
        const found = source.indexOf(closing, cursor)
        i = found === -1 ? len : found + closing.length
        flushAndBlank(start, i, false)
        continue
      }
    }

    // C++ raw string `R"(...)"`
    if (dialect === 'cpp' && code === 82 && next === 34 && i + 2 < len && source.charCodeAt(i + 2) === 40) {
      const start = i
      const found = source.indexOf(')"', i + 3)
      i = found === -1 ? len : found + 2
      flushAndBlank(start, i, false)
      continue
    }

    // Quoted string or character literal (`"` = 34, `'` = 39)
    if (code === 34 || code === 39) {
      // Rust lifetime labels (`'a`, `'static`) start with `'` without a closing `'` after one char.
      if (dialect === 'rust' && code === 39 && isAsciiIdentStart(next) && (i + 2 >= len || source.charCodeAt(i + 2) !== 39)) {
        i += 2
        while (i < len && isAsciiIdentPart(source.charCodeAt(i))) i += 1
        continue
      }
      const quote = code
      const start = i
      i += 1
      while (i < len) {
        const cur = source.charCodeAt(i)
        if (cur === quote || cur === 10) break
        i += cur === 92 ? 2 : 1
      }
      if (i < len && source.charCodeAt(i) === quote) i += 1
      flushAndBlank(start, Math.min(len, i), true)
      continue
    }

    i += 1
  }

  if (lastFlush === 0) return source
  if (lastFlush < len) chunks.push(source.slice(lastFlush))
  return chunks.join('')
}

/**
 * Compute 0-based start offsets for each 1-based line in `source`.
 * @param source - `\n`-normalized source string.
 * @returns sorted start offsets where index `0` is line 1.
 */
export function buildLineOffsets(source: string): number[] {
  const starts = [0]
  let pos = source.indexOf('\n')
  while (pos !== -1) {
    starts.push(pos + 1)
    pos = source.indexOf('\n', pos + 1)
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
    const code = masked.charCodeAt(i)
    if (code === 123) depth += 1
    else if (code === 125) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return Math.max(openIndex, masked.length - 1)
}

/**
 * Extract a concise single-line doc summary immediately above 1-based `declLine`, skipping
 * decorative separator lines and license boilerplate.
 * @param rawLines - original source lines (0-indexed array).
 * @param declLine - 1-based line of the symbol declaration.
 * @returns first summary sentence/line, or `undefined` when undocumented.
 */
export function extractDocCommentBefore(rawLines: readonly string[], declLine: number): string | undefined {
  let cursor = Math.min(rawLines.length - 1, declLine - 2)
  while (cursor >= 0) {
    const trimmed = defined(rawLines[cursor]).trim()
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
      const cleaned = cleanDocSummaryLine(candidate.replace(/^\/+[!<]?\s?/u, ''))
      if (cleaned !== undefined) docLines.unshift(cleaned)
      cursor -= 1
    }
    return docLines[0]
  }

  if (line.endsWith('*/')) {
    const blockLines: string[] = []
    while (cursor >= 0) {
      const candidate = defined(rawLines[cursor]).trim()
      const stripped = candidate
        .replace(/^\/\*+[<*]?\s?/u, '')
        .replace(/\*+\/$/u, '')
        .replace(/^\*\s?/u, '')
      const cleaned = cleanDocSummaryLine(stripped)
      if (cleaned !== undefined) blockLines.unshift(cleaned)
      if (candidate.startsWith('/*')) break
      cursor -= 1
    }
    return blockLines[0]
  }

  return undefined
}

/**
 * Extract top-level file header summary from leading `//` or `/* ... *\/` comments while skipping
 * decorative asterisk/dash borders and legal/copyright banners.
 * @param rawLines - original source lines.
 * @returns first genuine descriptive line of the leading module comment, when present.
 */
export function extractLeadingModuleComment(rawLines: readonly string[]): string | undefined {
  const limit = Math.min(rawLines.length, 48)
  let idx = 0

  while (idx < limit) {
    const trimmed = defined(rawLines[idx]).trim()
    if (trimmed.length === 0) {
      idx += 1
      continue
    }
    if (trimmed.startsWith('//')) {
      const candidates: string[] = []
      let sawBoilerplate = false
      let borderLines = 0
      let isDocStyle = false
      let hasBrief = false
      while (idx < limit) {
        const line = defined(rawLines[idx]).trim()
        if (!line.startsWith('//')) break
        if (line.startsWith('///') || line.startsWith('//!')) isDocStyle = true
        const inner = line.replace(/^\/+[!<]?\s?/u, '').trim()
        if (isDecorativeBorderLine(inner)) borderLines += 1
        if (/^[@\\]brief\s+/iu.test(inner)) hasBrief = true
        if (LICENSE_BOILERPLATE_RE.test(inner)) sawBoilerplate = true
        const cleaned = cleanDocSummaryLine(inner)
        if (cleaned !== undefined) candidates.push(cleaned)
        idx += 1
      }
      const isFramedBanner = borderLines >= 2 && !isDocStyle && !hasBrief
      if (!(sawBoilerplate && !hasBrief) && !isFramedBanner && candidates[0] !== undefined) {
        return candidates[0]
      }
      continue
    }
    if (trimmed.startsWith('/*')) {
      const candidates: string[] = []
      let sawBoilerplate = false
      let borderLines = 0
      const isDocStyle = trimmed.startsWith('/**') || trimmed.startsWith('/*!')
      let hasBrief = false
      while (idx < limit) {
        const rawLine = defined(rawLines[idx])
        if (isDecorativeBorderLine(rawLine)) borderLines += 1
        const stripped = rawLine
          .trim()
          .replace(/^\/\*+[<*!]?\s?/u, '')
          .replace(/\*+\/$/u, '')
          .replace(/^\*\s?/u, '')
          .trim()
        if (/^[@\\]brief\s+/iu.test(stripped)) hasBrief = true
        if (LICENSE_BOILERPLATE_RE.test(stripped)) sawBoilerplate = true
        const cleaned = cleanDocSummaryLine(stripped)
        if (cleaned !== undefined) candidates.push(cleaned)
        idx += 1
        if (rawLine.includes('*/')) break
      }
      const isFramedBanner = borderLines >= 2 && !isDocStyle && !hasBrief
      if (!(sawBoilerplate && !hasBrief) && !isFramedBanner && candidates[0] !== undefined) {
        return candidates[0]
      }
      continue
    }
    break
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
