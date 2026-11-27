/**
 * Python (`.py`, `.pyi`, `.pyw`) static fact analyzer.
 *
 * Extracts module/class/function docstrings, `import` and relative `from ... import *` / `__all__`
 * bindings, indentation-scoped nested classes and methods, decorator-safe spans, local variable
 * shadowing vs `global` declarations, control-flow landmarks, statement spans, and shared globals.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/backends/python
 */

import {
  compactSingleLine,
  defined,
  shortHash,
  splitSourceLines,
  type CanvasLanguageBackend,
  type FileFacts,
  type ParsedCallSite,
  type ParsedImport,
  type ParsedOutlineItem,
  type ParsedSharedAccess,
  type ParsedSymbol,
} from '../facts.ts'
import { detectSideEffects, type SideEffectRule } from '../scanner.ts'

const PYTHON_EXTENSIONS = ['py', 'pyi', 'pyw'] as const

const PYTHON_NON_CALL_KEYWORDS = new Set([
  'if', 'elif', 'for', 'while', 'with', 'except', 'return', 'raise', 'yield',
  'assert', 'del', 'print', 'match', 'case', 'class', 'def', 'lambda', 'not', 'and', 'or', 'in',
])

const PYTHON_SIDE_EFFECT_RULES: readonly SideEffectRule[] = [
  { category: 'fs', pattern: /\b(?:open\s*\(|pathlib|os\.path|shutil)\b/u },
  { category: 'network', pattern: /\b(?:urllib|requests|httpx|aiohttp|socket)\b/u },
  { category: 'process', pattern: /\b(?:subprocess|os\.system|multiprocessing)\b/u },
  { category: 'db', pattern: /\b(?:sqlite3|sqlalchemy|psycopg|asyncpg)\b/u },
  { category: 'env', pattern: /\b(?:os\.environ|os\.getenv)\b/u },
  { category: 'random', pattern: /\b(?:random\.|secrets\.)\b/u },
  { category: 'logging', pattern: /(?:^\s*(?:import\s+[^\n#]*\blogging\b|from\s+logging\b)|\blogging\.|\bwarnings\.warn)/mu },
]

interface LogicalPythonLine {
  readonly startLine: number
  readonly endLine: number
  readonly indent: number
  readonly text: string
  readonly maskedText: string
}

function indentColumns(line: string): number {
  let cols = 0
  for (const ch of line) {
    if (ch === ' ') cols += 1
    else if (ch === '\t') cols += 4
    else break
  }
  return cols
}

/**
 * Strip comments and string literals on a sequence of physical lines, tracking multiline triple quotes
 * and open delimiter depth `()[]{}` to group logical Python statements.
 */
function buildLogicalLines(rawLines: readonly string[]): LogicalPythonLine[] {
  const result: LogicalPythonLine[] = []
  let inTriple: '"""' | '\'\'\'' | null = null
  let currentStart = 0
  let currentIndent = 0
  let rawParts: string[] = []
  let maskedParts: string[] = []
  let parenDepth = 0

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = defined(rawLines[idx])
    const lineNum = idx + 1
    const maskedChars: string[] = []
    let i = 0
    const startedInTriple = inTriple !== null

    while (i < line.length) {
      if (inTriple !== null) {
        const closeIdx = line.indexOf(inTriple, i)
        if (closeIdx === -1) {
          maskedChars.push(' '.repeat(line.length - i))
          i = line.length
        } else {
          maskedChars.push(' '.repeat(closeIdx + 3 - i))
          i = closeIdx + 3
          inTriple = null
        }
        continue
      }

      const ch = line.charAt(i)
      if (ch === '#') {
        maskedChars.push(' '.repeat(line.length - i))
        break
      }

      const tripleCandidate = line.slice(i, i + 3)
      if (tripleCandidate === '"""' || tripleCandidate === '\'\'\'') {
        inTriple = tripleCandidate
        const closeIdx = line.indexOf(tripleCandidate, i + 3)
        if (closeIdx === -1) {
          maskedChars.push(' '.repeat(line.length - i))
          i = line.length
        } else {
          maskedChars.push(' '.repeat(closeIdx + 3 - i))
          i = closeIdx + 3
          inTriple = null
        }
        continue
      }

      if (ch === '"' || ch === '\'') {
        const start = i
        i += 1
        while (i < line.length && line[i] !== ch) {
          i += line[i] === '\\' ? 2 : 1
        }
        if (i < line.length) i += 1
        maskedChars.push(' '.repeat(i - start))
        continue
      }

      if (ch === '(' || ch === '[' || ch === '{') parenDepth += 1
      else if (ch === ')' || ch === ']' || ch === '}') parenDepth = Math.max(0, parenDepth - 1)

      maskedChars.push(ch)
      i += 1
    }

    const maskedLine = maskedChars.join('')
    const trimmedRaw = line.trim()
    const trimmedMasked = maskedLine.trim()
    const lineContinuation = line.trimEnd().endsWith('\\')

    if (rawParts.length === 0) {
      if (trimmedRaw.length === 0 || (trimmedMasked.length === 0 && !startedInTriple && !trimmedRaw.startsWith('"""') && !trimmedRaw.startsWith('\'\'\''))) {
        continue
      }
      currentStart = lineNum
      currentIndent = indentColumns(line)
    }

    rawParts.push(trimmedRaw.replace(/\\$/u, '').trim())
    maskedParts.push(trimmedMasked.replace(/\\$/u, '').trim())

    if (inTriple === null && parenDepth === 0 && !lineContinuation) {
      result.push({
        startLine: currentStart,
        endLine: lineNum,
        indent: currentIndent,
        text: rawParts.join(' '),
        maskedText: maskedParts.join(' '),
      })
      rawParts = []
      maskedParts = []
    }
  }

  if (rawParts.length > 0) {
    result.push({
      startLine: currentStart,
      endLine: rawLines.length,
      indent: currentIndent,
      text: rawParts.join(' '),
      maskedText: maskedParts.join(' '),
    })
  }

  return result
}

function extractTripleQuotedDoc(rawLines: readonly string[], startLineOneBased: number, endLimitOneBased: number): string | undefined {
  for (let lineNum = startLineOneBased; lineNum <= Math.min(rawLines.length, endLimitOneBased); lineNum += 1) {
    const trimmed = defined(rawLines[lineNum - 1]).trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const quoteMatch = /^(?:[rRuUfF]{0,2})("""|''')(.*)$/u.exec(trimmed)
    if (quoteMatch === null) return undefined
    const delim = defined(quoteMatch[1])
    const rest = defined(quoteMatch[2])
    const sameLineEnd = rest.indexOf(delim)
    if (sameLineEnd !== -1) {
      const summary = rest.slice(0, sameLineEnd).trim()
      return summary.length > 0 ? compactSingleLine(summary, 140) : undefined
    }
    if (rest.trim().length > 0) return compactSingleLine(rest.trim(), 140)
    for (let nextLine = lineNum + 1; nextLine <= rawLines.length; nextLine += 1) {
      const bodyLine = defined(rawLines[nextLine - 1]).trim()
      if (bodyLine.includes(delim)) {
        const before = bodyLine.slice(0, bodyLine.indexOf(delim)).trim()
        return before.length > 0 ? compactSingleLine(before, 140) : undefined
      }
      if (bodyLine.length > 0) return compactSingleLine(bodyLine, 140)
    }
    return undefined
  }
  return undefined
}

function parseImportItems(clause: string): Array<{ importedName: string; localName: string }> {
  const cleaned = clause.replace(/^\(/u, '').replace(/\)$/u, '').trim()
  const items: Array<{ importedName: string; localName: string }> = []
  for (const part of cleaned.split(',')) {
    const trimmed = part.trim()
    if (trimmed.length === 0) continue
    const asMatch = /^([A-Za-z_*][\w.]*)\s+as\s+([A-Za-z_]\w*)$/u.exec(trimmed)
    if (asMatch !== null) {
      items.push({ importedName: defined(asMatch[1]), localName: defined(asMatch[2]) })
    } else {
      items.push({ importedName: trimmed, localName: trimmed })
    }
  }
  return items
}

function parseDunderAll(rawText: string): string[] {
  const names: string[] = []
  const strRegex = /['"]([A-Za-z_]\w*)['"]/gu
  let match: RegExpExecArray | null
  while ((match = strRegex.exec(rawText)) !== null) {
    names.push(defined(match[1]))
  }
  return names
}

function extractParameterNames(signatureMasked: string): Set<string> {
  const open = signatureMasked.indexOf('(')
  const close = signatureMasked.lastIndexOf(')')
  if (close <= open + 1) return new Set()
  const inner = signatureMasked.slice(open + 1, close)
  const names = new Set<string>()
  for (const rawParam of inner.split(',')) {
    const noDefault = defined(rawParam.split('=')[0])
    const noType = defined(noDefault.split(':')[0])
    const cleaned = noType.replace(/^\*+/u, '').trim()
    if (/^[A-Za-z_]\w*$/u.test(cleaned)) names.add(cleaned)
  }
  return names
}

function extractPythonCalls(maskedLine: string, lineNum: number, shadowedLocals: ReadonlySet<string>): ParsedCallSite[] {
  const calls: ParsedCallSite[] = []
  const callRegex = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\(/gu
  let match: RegExpExecArray | null
  while ((match = callRegex.exec(maskedLine)) !== null) {
    const chain = defined(match[1])
    const parts = chain.split('.')
    if (parts.length === 1) {
      const fn = defined(parts[0])
      if (!PYTHON_NON_CALL_KEYWORDS.has(fn) && !shadowedLocals.has(fn)) {
        calls.push({ callee: fn, line: lineNum, character: match.index + 1 })
      }
    } else if (parts.length === 2) {
      // Only direct `receiver.callee(...)` is recorded; chained `a.b.c(...)` is skipped per M1 precision rule.
      const receiver = defined(parts[0])
      const callee = defined(parts[1])
      calls.push({ receiver, callee, line: lineNum, character: match.index + receiver.length + 2 })
    }
  }
  return calls
}

/**
 * Parse a Python file into language-neutral {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param source - UTF-8 Python source text.
 * @returns extracted static file facts.
 */
export function parsePythonFile(relPath: string, source: string): FileFacts {
  const rawLines = splitSourceLines(source)
  const logical = buildLogicalLines(rawLines)
  const imports: ParsedImport[] = []
  const dunderAll: string[] = []
  const moduleGlobals = new Set<string>()
  const symbols: ParsedSymbol[] = []
  const moduleCalls: ParsedCallSite[] = []

  // Pass 1: top-level imports, `__all__`, and module-level variable definitions.
  for (const item of logical) {
    if (item.indent !== 0) continue
    const fromMatch = /^from\s+(\.*[A-Za-z0-9_.]*|\.+)\s+import\s+(.+)$/u.exec(item.maskedText)
    if (fromMatch !== null && fromMatch[1] !== undefined && fromMatch[2] !== undefined) {
      const specifier = fromMatch[1]
      for (const entry of parseImportItems(fromMatch[2])) {
        imports.push({
          specifier,
          importedName: entry.importedName,
          ...(entry.importedName === '*' ? {} : { localName: entry.localName }),
        })
      }
      continue
    }

    const importMatch = /^import\s+(.+)$/u.exec(item.maskedText)
    if (importMatch !== null && importMatch[1] !== undefined) {
      for (const entry of parseImportItems(importMatch[1])) {
        imports.push({
          specifier: entry.importedName,
          importedName: '*',
          localName: entry.localName,
        })
      }
      continue
    }

    if (/^__all__\s*(?::[^=]+)?=/u.test(item.maskedText)) {
      dunderAll.push(...parseDunderAll(item.text))
      continue
    }

    const globalAssign = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/u.exec(item.maskedText)
    if (globalAssign?.[1] !== undefined && globalAssign[1] !== '__all__') {
      moduleGlobals.add(globalAssign[1])
    }
  }

  const explicitSet = dunderAll.length > 0 ? new Set(dunderAll) : null

  // Compute indentation block end index for any logical header at `headerIdx`.
  const blockEndIndex = (headerIdx: number, headerIndent: number): number => {
    let endIdx = headerIdx
    for (let k = headerIdx + 1; k < logical.length; k += 1) {
      const candidate = defined(logical[k])
      if (candidate.indent <= headerIndent) break
      endIdx = k
    }
    return endIdx
  }

  // Track active enclosing scopes (`indent` + `qualname` + `kind`).
  const scopeStack: Array<{ indent: number; qualname: string; kind: 'class' | 'function'; endLine: number }> = []
  let pendingDecoratorStart: number | null = null
  let pendingDecoratorIndent: number | null = null

  for (let idx = 0; idx < logical.length; idx += 1) {
    const item = defined(logical[idx])

    while (scopeStack.length > 0 && item.indent <= defined(scopeStack.at(-1)).indent) {
      scopeStack.pop()
    }

    if (item.maskedText.startsWith('@')) {
      if (pendingDecoratorStart === null || pendingDecoratorIndent !== item.indent) {
        pendingDecoratorStart = item.startLine
        pendingDecoratorIndent = item.indent
      }
      continue
    }

    const effectiveStartLine = pendingDecoratorIndent === item.indent && pendingDecoratorStart !== null
      ? pendingDecoratorStart
      : item.startLine
    pendingDecoratorStart = null
    pendingDecoratorIndent = null

    const classMatch = /^class\s+([A-Za-z_]\w*)(?:\s*\(([^)]*)\))?\s*:/u.exec(item.maskedText)
    if (classMatch !== null) {
      const className = defined(classMatch[1])
      const parentScope = scopeStack.at(-1)
      const qualname = parentScope === undefined ? className : `${parentScope.qualname}.${className}`
      const endIdx = blockEndIndex(idx, item.indent)
      const endLine = defined(logical[endIdx]).endLine
      const bases = (classMatch[2] ?? '')
        .split(',')
        .map(b => b.trim())
        .filter(b => b.length > 0 && !b.includes('='))
      const exported = item.indent === 0
        && (explicitSet !== null ? explicitSet.has(className) : !className.startsWith('_'))
      const doc = extractTripleQuotedDoc(rawLines, item.endLine + 1, Math.min(endLine, item.endLine + 6))
      symbols.push({
        qualname,
        name: className,
        kind: 'class',
        parentQualname: parentScope?.qualname ?? null,
        startLine: effectiveStartLine,
        endLine,
        signature: compactSingleLine(item.text.replace(/:\s*$/u, ''), 160),
        exported,
        bases,
        outlineItems: [],
        statementSpans: [],
        calls: [],
        sharedAccesses: [],
        ...(doc === undefined ? {} : { doc }),
      })
      scopeStack.push({ indent: item.indent, qualname, kind: 'class', endLine })
      continue
    }

    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/u.exec(item.maskedText)
    if (defMatch !== null) {
      const fnName = defined(defMatch[1])
      const parentScope = scopeStack.at(-1)
      // Skip nested closures inside functions so L2/L3 stays focused on module functions and class methods.
      if (parentScope?.kind === 'function') continue
      const qualname = parentScope === undefined ? fnName : `${parentScope.qualname}.${fnName}`
      const endIdx = blockEndIndex(idx, item.indent)
      const endLine = defined(logical[endIdx]).endLine
      const exported = item.indent === 0
        ? (explicitSet !== null ? explicitSet.has(fnName) : !fnName.startsWith('_'))
        : !fnName.startsWith('_')
      const doc = extractTripleQuotedDoc(rawLines, item.endLine + 1, Math.min(endLine, item.endLine + 6))

      const declaredGlobals = new Set<string>()
      const shadowedLocals = extractParameterNames(item.maskedText)
      shadowedLocals.delete('self')
      shadowedLocals.delete('cls')
      const outlineItems: ParsedOutlineItem[] = []
      const statementSpans: Array<readonly [number, number]> = []
      const calls: ParsedCallSite[] = []
      const sharedMap = new Map<string, ParsedSharedAccess>()

      // First scan body for `global` / `nonlocal` and local assignments.
      let directBodyIndent: number | null = null
      for (let bIdx = idx + 1; bIdx <= endIdx; bIdx += 1) {
        const bodyItem = defined(logical[bIdx])
        if (directBodyIndent === null && bodyItem.maskedText.length > 0) {
          directBodyIndent = bodyItem.indent
        }
        const globalDecl = /^(?:global|nonlocal)\s+(.+)$/u.exec(bodyItem.maskedText)
        if (globalDecl !== null) {
          for (const g of defined(globalDecl[1]).split(',')) {
            declaredGlobals.add(g.trim())
          }
          continue
        }
        const assignMatch = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/u.exec(bodyItem.maskedText)
        if (assignMatch !== null && !declaredGlobals.has(defined(assignMatch[1]))) {
          shadowedLocals.add(defined(assignMatch[1]))
        }
      }

      // Second pass over body items for statements, control flow, calls, and shared globals/env.
      let bodyCursor = idx + 1
      while (bodyCursor <= endIdx) {
        const bodyItem = defined(logical[bodyCursor])

        if (directBodyIndent !== null && bodyItem.indent === directBodyIndent) {
          const subEnd = blockEndIndex(bodyCursor, bodyItem.indent)
          statementSpans.push([bodyItem.startLine, defined(logical[subEnd]).endLine])
        }

        if (/^(?:if|elif|for|async\s+for|while|try|except|with|async\s+with|match|case|return|raise|yield)\b/u.test(bodyItem.maskedText)) {
          outlineItems.push({
            line: bodyItem.startLine,
            text: compactSingleLine(bodyItem.text, 96),
          })
        }

        calls.push(...extractPythonCalls(bodyItem.maskedText, bodyItem.startLine, shadowedLocals))

        // Shared module globals (read or `global` write) + `os.environ` / `os.getenv`.
        for (const globalName of moduleGlobals) {
          if (shadowedLocals.has(globalName) && !declaredGlobals.has(globalName)) continue
          const idRegex = new RegExp(`\\b${globalName}\\b`, 'u')
          if (idRegex.test(bodyItem.maskedText)) {
            const isWrite = declaredGlobals.has(globalName)
              && new RegExp(`^${globalName}\\s*(?:[+\\-*/%&|^]?=)`, 'u').test(bodyItem.maskedText)
            const mutatingCall = new RegExp(`\\b${globalName}\\.(?:append|extend|update|add|pop|clear|remove)\\s*\\(`, 'u').test(bodyItem.maskedText)
            const key = `global:${relPath}#${globalName}`
            const role = isWrite || mutatingCall ? 'write' : 'read'
            const prev = sharedMap.get(key)
            if (prev === undefined || (prev.role === 'read' && role === 'write')) {
              sharedMap.set(key, { key, label: `${relPath}#${globalName}`, resource: 'global', role })
            }
          }
        }

        const envRegex = /\bos\.(?:getenv|environ\.get)\s*\(\s*['"]([A-Z0-9_]+)['"]/gu
        let envMatch: RegExpExecArray | null
        while ((envMatch = envRegex.exec(bodyItem.text)) !== null) {
          const envName = defined(envMatch[1])
          sharedMap.set(`env:${envName}`, { key: `env:${envName}`, label: envName, resource: 'env', role: 'read' })
        }

        bodyCursor += 1
      }

      symbols.push({
        qualname,
        name: fnName,
        kind: 'function',
        parentQualname: parentScope?.qualname ?? null,
        startLine: effectiveStartLine,
        endLine,
        signature: compactSingleLine(item.text.replace(/:\s*$/u, ''), 160),
        exported,
        bases: [],
        outlineItems,
        statementSpans,
        calls,
        sharedAccesses: [...sharedMap.values()],
        ...(doc === undefined ? {} : { doc }),
      })
      scopeStack.push({ indent: item.indent, qualname, kind: 'function', endLine })
      continue
    }

    if (item.indent === 0) {
      moduleCalls.push(...extractPythonCalls(item.maskedText, item.startLine, new Set()))
    }
  }

  const moduleDoc = extractTripleQuotedDoc(rawLines, 1, Math.min(rawLines.length, 8))
  return {
    path: relPath,
    language: 'python',
    totalLines: rawLines.length,
    contentHash: shortHash(source),
    imports,
    symbols,
    moduleCalls,
    moduleGlobals: [...moduleGlobals].sort(),
    sideEffects: detectSideEffects(source, PYTHON_SIDE_EFFECT_RULES),
    ...(moduleDoc === undefined ? {} : { moduleDoc }),
    ...(dunderAll.length === 0 ? {} : { explicitExports: [...new Set(dunderAll)].sort() }),
  }
}

/** Built-in Python language backend instance. */
export const pythonLanguageBackend: CanvasLanguageBackend = {
  id: 'python',
  extensions: PYTHON_EXTENSIONS,
  parse: parsePythonFile,
}
