/**
 * CMake (`CMakeLists.txt` and `.cmake`) static build-graph analyzer.
 *
 * Extracts CMake targets (`add_library`, `add_executable`, `*_add_library`, `*_add_plugin`),
 * `target_link_libraries` target-to-target dependencies, `add_subdirectory` / `include` edges,
 * source-file compilation links, and CMake `function` / `macro` definitions.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/backends/cmake
 */

import { posix } from 'node:path'
import {
  compactSingleLine,
  defined,
  shortHash,
  splitSourceLines,
  type CanvasLanguageBackend,
  type FileFacts,
  type ParsedCallSite,
  type ParsedImport,
  type ParsedSymbol,
} from '../facts.ts'
import { cleanDocSummaryLine } from '../scanner.ts'

const CMAKE_SOURCE_FILE_RE = /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx)$/iu
const CMAKE_LINK_KEYWORDS = new Set(['PUBLIC', 'PRIVATE', 'INTERFACE', 'LINK_PUBLIC', 'LINK_PRIVATE', 'GENERAL', 'OPTIMIZED', 'DEBUG'])
const CMAKE_INCLUDE_KEYWORDS = new Set(['PUBLIC', 'PRIVATE', 'INTERFACE', 'AFTER', 'BEFORE', 'SYSTEM'])
const CMAKE_SET_STOP_KEYWORDS = new Set(['CACHE', 'PARENT_SCOPE', 'FORCE'])
const CMAKE_TARGET_MODIFIERS = new Set(['STATIC', 'SHARED', 'MODULE', 'INTERFACE', 'OBJECT', 'ALIAS', 'IMPORTED', 'GLOBAL', 'WIN32', 'MACOSX_BUNDLE', 'EXCLUDE_FROM_ALL'])

function stripGeneratorExpr(arg: string): string {
  let current = arg
  const buildRe = /\$<(?:BUILD_INTERFACE|INSTALL_INTERFACE):([^>]+)>/gu
  while (buildRe.test(current)) {
    current = current.replaceAll(buildRe, '$1')
  }
  return current
}

function expandCMakeArgs(
  rawArgs: readonly string[],
  vars: ReadonlyMap<string, readonly string[]>,
): string[] {
  const expanded: string[] = []
  for (const raw of rawArgs) {
    const cleaned = stripGeneratorExpr(raw)
    const exactVar = /^\$\{([A-Za-z0-9_]+)\}$/u.exec(cleaned)
    if (exactVar !== null) {
      const list = vars.get(defined(exactVar[1]))
      if (list !== undefined) expanded.push(...list)
      continue
    }
    if (!cleaned.includes('${')) {
      expanded.push(cleaned)
      continue
    }
    const varRefs = [...cleaned.matchAll(/\$\{([A-Za-z0-9_]+)\}/gu)]
    if (varRefs.some(m => vars.get(defined(m[1]))?.[0] === undefined)) continue
    expanded.push(cleaned.replaceAll(/\$\{([A-Za-z0-9_]+)\}/gu, (_m, name: string) => defined(vars.get(name)?.[0])))
  }
  return expanded
}

function resolveCMakeRelPath(currentDir: string, rawArg: string): string {
  const normalized = rawArg.replaceAll('\\', '/')
  if (normalized === '.') return currentDir
  if (
    currentDir !== '.'
    && (normalized === currentDir || normalized.startsWith(`${currentDir}/`))
  ) {
    return posix.normalize(normalized)
  }
  return posix.normalize(currentDir === '.' ? normalized : posix.join(currentDir, normalized))
}

interface CMakeCommand {
  readonly name: string
  readonly args: readonly string[]
  readonly startLine: number
  readonly endLine: number
}

function extractLeadingCMakeComment(rawLines: readonly string[]): string | undefined {
  for (let i = 0; i < Math.min(rawLines.length, 24); i += 1) {
    const trimmed = defined(rawLines[i]).trim()
    if (trimmed.length === 0) continue
    if (!trimmed.startsWith('#')) break
    const cleaned = cleanDocSummaryLine(trimmed.replace(/^#+\s?/u, ''))
    if (cleaned !== undefined) return cleaned
  }
  return undefined
}

function tokenizeCMakeArgs(raw: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < raw.length) {
    while (i < raw.length && /\s/u.test(raw.charAt(i))) i += 1
    if (i >= raw.length) break
    if (raw[i] === '#') {
      while (i < raw.length && raw[i] !== '\n') i += 1
      continue
    }
    if (raw[i] === '"') {
      let val = ''
      i += 1
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\' && i + 1 < raw.length) {
          val += raw.charAt(i + 1)
          i += 2
        } else {
          val += raw.charAt(i)
          i += 1
        }
      }
      if (i < raw.length) i += 1
      if (val.length > 0) tokens.push(val)
      continue
    }
    let val = ''
    while (i < raw.length && !/[\s"#]/u.test(raw.charAt(i))) {
      val += raw.charAt(i)
      i += 1
    }
    tokens.push(val)
  }
  return tokens
}

function scanCMakeCommands(source: string): CMakeCommand[] {
  const normalized = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const lineOffsets = [0]
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === '\n') lineOffsets.push(i + 1)
  }
  const lineAt = (offset: number): number => {
    let lo = 0
    let hi = lineOffsets.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (defined(lineOffsets[mid]) <= offset) lo = mid + 1
      else hi = mid - 1
    }
    return Math.max(1, hi + 1)
  }

  const commands: CMakeCommand[] = []
  let i = 0
  const len = normalized.length
  while (i < len) {
    while (i < len && /\s/u.test(normalized.charAt(i))) i += 1
    if (i >= len) break
    if (normalized[i] === '#') {
      while (i < len && normalized[i] !== '\n') i += 1
      continue
    }
    const idStart = i
    while (i < len && /[A-Za-z0-9_]/u.test(normalized.charAt(i))) i += 1
    if (i === idStart) {
      i += 1
      continue
    }
    const name = normalized.slice(idStart, i).toLowerCase()
    while (i < len && /[ \t]/u.test(normalized.charAt(i))) i += 1
    if (normalized[i] !== '(') continue
    let depth = 0
    const openIdx = i
    let inQuote = false
    while (i < len) {
      const ch = normalized[i]
      if (ch === '"' && normalized[i - 1] !== '\\') inQuote = !inQuote
      else if (!inQuote && ch === '#') {
        while (i < len && normalized[i] !== '\n') i += 1
        continue
      } else if (!inQuote && ch === '(') depth += 1
      else if (!inQuote && ch === ')') {
        depth -= 1
        if (depth === 0) {
          i += 1
          break
        }
      }
      i += 1
    }
    const body = normalized.slice(openIdx + 1, Math.max(openIdx + 1, i - 1))
    commands.push({
      name,
      args: tokenizeCMakeArgs(body),
      startLine: lineAt(idStart),
      endLine: lineAt(Math.max(idStart, i - 1)),
    })
  }
  return commands
}

/**
 * Parse a `CMakeLists.txt` or `.cmake` file into language-neutral {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param rawSource - UTF-8 CMake text.
 * @returns extracted static file facts including build targets and link dependencies.
 */
export function parseCMakeFile(relPath: string, rawSource: string): FileFacts {
  const rawLines = splitSourceLines(rawSource)
  const commands = scanCMakeCommands(rawSource)
  const dir = posix.dirname(relPath)
  const imports: ParsedImport[] = []
  const symbols: ParsedSymbol[] = []
  const targetCalls = new Map<string, ParsedCallSite[]>()
  const vars = new Map<string, readonly string[]>([
    ['CMAKE_SOURCE_DIR', ['.']],
    ['PROJECT_SOURCE_DIR', [dir]],
    ['CMAKE_CURRENT_SOURCE_DIR', [dir]],
    ['CMAKE_CURRENT_LIST_DIR', [dir]],
  ])
  let projectDoc: string | undefined

  const addIncludeRoot = (rawDir: string): void => {
    if (rawDir.includes('$<') || rawDir.startsWith('-')) return
    const incRel = resolveCMakeRelPath(dir, rawDir)
    if (!incRel.startsWith('..')) {
      imports.push({ specifier: `cmake_inc:${incRel}` })
    }
  }

  const addTargetSymbol = (targetName: string, kindLabel: string, cmd: CMakeCommand, sourceArgs: readonly string[]): void => {
    for (const srcArg of sourceArgs) {
      if (CMAKE_TARGET_MODIFIERS.has(srcArg.toUpperCase())) continue
      if (CMAKE_SOURCE_FILE_RE.test(srcArg)) {
        imports.push({ specifier: resolveCMakeRelPath(dir, srcArg) })
      }
    }
    symbols.push({
      qualname: targetName,
      name: targetName,
      kind: 'class',
      parentQualname: null,
      startLine: cmd.startLine,
      endLine: cmd.endLine,
      signature: compactSingleLine(`${kindLabel}(${targetName})`, 160),
      exported: true,
      bases: [],
      outlineItems: [],
      statementSpans: [],
      calls: [],
      sharedAccesses: [],
    })
  }

  for (let idx = 0; idx < commands.length; idx += 1) {
    const cmd = defined(commands[idx])
    const args = expandCMakeArgs(cmd.args, vars)
    const firstArg = args[0]

    if (cmd.name === 'project' && firstArg !== undefined) {
      projectDoc = `CMake project ${firstArg}`
      vars.set('PROJECT_NAME', [firstArg])
      vars.set('PROJECT_SOURCE_DIR', [dir])
      continue
    }

    if (cmd.name === 'set' && cmd.args[0] !== undefined && !cmd.args[0].includes('${')) {
      const varName = cmd.args[0]
      const values: string[] = []
      for (const item of expandCMakeArgs(cmd.args.slice(1), vars)) {
        if (CMAKE_SET_STOP_KEYWORDS.has(item.toUpperCase())) break
        values.push(item)
      }
      vars.set(varName, values)
      continue
    }

    if (cmd.name === 'list' && cmd.args[0]?.toUpperCase() === 'APPEND' && cmd.args[1] !== undefined) {
      const varName = cmd.args[1]
      const prev = vars.get(varName) ?? []
      vars.set(varName, [...prev, ...expandCMakeArgs(cmd.args.slice(2), vars)])
      continue
    }

    if (
      (cmd.name === 'add_library' || cmd.name === 'add_executable'
        || cmd.name.endsWith('_add_library') || cmd.name.endsWith('_add_executable') || cmd.name.endsWith('_add_plugin'))
      && firstArg !== undefined
    ) {
      addTargetSymbol(firstArg, cmd.name, cmd, args.slice(1))
      continue
    }

    if (cmd.name === 'target_include_directories' && firstArg !== undefined) {
      for (const incArg of args.slice(1)) {
        if (CMAKE_INCLUDE_KEYWORDS.has(incArg.toUpperCase())) continue
        addIncludeRoot(incArg)
      }
      continue
    }

    if (cmd.name === 'include_directories') {
      for (const incArg of args) {
        if (CMAKE_INCLUDE_KEYWORDS.has(incArg.toUpperCase())) continue
        addIncludeRoot(incArg)
      }
      continue
    }

    if (cmd.name === 'target_link_libraries' && firstArg !== undefined) {
      const calls = targetCalls.get(firstArg) ?? []
      for (const dep of args.slice(1)) {
        if (CMAKE_LINK_KEYWORDS.has(dep.toUpperCase()) || dep.startsWith('-')) continue
        const cleanDep = dep.includes('::') ? defined(dep.split('::').at(-1)) : dep
        imports.push({ specifier: `cmake:${cleanDep}`, importedName: cleanDep, localName: cleanDep })
        calls.push({ callee: cleanDep, line: cmd.startLine })
      }
      targetCalls.set(firstArg, calls)
      continue
    }

    if (cmd.name === 'add_subdirectory' && firstArg !== undefined) {
      const subDir = resolveCMakeRelPath(dir, firstArg)
      const subFile = posix.normalize(posix.join(subDir === '.' ? '' : subDir, 'CMakeLists.txt'))
      imports.push({ specifier: subFile })
      continue
    }

    if (cmd.name === 'include' && firstArg !== undefined) {
      const incSpec = firstArg.endsWith('.cmake') ? firstArg : `${firstArg}.cmake`
      imports.push({ specifier: resolveCMakeRelPath(dir, incSpec) })
      continue
    }

    if ((cmd.name === 'function' || cmd.name === 'macro') && cmd.args[0] !== undefined && !cmd.args[0].includes('${')) {
      const fnName = cmd.args[0]
      const endTag = cmd.name === 'function' ? 'endfunction' : 'endmacro'
      let endLine = cmd.endLine
      for (let k = idx + 1; k < commands.length; k += 1) {
        if (defined(commands[k]).name === endTag) {
          endLine = defined(commands[k]).endLine
          break
        }
      }
      symbols.push({
        qualname: fnName,
        name: fnName,
        kind: 'function',
        parentQualname: null,
        startLine: cmd.startLine,
        endLine,
        signature: compactSingleLine(`${cmd.name}(${cmd.args.join(' ')})`, 160),
        exported: true,
        bases: [],
        outlineItems: [],
        statementSpans: [],
        calls: [],
        sharedAccesses: [],
      })
    }
  }

  const enrichedSymbols = symbols.map((sym) => {
    const linked = targetCalls.get(sym.qualname)
    return linked === undefined ? sym : { ...sym, calls: [...sym.calls, ...linked] }
  })

  const moduleDoc = extractLeadingCMakeComment(rawLines) ?? projectDoc
  return {
    path: relPath,
    language: 'cmake',
    totalLines: rawLines.length,
    contentHash: shortHash(rawSource),
    imports,
    symbols: enrichedSymbols,
    moduleCalls: [],
    moduleGlobals: [],
    sideEffects: [],
    ...(moduleDoc === undefined ? {} : { moduleDoc }),
  }
}

/** Built-in CMake build-file backend instance (`CMakeLists.txt` is matched by basename in the walker). */
export const cmakeLanguageBackend: CanvasLanguageBackend = {
  id: 'cmake',
  extensions: ['cmake'],
  parse: parseCMakeFile,
}
