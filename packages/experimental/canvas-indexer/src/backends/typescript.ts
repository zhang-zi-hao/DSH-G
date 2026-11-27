/**
 * TypeScript, TSX, JavaScript, and JSX static analyzer built on the TypeScript Compiler AST.
 *
 * Extracts exact declaration spans, import/re-export bindings, class heritage, methods, functions,
 * control-flow landmarks, statement spans, lexical shadowing-filtered calls, and `process.env` /
 * module-global shared-resource accesses.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/backends/typescript
 */

import ts from 'typescript'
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
import { detectSideEffects, extractLeadingModuleComment, type SideEffectRule } from '../scanner.ts'

const TS_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'] as const

const TS_SIDE_EFFECT_RULES: readonly SideEffectRule[] = [
  { category: 'fs', pattern: /\b(?:node:fs|fs\/promises|readFileSync|writeFileSync|mkdirSync|createReadStream|ctx\.fs)\b/u },
  { category: 'network', pattern: /\b(?:fetch|node:http|node:https|WebSocket|undici|axios)\b/u },
  { category: 'process', pattern: /\b(?:node:child_process|spawnSync|execFile|ctx\.subprocess|ctx\.shell)\b/u },
  { category: 'db', pattern: /\b(?:node:sqlite|DatabaseSync|prisma|drizzle|knex)\b/u },
  { category: 'env', pattern: /\bprocess\.env\b/u },
  { category: 'random', pattern: /\b(?:Math\.random|randomUUID|randomBytes)\b/u },
  { category: 'logging', pattern: /\b(?:console\.(?:log|warn|error|info)|ctx\.logger)\b/u },
]

function scriptKindForPath(relPath: string): { kind: ts.ScriptKind; language: 'typescript' | 'javascript' } {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.tsx')) return { kind: ts.ScriptKind.TSX, language: 'typescript' }
  if (lower.endsWith('.jsx')) return { kind: ts.ScriptKind.JSX, language: 'javascript' }
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return { kind: ts.ScriptKind.JS, language: 'javascript' }
  }
  return { kind: ts.ScriptKind.TS, language: 'typescript' }
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword) ?? false)
}

function firstJsDocSummary(node: ts.Node, source: string): string | undefined {
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []
  for (let idx = ranges.length - 1; idx >= 0; idx -= 1) {
    const range = defined(ranges[idx])
    const raw = source.slice(range.pos, range.end).trim()
    if (!raw.startsWith('/**')) continue
    const lines = raw
      .replace(/^\/\*\*+/u, '')
      .replace(/\*+\/$/u, '')
      .split(/\r?\n/u)
      .map(line => line.replace(/^\s*\*\s?/u, '').trim())
      .filter(line => line.length > 0 && !line.startsWith('@'))
    if (lines[0] !== undefined) return compactSingleLine(lines[0], 140)
  }
  return undefined
}

function headerSliceSignature(node: ts.Node, sf: ts.SourceFile, body: ts.Node | undefined): string {
  const start = node.getStart(sf)
  const end = body !== undefined ? body.getStart(sf) : node.getEnd()
  const raw = sf.text.slice(start, end).replace(/\{\s*$/u, '').replace(/=>\s*$/u, '').trim()
  return compactSingleLine(raw, 160)
}

interface BodyScanState {
  readonly sf: ts.SourceFile
  readonly moduleGlobals: ReadonlySet<string>
  readonly locals: Set<string>
  readonly outlineItems: ParsedOutlineItem[]
  readonly calls: ParsedCallSite[]
  readonly sharedAccesses: Map<string, ParsedSharedAccess>
}

function recordSharedAccess(
  map: Map<string, ParsedSharedAccess>,
  access: ParsedSharedAccess,
): void {
  const existing = map.get(access.key)
  if (existing === undefined || (existing.role === 'read' && access.role === 'write')) {
    map.set(access.key, access)
  }
}

function isWriteTarget(node: ts.Node): boolean {
  const parent = node.parent
  if (ts.isBinaryExpression(parent)) {
    return parent.left === node
      && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  }
  return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent))
    && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
}

function collectBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const elem of name.elements) {
    if (!ts.isOmittedExpression(elem)) collectBindingIdentifiers(elem.name, out)
  }
}

function scanAstSubtree(node: ts.Node, state: BodyScanState, relPath: string): void {
  if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
    collectBindingIdentifiers(node.name, state.locals)
  }

  if (
    ts.isIfStatement(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
    || ts.isSwitchStatement(node)
    || ts.isTryStatement(node)
    || ts.isReturnStatement(node)
    || ts.isThrowStatement(node)
  ) {
    const start = node.getStart(state.sf)
    const line = lineOf(state.sf, start)
    const firstLine = state.sf.text.slice(start, state.sf.text.indexOf('\n', start) === -1 ? node.getEnd() : state.sf.text.indexOf('\n', start))
    state.outlineItems.push({
      line,
      text: compactSingleLine(firstLine.replace(/\{\s*$/u, ''), 96),
    })
  }

  if (ts.isCallExpression(node)) {
    const expr = node.expression
    if (ts.isIdentifier(expr)) {
      if (!state.locals.has(expr.text)) {
        const pos = state.sf.getLineAndCharacterOfPosition(expr.getStart(state.sf))
        state.calls.push({ callee: expr.text, line: pos.line + 1, character: pos.character + 1 })
      }
    } else if (ts.isPropertyAccessExpression(expr)) {
      const pos = state.sf.getLineAndCharacterOfPosition(expr.name.getStart(state.sf))
      const recv = ts.isIdentifier(expr.expression)
        ? expr.expression.text
        : expr.expression.kind === ts.SyntaxKind.ThisKeyword
          ? 'this'
          : undefined
      state.calls.push({
        callee: expr.name.text,
        line: pos.line + 1,
        character: pos.character + 1,
        ...(recv === undefined ? {} : { receiver: recv }),
      })
    }
  }

  if (
    ts.isPropertyAccessExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === 'process'
    && node.expression.name.text === 'env'
  ) {
    const envVar = node.name.text
    recordSharedAccess(state.sharedAccesses, {
      key: `env:${envVar}`,
      label: envVar,
      resource: 'env',
      role: isWriteTarget(node) ? 'write' : 'read',
    })
  } else if (
    ts.isIdentifier(node)
    && state.moduleGlobals.has(node.text)
    && !state.locals.has(node.text)
  ) {
    const parent = node.parent
    const isPropertyName = ts.isPropertyAccessExpression(parent) && parent.name === node
    if (!isPropertyName && !ts.isTypeNode(parent)) {
      const mutatingMethod = ts.isPropertyAccessExpression(parent)
        && parent.expression === node
        && /^(?:set|add|delete|clear|push|pop|splice|unshift|shift)$/u.test(parent.name.text)
      recordSharedAccess(state.sharedAccesses, {
        key: `global:${relPath}#${node.text}`,
        label: `${relPath}#${node.text}`,
        resource: 'global',
        role: isWriteTarget(node) || mutatingMethod ? 'write' : 'read',
      })
    }
  }

  ts.forEachChild(node, (child) => {
    // Nested function or class declarations are indexed as separate symbols when top-level/member.
    if (ts.isClassDeclaration(child) || ts.isFunctionDeclaration(child)) return
    scanAstSubtree(child, state, relPath)
  })
}

function buildFunctionSymbol(
  relPath: string,
  sf: ts.SourceFile,
  source: string,
  node: ts.Node,
  name: string,
  qualname: string,
  parentQualname: string | null,
  exported: boolean,
  params: readonly ts.ParameterDeclaration[],
  body: ts.Node | undefined,
  moduleGlobals: ReadonlySet<string>,
): ParsedSymbol {
  const locals = new Set<string>()
  for (const param of params) collectBindingIdentifiers(param.name, locals)
  const state: BodyScanState = {
    sf,
    moduleGlobals,
    locals,
    outlineItems: [],
    calls: [],
    sharedAccesses: new Map(),
  }
  if (body !== undefined) scanAstSubtree(body, state, relPath)

  const statementSpans: Array<readonly [number, number]> = []
  if (body !== undefined && ts.isBlock(body)) {
    for (const stmt of body.statements) {
      statementSpans.push([lineOf(sf, stmt.getStart(sf)), lineOf(sf, stmt.getEnd())])
    }
  }

  const doc = firstJsDocSummary(node, source)
  return {
    qualname,
    name,
    kind: 'function',
    parentQualname,
    startLine: lineOf(sf, node.getStart(sf)),
    endLine: lineOf(sf, node.getEnd()),
    signature: headerSliceSignature(node, sf, body),
    exported,
    bases: [],
    outlineItems: state.outlineItems,
    statementSpans,
    calls: state.calls,
    sharedAccesses: [...state.sharedAccesses.values()],
    ...(doc === undefined ? {} : { doc }),
  }
}

/**
 * Parse a TypeScript, TSX, JavaScript, or JSX file into {@link FileFacts}.
 * @param relPath - workspace-relative POSIX file path.
 * @param source - UTF-8 source text.
 * @returns language-neutral extracted file facts.
 */
export function parseTypeScriptFile(relPath: string, source: string): FileFacts {
  const { kind, language } = scriptKindForPath(relPath)
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, kind)
  const rawLines = splitSourceLines(source)
  const imports: ParsedImport[] = []
  const explicitExports = new Set<string>()
  const moduleGlobals = new Set<string>()
  const symbols: ParsedSymbol[] = []
  const moduleCalls: ParsedCallSite[] = []

  // Pass 1: discover imports, explicit exports, and module-level mutable/shared variables.
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const specifier = stmt.moduleSpecifier.text
      const clause = stmt.importClause
      if (clause === undefined) {
        imports.push({ specifier })
      } else {
        if (clause.name !== undefined) {
          imports.push({ specifier, importedName: 'default', localName: clause.name.text })
        }
        const bindings = clause.namedBindings
        if (bindings !== undefined) {
          if (ts.isNamespaceImport(bindings)) {
            imports.push({ specifier, importedName: '*', localName: bindings.name.text })
          } else {
            for (const elem of bindings.elements) {
              imports.push({
                specifier,
                importedName: (elem.propertyName ?? elem.name).text,
                localName: elem.name.text,
              })
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      const specifier = stmt.moduleSpecifier !== undefined && ts.isStringLiteralLike(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined
      if (stmt.exportClause === undefined && specifier !== undefined) {
        imports.push({ specifier, importedName: '*', isReExport: true })
      } else if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const elem of stmt.exportClause.elements) {
          const exportedName = elem.name.text
          explicitExports.add(exportedName)
          if (specifier !== undefined) {
            imports.push({
              specifier,
              importedName: (elem.propertyName ?? elem.name).text,
              localName: exportedName,
              isReExport: true,
            })
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      const isMutable = (stmt.declarationList.flags & ts.NodeFlags.Const) === 0
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue
        if (decl.initializer !== undefined && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          continue
        }
        const isSharedCollection = decl.initializer !== undefined && ts.isNewExpression(decl.initializer)
        if (isMutable || isSharedCollection) {
          moduleGlobals.add(decl.name.text)
        }
        if (hasExportModifier(stmt)) explicitExports.add(decl.name.text)
      }
    }
  }

  const pushContainerSymbol = (
    decl: ts.ClassDeclaration | ts.InterfaceDeclaration,
    typeName: string,
    exported: boolean,
  ): void => {
    const bases = (decl.heritageClauses ?? []).flatMap(clause =>
      clause.types.map(expr => expr.expression.getText(sf)))
    const firstBrace = sf.text.indexOf('{', decl.getStart(sf))
    const doc = firstJsDocSummary(decl, source)
    symbols.push({
      qualname: typeName,
      name: typeName,
      kind: 'class',
      parentQualname: null,
      startLine: lineOf(sf, decl.getStart(sf)),
      endLine: lineOf(sf, decl.getEnd()),
      signature: compactSingleLine(sf.text.slice(decl.getStart(sf), firstBrace), 160),
      exported,
      bases,
      outlineItems: [],
      statementSpans: [],
      calls: [],
      sharedAccesses: [],
      ...(doc === undefined ? {} : { doc }),
    })
  }

  // Pass 2: extract classes, interfaces, methods, functions, and top-level calls.
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      const className = stmt.name.text
      const exported = hasExportModifier(stmt) || explicitExports.has(className)
      if (exported) explicitExports.add(className)
      pushContainerSymbol(stmt, className, exported)

      for (const member of stmt.members) {
        if (
          ts.isMethodDeclaration(member)
          || ts.isGetAccessorDeclaration(member)
          || ts.isSetAccessorDeclaration(member)
        ) {
          const methodName = member.name.getText(sf)
          symbols.push(buildFunctionSymbol(
            relPath,
            sf,
            source,
            member,
            methodName,
            `${className}.${methodName}`,
            className,
            exported,
            member.parameters,
            member.body,
            moduleGlobals,
          ))
        } else if (ts.isConstructorDeclaration(member)) {
          symbols.push(buildFunctionSymbol(
            relPath,
            sf,
            source,
            member,
            'constructor',
            `${className}.constructor`,
            className,
            exported,
            member.parameters,
            member.body,
            moduleGlobals,
          ))
        }
      }
    } else if (ts.isInterfaceDeclaration(stmt) && hasExportModifier(stmt)) {
      const ifaceName = stmt.name.text
      explicitExports.add(ifaceName)
      pushContainerSymbol(stmt, ifaceName, true)
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      const fnName = stmt.name.text
      const exported = hasExportModifier(stmt) || explicitExports.has(fnName)
      if (exported) explicitExports.add(fnName)
      symbols.push(buildFunctionSymbol(
        relPath,
        sf,
        source,
        stmt,
        fnName,
        fnName,
        null,
        exported,
        stmt.parameters,
        stmt.body,
        moduleGlobals,
      ))
    } else if (ts.isVariableStatement(stmt)) {
      const exportedStmt = hasExportModifier(stmt)
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name)
          && decl.initializer !== undefined
          && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          const fnName = decl.name.text
          const exported = exportedStmt || explicitExports.has(fnName)
          if (exported) explicitExports.add(fnName)
          symbols.push(buildFunctionSymbol(
            relPath,
            sf,
            source,
            stmt,
            fnName,
            fnName,
            null,
            exported,
            decl.initializer.parameters,
            decl.initializer.body,
            moduleGlobals,
          ))
        }
      }
    } else if (ts.isExpressionStatement(stmt)) {
      const state: BodyScanState = {
        sf,
        moduleGlobals,
        locals: new Set(),
        outlineItems: [],
        calls: [],
        sharedAccesses: new Map(),
      }
      scanAstSubtree(stmt, state, relPath)
      moduleCalls.push(...state.calls)
    }
  }

  const moduleDoc = extractLeadingModuleComment(rawLines)
  return {
    path: relPath,
    language,
    totalLines: rawLines.length,
    contentHash: shortHash(source),
    imports,
    symbols,
    moduleCalls,
    moduleGlobals: [...moduleGlobals].sort(),
    sideEffects: detectSideEffects(source, TS_SIDE_EFFECT_RULES),
    ...(moduleDoc === undefined ? {} : { moduleDoc }),
    ...(explicitExports.size === 0 ? {} : { explicitExports: [...explicitExports].sort() }),
  }
}

/** Built-in TypeScript and JavaScript language backend instance. */
export const typescriptLanguageBackend: CanvasLanguageBackend = {
  id: 'typescript',
  extensions: TS_EXTENSIONS,
  parse: parseTypeScriptFile,
}
