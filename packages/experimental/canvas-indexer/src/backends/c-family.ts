/**
 * Go (`.go`), Rust (`.rs`), and C/C++ (`.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, `.hxx`)
 * static fact analyzers built on the comment/literal-masking brace scanner.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/backends/c-family
 */

import {
  compactSingleLine,
  defined,
  shortHash,
  splitSourceLines,
  type CanvasLanguageBackend,
  type FileFacts,
  type ParsedImport,
  type ParsedSharedAccess,
  type ParsedSymbol,
} from '../facts.ts'
import {
  buildLineOffsets,
  detectSideEffects,
  extractDocCommentBefore,
  extractLeadingModuleComment,
  findMatchingBrace,
  lineAtOffset,
  maskCommentsAndStrings,
  scanBraceFunctionBody,
  type SideEffectRule,
} from '../scanner.ts'

const GO_NON_CALL_KEYWORDS = new Set([
  'if', 'for', 'switch', 'select', 'return', 'func', 'type', 'var', 'const', 'go', 'defer', 'make', 'new', 'len', 'cap', 'append', 'delete',
])

const RUST_NON_CALL_KEYWORDS = new Set([
  'if', 'match', 'for', 'while', 'loop', 'return', 'fn', 'struct', 'enum', 'trait', 'impl', 'use', 'mod', 'pub', 'where', 'Some', 'Ok', 'Err',
])

const CPP_NON_CALL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'throw', 'sizeof', 'alignof', 'decltype', 'static_cast', 'reinterpret_cast', 'const_cast', 'dynamic_cast', 'new', 'delete',
])

const GO_SIDE_EFFECT_RULES: readonly SideEffectRule[] = [
  { category: 'fs', pattern: /\b(?:os\.(?:Open|ReadFile|WriteFile|Create|MkdirAll)|io\/fs)\b/u },
  { category: 'network', pattern: /\b(?:net\/http|net\.Dial|http\.(?:Get|Post|ListenAndServe))\b/u },
  { category: 'process', pattern: /\b(?:os\/exec|exec\.Command)\b/u },
  { category: 'db', pattern: /\b(?:database\/sql|sql\.Open|pgx)\b/u },
  { category: 'env', pattern: /\bos\.(?:Getenv|LookupEnv|Setenv)\b/u },
  { category: 'random', pattern: /\b(?:math\/rand|crypto\/rand)\b/u },
  { category: 'logging', pattern: /\b(?:log\.|slog\.|fmt\.Print)\b/u },
]

const RUST_SIDE_EFFECT_RULES: readonly SideEffectRule[] = [
  { category: 'fs', pattern: /\b(?:std::fs|tokio::fs|File::open|File::create)\b/u },
  { category: 'network', pattern: /\b(?:std::net|tokio::net|reqwest|hyper)\b/u },
  { category: 'process', pattern: /\b(?:std::process::Command|tokio::process::Command)\b/u },
  { category: 'db', pattern: /\b(?:rusqlite|sqlx|diesel)\b/u },
  { category: 'env', pattern: /\b(?:std::env::var|env::var)\b/u },
  { category: 'random', pattern: /\brand::/u },
  { category: 'logging', pattern: /\b(?:tracing::|log::|println!|eprintln!)\b/u },
]

const CPP_SIDE_EFFECT_RULES: readonly SideEffectRule[] = [
  { category: 'fs', pattern: /\b(?:fopen|ifstream|ofstream|std::filesystem)\b/u },
  { category: 'network', pattern: /\b(?:socket|connect|send|recv|curl_|boost::asio)\b/u },
  { category: 'process', pattern: /\b(?:fork|execve|popen|std::system|CreateProcess)\b/u },
  { category: 'db', pattern: /\b(?:sqlite3_|PQconnectdb|mysql_)\b/u },
  { category: 'env', pattern: /\b(?:std::getenv|getenv)\b/u },
  { category: 'random', pattern: /\b(?:std::mt19937|rand\s*\()\b/u },
  { category: 'logging', pattern: /\b(?:spdlog|fprintf|std::cerr|std::cout)\b/u },
]

function normalizeNewlines(source: string): string {
  return source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

function collectEnvAccesses(
  rawLines: readonly string[],
  startLine: number,
  endLine: number,
  envPattern: RegExp,
): ParsedSharedAccess[] {
  const map = new Map<string, ParsedSharedAccess>()
  for (let lineNum = startLine; lineNum <= Math.min(rawLines.length, endLine); lineNum += 1) {
    const raw = defined(rawLines[lineNum - 1])
    envPattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = envPattern.exec(raw)) !== null) {
      const envName = defined(match[1])
      map.set(`env:${envName}`, { key: `env:${envName}`, label: envName, resource: 'env', role: 'read' })
    }
  }
  return [...map.values()]
}

function collectGlobalAccesses(
  maskedLines: readonly string[],
  startLine: number,
  endLine: number,
  relPath: string,
  globals: ReadonlySet<string>,
): ParsedSharedAccess[] {
  if (globals.size === 0) return []
  const map = new Map<string, ParsedSharedAccess>()
  for (let lineNum = startLine + 1; lineNum <= Math.min(maskedLines.length, endLine); lineNum += 1) {
    const line = defined(maskedLines[lineNum - 1])
    for (const name of globals) {
      if (!new RegExp(`\\b${name}\\b`, 'u').test(line)) continue
      const isWrite = new RegExp(`\\b${name}\\s*(?:=(?!=)|[+\\-*/]=|\\+\\+|--)`, 'u').test(line)
      const key = `global:${relPath}#${name}`
      const prev = map.get(key)
      const role = isWrite ? 'write' : 'read'
      if (prev === undefined || (prev.role === 'read' && role === 'write')) {
        map.set(key, { key, label: `${relPath}#${name}`, resource: 'global', role })
      }
    }
  }
  return [...map.values()]
}

function isExportedGoName(name: string): boolean {
  const first = name[0]
  return first !== undefined && first >= 'A' && first <= 'Z'
}

function buildClassSymbol(options: {
  qualname: string
  startLine: number
  endLine: number
  signature: string
  exported: boolean
  bases: string[]
  doc: string | undefined
}): ParsedSymbol {
  return {
    qualname: options.qualname,
    name: options.qualname,
    kind: 'class',
    parentQualname: null,
    startLine: options.startLine,
    endLine: options.endLine,
    signature: options.signature,
    exported: options.exported,
    bases: options.bases,
    outlineItems: [],
    statementSpans: [],
    calls: [],
    sharedAccesses: [],
    ...(options.doc === undefined ? {} : { doc: options.doc }),
  }
}

function buildScannedFunctionSymbol(options: {
  qualname: string
  name: string
  parentQualname: string | null
  startLine: number
  endLine: number
  headerSlice: string
  exported: boolean
  scanned: ReturnType<typeof scanBraceFunctionBody>
  sharedAccesses: ParsedSharedAccess[]
  doc: string | undefined
}): ParsedSymbol {
  return {
    qualname: options.qualname,
    name: options.name,
    kind: 'function',
    parentQualname: options.parentQualname,
    startLine: options.startLine,
    endLine: options.endLine,
    signature: compactSingleLine(options.headerSlice, 160),
    exported: options.exported,
    bases: [],
    outlineItems: options.scanned.outlineItems,
    statementSpans: options.scanned.statementSpans,
    calls: options.scanned.calls,
    sharedAccesses: options.sharedAccesses,
    ...(options.doc === undefined ? {} : { doc: options.doc }),
  }
}

function buildCFamilyFileFacts(options: {
  relPath: string
  language: string
  rawSource: string
  rawLines: readonly string[]
  imports: ParsedImport[]
  symbols: ParsedSymbol[]
  moduleGlobals: Iterable<string>
  sideEffectRules: readonly SideEffectRule[]
}): FileFacts {
  const moduleDoc = extractLeadingModuleComment(options.rawLines)
  return {
    path: options.relPath,
    language: options.language,
    totalLines: options.rawLines.length,
    contentHash: shortHash(options.rawSource),
    imports: options.imports,
    symbols: options.symbols.sort((a, b) => a.startLine - b.startLine),
    moduleCalls: [],
    moduleGlobals: [...options.moduleGlobals].sort(),
    sideEffects: detectSideEffects(options.rawSource, options.sideEffectRules),
    ...(moduleDoc === undefined ? {} : { moduleDoc }),
  }
}

/**
 * Parse a Go (`.go`) source file into language-neutral {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param rawSource - UTF-8 Go source text.
 * @returns extracted static file facts.
 */
export function parseGoFile(relPath: string, rawSource: string): FileFacts {
  const source = normalizeNewlines(rawSource)
  const rawLines = splitSourceLines(source)
  const masked = maskCommentsAndStrings(source, 'go')
  const maskedLines = splitSourceLines(masked)
  const lineOffsets = buildLineOffsets(source)

  const imports: ParsedImport[] = []
  const singleImportRe = /^\s*import\s+(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/gmu
  let impMatch: RegExpExecArray | null
  while ((impMatch = singleImportRe.exec(source)) !== null) {
    const spec = defined(impMatch[2])
    const alias = impMatch[1] ?? defined(spec.split('/').at(-1))
    imports.push({
      specifier: spec,
      importedName: '*',
      localName: alias,
    })
  }

  const groupImportRe = /\bimport\s*\(([\s\S]*?)\)/gu
  let grpMatch: RegExpExecArray | null
  while ((grpMatch = groupImportRe.exec(source)) !== null) {
    const block = defined(grpMatch[1])
    for (const rawLine of block.split('\n')) {
      const cleaned = rawLine.replace(/\/\/.*$/u, '').trim()
      const lineMatch = /^(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"$/u.exec(cleaned)
      if (lineMatch !== null) {
        const spec = defined(lineMatch[2])
        const alias = lineMatch[1] ?? defined(spec.split('/').at(-1))
        imports.push({
          specifier: spec,
          importedName: '*',
          localName: alias,
        })
      }
    }
  }

  const moduleGlobals = new Set<string>()
  const globalVarRe = /^var\s+([A-Za-z_]\w*)\b/gmu
  let varMatch: RegExpExecArray | null
  while ((varMatch = globalVarRe.exec(masked)) !== null) {
    moduleGlobals.add(defined(varMatch[1]))
  }

  const symbols: ParsedSymbol[] = []
  const knownTypes = new Set<string>()
  const typeDeclRe = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\s*\{/gmu
  let typeMatch: RegExpExecArray | null
  while ((typeMatch = typeDeclRe.exec(masked)) !== null) {
    const typeName = defined(typeMatch[1])
    knownTypes.add(typeName)
    const openBrace = typeMatch.index + typeMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    const startLine = lineAtOffset(lineOffsets, typeMatch.index)
    const endLine = lineAtOffset(lineOffsets, closeBrace)
    const bases: string[] = []
    for (let ln = startLine + 1; ln < Math.min(maskedLines.length + 1, endLine); ln += 1) {
      const fieldLine = defined(maskedLines[ln - 1]).trim()
      const embedded = /^\*?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)$/u.exec(fieldLine)
      if (embedded !== null) bases.push(defined(embedded[1]))
    }
    symbols.push(buildClassSymbol({
      qualname: typeName,
      startLine,
      endLine,
      signature: compactSingleLine(source.slice(typeMatch.index, openBrace), 160),
      exported: isExportedGoName(typeName),
      bases,
      doc: extractDocCommentBefore(rawLines, startLine),
    }))
  }

  const funcRe = new RegExp(
    [
      '^func\\s+(?:\\(\\s*(?:[A-Za-z_]\\w*\\s+)?\\*?([A-Za-z_]\\w*)(?:\\[[^\\]]*\\])?\\s*\\)\\s*)?',
      '([A-Za-z_]\\w*)\\s*(?:\\[[^\\]]*\\])?\\s*\\([^{;]*\\{',
    ].join(''),
    'gmu',
  )
  let fnMatch: RegExpExecArray | null
  while ((fnMatch = funcRe.exec(masked)) !== null) {
    const receiverType = fnMatch[1]
    const fnName = defined(fnMatch[2])
    const openBrace = fnMatch.index + fnMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    const startLine = lineAtOffset(lineOffsets, fnMatch.index)
    const endLine = lineAtOffset(lineOffsets, closeBrace)
    const qualname = receiverType === undefined ? fnName : `${receiverType}.${fnName}`
    const parentQualname = receiverType !== undefined && knownTypes.has(receiverType) ? receiverType : null
    const doc = extractDocCommentBefore(rawLines, startLine)
    const scanned = scanBraceFunctionBody(
      rawLines,
      maskedLines,
      startLine,
      endLine,
      /^(?:if|else\s+if|for|switch|select|case|defer|go|return|panic)\b/u,
      GO_NON_CALL_KEYWORDS,
    )
    const sharedAccesses = [
      ...collectEnvAccesses(rawLines, startLine, endLine, /\bos\.(?:Getenv|LookupEnv)\s*\(\s*"([A-Z0-9_]+)"/gu),
      ...collectGlobalAccesses(maskedLines, startLine, endLine, relPath, moduleGlobals),
    ]
    symbols.push(buildScannedFunctionSymbol({
      qualname,
      name: fnName,
      parentQualname,
      startLine,
      endLine,
      headerSlice: source.slice(fnMatch.index, openBrace),
      exported: isExportedGoName(fnName) && (receiverType === undefined || isExportedGoName(receiverType)),
      scanned,
      sharedAccesses,
      doc,
    }))
  }

  return buildCFamilyFileFacts({
    relPath,
    language: 'go',
    rawSource,
    rawLines,
    imports,
    symbols,
    moduleGlobals,
    sideEffectRules: GO_SIDE_EFFECT_RULES,
  })
}

function expandRustUseTree(prefix: string, tree: string, isReExport: boolean, out: ParsedImport[]): void {
  const trimmed = tree.trim()
  const braceOpen = trimmed.indexOf('{')
  if (braceOpen === -1) {
    const full = prefix.length > 0 ? `${prefix}::${trimmed}` : trimmed
    const asMatch = /^(.+?)\s+as\s+([A-Za-z_]\w*)$/u.exec(full)
    if (asMatch !== null) {
      const target = defined(asMatch[1]).trim()
      const parts = target.split('::')
      const sym = defined(parts.pop())
      out.push({
        specifier: parts.length > 0 ? parts.join('::') : target,
        importedName: sym,
        localName: defined(asMatch[2]),
        ...(isReExport ? { isReExport: true } : {}),
      })
    } else {
      const parts = full.split('::')
      const sym = defined(parts.pop())
      const spec = parts.length > 0 ? parts.join('::') : full
      out.push({
        specifier: spec,
        importedName: sym,
        ...(sym === '*' || sym === 'self' ? {} : { localName: sym }),
        ...(isReExport ? { isReExport: true } : {}),
      })
    }
    return
  }

  const subPrefix = trimmed.slice(0, braceOpen).replace(/::\s*$/u, '').trim()
  const nextPrefix = prefix.length > 0 && subPrefix.length > 0
    ? `${prefix}::${subPrefix}`
    : `${prefix}${subPrefix}`
  const braceClose = trimmed.lastIndexOf('}')
  const inner = trimmed.slice(braceOpen + 1, braceClose)
  let depth = 0
  let start = 0
  for (let i = 0; i <= inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    else if ((ch === ',' || i === inner.length) && depth === 0) {
      const part = inner.slice(start, i).trim()
      if (part.length > 0) expandRustUseTree(nextPrefix, part, isReExport, out)
      start = i + 1
    }
  }
}

/**
 * Parse a Rust (`.rs`) source file into language-neutral {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param rawSource - UTF-8 Rust source text.
 * @returns extracted static file facts.
 */
export function parseRustFile(relPath: string, rawSource: string): FileFacts {
  const source = normalizeNewlines(rawSource)
  const rawLines = splitSourceLines(source)
  const masked = maskCommentsAndStrings(source, 'rust')
  const maskedLines = splitSourceLines(masked)
  const lineOffsets = buildLineOffsets(source)

  const imports: ParsedImport[] = []
  const useRe = /^\s*(pub\s+)?use\s+([^;]+);/gmu
  let useMatch: RegExpExecArray | null
  while ((useMatch = useRe.exec(masked)) !== null) {
    expandRustUseTree('', defined(useMatch[2]), Boolean(useMatch[1]), imports)
  }

  const modDeclRe = /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/gmu
  let modMatch: RegExpExecArray | null
  while ((modMatch = modDeclRe.exec(masked)) !== null) {
    const modName = defined(modMatch[1])
    imports.push({ specifier: `self::${modName}`, importedName: '*', localName: modName })
  }

  const moduleGlobals = new Set<string>()
  const staticRe = /^\s*(?:pub\s+)?static\s+(?:mut\s+)?([A-Za-z_]\w*)\b/gmu
  let staticMatch: RegExpExecArray | null
  while ((staticMatch = staticRe.exec(masked)) !== null) {
    moduleGlobals.add(defined(staticMatch[1]))
  }

  const symbols: ParsedSymbol[] = []
  const knownTypes = new Map<string, { bases: Set<string>; index: number }>()

  const typeRe = /^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)(?:<[^>]*>)?(?:\s*:\s*([^{;]+))?\s*(\{|;)/gmu
  let typeMatch: RegExpExecArray | null
  while ((typeMatch = typeRe.exec(masked)) !== null) {
    const isPub = Boolean(typeMatch[1])
    const typeName = defined(typeMatch[2])
    const superTraits = typeMatch[3]
    const terminator = defined(typeMatch[4])
    const startOffset = typeMatch.index + (typeMatch[0].search(/\S/u))
    const endOffset = terminator === '{'
      ? findMatchingBrace(masked, typeMatch.index + typeMatch[0].length - 1)
      : typeMatch.index + typeMatch[0].length - 1
    const startLine = lineAtOffset(lineOffsets, startOffset)
    const endLine = lineAtOffset(lineOffsets, endOffset)
    const bases = new Set<string>(
      (superTraits ?? '')
        .split('+')
        .map(s => s.trim())
        .filter(s => s.length > 0),
    )
    const sigEnd = terminator === '{' ? typeMatch.index + typeMatch[0].length - 1 : endOffset
    knownTypes.set(typeName, { bases, index: symbols.length })
    symbols.push(buildClassSymbol({
      qualname: typeName,
      startLine,
      endLine,
      signature: compactSingleLine(source.slice(startOffset, sigEnd), 160),
      exported: isPub,
      bases: [...bases],
      doc: extractDocCommentBefore(rawLines, startLine),
    }))
  }

  // Track `impl [Trait for] Type { ... }` ranges so inner `fn` items attach to `Type`.
  const implRanges: Array<{ start: number; end: number; targetType: string }> = []
  const implRe = /^\s*impl(?:<[^>]*>)?\s+(?:([A-Za-z_][\w:]*)(?:<[^>]*>)?\s+for\s+)?([A-Za-z_]\w*)(?:<[^>]*>)?(?:\s+where[^{]*)?\s*\{/gmu
  let implMatch: RegExpExecArray | null
  while ((implMatch = implRe.exec(masked)) !== null) {
    const traitName = implMatch[1]
    const targetType = defined(implMatch[2])
    const openBrace = implMatch.index + implMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    implRanges.push({ start: openBrace, end: closeBrace, targetType })
    if (traitName !== undefined) {
      const known = knownTypes.get(targetType)
      if (known !== undefined) {
        known.bases.add(traitName)
        const prev = defined(symbols[known.index])
        symbols[known.index] = { ...prev, bases: [...known.bases] }
      }
    }
  }

  const fnRe = new RegExp(
    [
      '^\\s*(pub(?:\\([^)]*\\))?\\s+)?(?:(?:async|unsafe|const|extern(?:\\s+"[^"]*")?)\\s+)*',
      'fn\\s+([A-Za-z_]\\w*)\\s*(?:<[^>]*>)?\\s*\\([^{;]*\\{',
    ].join(''),
    'gmu',
  )
  let fnMatch: RegExpExecArray | null
  while ((fnMatch = fnRe.exec(masked)) !== null) {
    const isPub = Boolean(fnMatch[1])
    const fnName = defined(fnMatch[2])
    const startOffset = fnMatch.index + Math.max(0, fnMatch[0].search(/\S/u))
    const openBrace = fnMatch.index + fnMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    const enclosingImpl = implRanges.find(r => startOffset > r.start && startOffset < r.end)
    const qualname = enclosingImpl === undefined ? fnName : `${enclosingImpl.targetType}.${fnName}`
    const parentQualname = enclosingImpl !== undefined && knownTypes.has(enclosingImpl.targetType)
      ? enclosingImpl.targetType
      : null
    const startLine = lineAtOffset(lineOffsets, startOffset)
    const endLine = lineAtOffset(lineOffsets, closeBrace)
    const doc = extractDocCommentBefore(rawLines, startLine)
    const scanned = scanBraceFunctionBody(
      rawLines,
      maskedLines,
      startLine,
      endLine,
      /^(?:if|else\s+if|match|for|while|loop|return|panic!)\b/u,
      RUST_NON_CALL_KEYWORDS,
    )
    const sharedAccesses = [
      ...collectEnvAccesses(rawLines, startLine, endLine, /\benv::var\s*\(\s*"([A-Z0-9_]+)"/gu),
      ...collectGlobalAccesses(maskedLines, startLine, endLine, relPath, moduleGlobals),
    ]
    symbols.push(buildScannedFunctionSymbol({
      qualname,
      name: fnName,
      parentQualname,
      startLine,
      endLine,
      headerSlice: source.slice(startOffset, openBrace),
      exported: isPub || (enclosingImpl !== undefined && (knownTypes.get(enclosingImpl.targetType) !== undefined)),
      scanned,
      sharedAccesses,
      doc,
    }))
  }

  return buildCFamilyFileFacts({
    relPath,
    language: 'rust',
    rawSource,
    rawLines,
    imports,
    symbols,
    moduleGlobals,
    sideEffectRules: RUST_SIDE_EFFECT_RULES,
  })
}

/**
 * Parse a C or C++ (`.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, `.hxx`) source file into {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param rawSource - UTF-8 C/C++ source text.
 * @returns extracted static file facts.
 */
export function parseCppFile(relPath: string, rawSource: string): FileFacts {
  const lower = relPath.toLowerCase()
  const language = lower.endsWith('.c') ? 'c' : 'cpp'
  const source = normalizeNewlines(rawSource)
  const rawLines = splitSourceLines(source)
  const masked = maskCommentsAndStrings(source, 'cpp')
  const maskedLines = splitSourceLines(masked)
  const lineOffsets = buildLineOffsets(source)

  const imports: ParsedImport[] = []
  const includeRe = /^\s*#\s*include\s*([<"])([^>"]+)[>"]/gmu
  let incMatch: RegExpExecArray | null
  while ((incMatch = includeRe.exec(source)) !== null) {
    imports.push({ specifier: defined(incMatch[2]) })
  }

  const symbols: ParsedSymbol[] = []
  const classRanges: Array<{ start: number; end: number; name: string }> = []
  const classRe = new RegExp(
    [
      String.raw`^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct)\s+`,
      String.raw`(?:(?:__declspec\s*\([^)]*\)|\[\[[^\]]*\]\]|alignas\s*\([^)]*\)|[A-Z][A-Z0-9_]{1,})\s+)*`,
      String.raw`([A-Za-z_]\w*)(?:\s+final)?(?:\s*:\s*([^{;]+))?\s*\{`,
    ].join(''),
    'gmu',
  )
  let clsMatch: RegExpExecArray | null
  while ((clsMatch = classRe.exec(masked)) !== null) {
    const className = defined(clsMatch[1])
    const startOffset = clsMatch.index + Math.max(0, clsMatch[0].search(/\S/u))
    const openBrace = clsMatch.index + clsMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    classRanges.push({ start: openBrace, end: closeBrace, name: className })
    const startLine = lineAtOffset(lineOffsets, startOffset)
    const endLine = lineAtOffset(lineOffsets, closeBrace)
    const bases = (clsMatch[2] ?? '')
      .split(',')
      .map(b => b.replace(/\b(?:public|protected|private|virtual)\b/gu, '').trim())
      .filter(b => b.length > 0)
    symbols.push(buildClassSymbol({
      qualname: className, startLine, endLine, exported: true, bases, doc: extractDocCommentBefore(rawLines, startLine),
      signature: compactSingleLine(source.slice(startOffset, openBrace), 160),
    }))
  }
  const sortedClassRanges = [...classRanges].sort((a, b) => (a.end - a.start) - (b.end - b.start))

  const bodyRanges: Array<{ start: number; end: number }> = []
  const seenQualnames = new Set<string>(symbols.map(s => s.qualname))
  const fnRe = new RegExp(
    [
      String.raw`^[ \t]*(?:template\s*<[^>]*>\s*)?(?:(?:inline|static|virtual|explicit|constexpr|extern)\s+)*`,
      String.raw`(?:[A-Za-z_][\w:<>,\s*&~]*?\s+)?([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)?)\s*\([^;{}]*\)\s*`,
      String.raw`(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?::\s*[^{;]+)?\{`,
    ].join(''),
    'gmu',
  )
  let fnMatch: RegExpExecArray | null
  while ((fnMatch = fnRe.exec(masked)) !== null) {
    const rawQual = defined(fnMatch[1])
    const shortName = defined(rawQual.split('::').at(-1))
    if (CPP_NON_CALL_KEYWORDS.has(shortName)) continue
    const startOffset = fnMatch.index + Math.max(0, fnMatch[0].search(/\S/u))
    const openBrace = fnMatch.index + fnMatch[0].length - 1
    const closeBrace = findMatchingBrace(masked, openBrace)
    bodyRanges.push({ start: openBrace, end: closeBrace })
    const enclosingClass = sortedClassRanges.find(c => startOffset > c.start && startOffset < c.end)
    const outOfLineOwner = rawQual.includes('::') ? rawQual.split('::')[0] : undefined
    const ownerClass = enclosingClass?.name ?? outOfLineOwner
    const qualname = ownerClass !== undefined ? `${ownerClass}.${shortName}` : rawQual
    const parentQualname = ownerClass !== undefined && classRanges.some(c => c.name === ownerClass)
      ? ownerClass
      : null
    seenQualnames.add(qualname)
    const startLine = lineAtOffset(lineOffsets, startOffset)
    const endLine = lineAtOffset(lineOffsets, closeBrace)
    const headerSlice = source.slice(startOffset, openBrace)
    const isStaticFileLocal = /\bstatic\b/u.test(headerSlice) && ownerClass === undefined
    const doc = extractDocCommentBefore(rawLines, startLine)
    const scanned = scanBraceFunctionBody(
      rawLines, maskedLines, startLine, endLine,
      /^(?:if|else\s+if|for|while|do|switch|case|try|catch|return|throw)\b/u, CPP_NON_CALL_KEYWORDS,
    )
    const sharedAccesses = collectEnvAccesses(rawLines, startLine, endLine, /\b(?:std::)?getenv\s*\(\s*"([A-Z0-9_]+)"/gu)
    symbols.push(buildScannedFunctionSymbol({
      qualname, name: shortName, parentQualname, startLine, endLine, headerSlice,
      exported: !isStaticFileLocal, scanned, sharedAccesses, doc,
    }))
    // Advance past nested function body so inline lambdas/blocks inside a function are not matched as top-level.
    fnRe.lastIndex = Math.max(fnRe.lastIndex, closeBrace + 1)
  }

  // Extract `;`-terminated member & header function prototypes outside function bodies.
  const isHeaderFile = /\.(?:h|hh|hpp|hxx)$/iu.test(lower)
  if (isHeaderFile || classRanges.length > 0) {
    const protoRe = new RegExp(
      [
        String.raw`^[ \t]*(?:template\s*<[^>]*>\s*)?(?:(?:inline|static|virtual|explicit|constexpr|extern|friend)\s+)*`,
        String.raw`([A-Za-z_][\w:<>,\s*&~]*?\s+)?([A-Za-z_~]\w*)\s*\([^;{}()]*\)\s*`,
        String.raw`(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:=\s*(?:0|default|delete)\s*)?;`,
      ].join(''),
      'gmu',
    )
    let protoMatch: RegExpExecArray | null
    while ((protoMatch = protoRe.exec(masked)) !== null) {
      const returnPrefix = protoMatch[1]?.trim()
      const shortName = defined(protoMatch[2])
      if (CPP_NON_CALL_KEYWORDS.has(shortName)) continue
      const startOffset = protoMatch.index + Math.max(0, protoMatch[0].search(/\S/u))
      if (bodyRanges.some(b => startOffset > b.start && startOffset < b.end)) continue
      const enclosingClass = sortedClassRanges.find(c => startOffset > c.start && startOffset < c.end)
      if (!isHeaderFile && enclosingClass === undefined) continue
      const isCtorOrDtor = enclosingClass !== undefined
        && (shortName === enclosingClass.name || shortName === `~${enclosingClass.name}`)
      const hasValidReturn = returnPrefix !== undefined
        && returnPrefix.length > 0
        && !/^(?:typedef|using|friend|class|struct|enum|namespace)\b/u.test(returnPrefix)
      if (!hasValidReturn && !isCtorOrDtor) continue
      const qualname = enclosingClass !== undefined ? `${enclosingClass.name}.${shortName}` : shortName
      if (seenQualnames.has(qualname)) continue
      seenQualnames.add(qualname)
      const semiOffset = protoMatch.index + protoMatch[0].length - 1
      const startLine = lineAtOffset(lineOffsets, startOffset)
      const endLine = lineAtOffset(lineOffsets, semiOffset)
      const doc = extractDocCommentBefore(rawLines, startLine)
      symbols.push({
        qualname,
        name: shortName,
        kind: 'function',
        parentQualname: enclosingClass?.name ?? null,
        startLine,
        endLine,
        signature: compactSingleLine(source.slice(startOffset, semiOffset), 160),
        exported: true,
        bases: [],
        outlineItems: [],
        statementSpans: [],
        calls: [],
        sharedAccesses: [],
        ...(doc === undefined ? {} : { doc }),
      })
    }
  }

  return buildCFamilyFileFacts({
    relPath,
    language,
    rawSource,
    rawLines,
    imports,
    symbols,
    moduleGlobals: [],
    sideEffectRules: CPP_SIDE_EFFECT_RULES,
  })
}

/** Built-in Go language backend instance. */
export const goLanguageBackend: CanvasLanguageBackend = {
  id: 'go',
  extensions: ['go'],
  parse: parseGoFile,
}

/** Built-in Rust language backend instance. */
export const rustLanguageBackend: CanvasLanguageBackend = {
  id: 'rust',
  extensions: ['rs'],
  parse: parseRustFile,
}

/** Built-in C and C++ language backend instance. */
export const cppLanguageBackend: CanvasLanguageBackend = {
  id: 'cpp',
  extensions: ['c', 'h', 'cc', 'cpp', 'cxx', 'hh', 'hpp', 'hxx'],
  parse: parseCppFile,
}
