/**
 * Deterministic multi-resolution graph compiler from per-file {@link FileFacts}.
 *
 * Implements directory/package-primary block partitioning with seeded clustering for oversized
 * directories (C5), reversible `members` hierarchies (C4), cross-module import/star-export/call
 * resolution, ETM `CanvasBlockContract` extraction, ILM `boundarySymbols`, hyperedges, and
 * bottom-up Merkle `subtreeHash` computation with `~stale` summary tracking (C3).
 *
 * @module @deepseek-ai/dsh-canvas-indexer/graph-builder
 */

import { posix } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  CanvasBlockContract,
  CanvasBlockLink,
  CanvasEdge,
  CanvasEdgeType,
  CanvasHyperedge,
  CanvasHyperedgeId,
  CanvasHyperedgeMember,
  CanvasNode,
  CanvasNodeId,
} from '@deepseek-ai/dsh-canvas'
import {
  compactSingleLine,
  defined,
  estimateTokens,
  shortHash,
  splitSymbolSegments,
  type FileFacts,
  type ParsedCallSite,
  type ParsedSymbol,
} from './facts.ts'

/**Deterministic block-partitioning and function-segmentation parameters. */
export interface GraphBuildOptions {
  /** Minimum symbol count for a directory to stand as its own block before merging upward. */
  readonly minBlockSymbols: number
  /** Symbol threshold above which a directory block is split into deterministic sub-clusters. */
  readonly clusterThreshold: number
  /** Fixed integer seed for deterministic sub-cluster initialization. */
  readonly clusterSeed: number
  /** Function line-count threshold above which `seg:*@k` child nodes are emitted. */
  readonly segmentFunctionOverLines: number
  /** Known subpackage directory prefixes (`packages/core/agent`, `apps/cli`). */
  readonly packageRoots: readonly string[]
  /** Previous `modulePath -> blockId` mapping preserved during incremental updates unless `repartition` is true. */
  readonly priorModuleBlocks?: ReadonlyMap<string, string>
  /** Persisted `nodeId -> { summary, summaryBasis }` entries retained across rebuilds. */
  readonly existingSummaries?: ReadonlyMap<string, { readonly summary: string; readonly summaryBasis: string }>
  /** Extra resolved call edges supplied by optional `ctx.lsp` queries (`fromNodeId -> toNodeId`). */
  readonly lspEdges?: readonly { readonly from: CanvasNodeId; readonly to: CanvasNodeId }[]
}

/** Complete compiled multi-resolution workspace graph ready for SQLite persistence. */
export interface CompiledCanvasGraph {
  /** All L0–L3 nodes keyed by `CanvasNodeId`. */
  readonly nodes: ReadonlyMap<CanvasNodeId, CanvasNode>
  /** Deduplicated weighted directed edges. */
  readonly edges: readonly CanvasEdge[]
  /** Cross-block aggregated nets with boundary symbol witnesses. */
  readonly blockLinks: readonly CanvasBlockLink[]
  /** Shared-resource hyperedges connecting at least two distinct symbols. */
  readonly hyperedges: readonly CanvasHyperedge[]
  /** Effective `modulePath -> blockId` assignment recorded for future incremental updates. */
  readonly moduleBlocks: ReadonlyMap<string, string>
}

function nodeId(raw: string): CanvasNodeId {
  return brandString<CanvasNodeId>(raw)
}

function hyperedgeId(raw: string): CanvasHyperedgeId {
  return brandString<CanvasHyperedgeId>(raw)
}

function candidateBlockKey(filePath: string, sortedPackageRoots: readonly string[]): string {
  for (const pkgRoot of sortedPackageRoots) {
    if (filePath === pkgRoot || filePath.startsWith(`${pkgRoot}/`)) {
      return pkgRoot.replaceAll('/', '.')
    }
  }
  const dir = posix.dirname(filePath)
  if (dir === '.' || dir === '') return 'root'
  const stripped = dir.replace(/(?:^|\/)src(?:\/|$)/u, '/').replace(/^\/+|\/+$/gu, '')
  const effective = stripped.length === 0 ? dir : stripped
  return effective.replaceAll('/', '.')
}

function parentBlockKey(key: string): string | null {
  const dot = key.lastIndexOf('.')
  return dot <= 0 ? null : key.slice(0, dot)
}

function deterministicSplitBlock(
  baseBlockId: string,
  files: readonly FileFacts[],
  targetSize: number,
  seed: number,
): Map<string, string> {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path))
  const bucketCount = Math.max(2, Math.ceil(
    sorted.reduce((sum, f) => sum + Math.max(1, f.symbols.length), 0) / Math.max(1, targetSize),
  ))
  // Deterministic seeded label initialization + 3 rounds of import-affinity refinement.
  const labels = new Map<string, number>()
  const pathSet = new Set(sorted.map(f => f.path))
  for (let i = 0; i < sorted.length; i += 1) {
    const file = defined(sorted[i])
    const hashNum = Number.parseInt(shortHash(`${String(seed)}:${file.path}`).slice(0, 8), 16)
    labels.set(file.path, (i + (hashNum % 3)) % bucketCount)
  }

  for (let iter = 0; iter < 3; iter += 1) {
    const counts = new Array<number>(bucketCount).fill(0)
    for (const file of sorted) {
      const b = defined(labels.get(file.path))
      counts[b] = defined(counts[b]) + Math.max(1, file.symbols.length)
    }
    for (const file of sorted) {
      const votes = new Map<number, number>()
      for (const imp of file.imports) {
        const resolved = resolveRelativeCandidate(file.path, imp.specifier, pathSet)
        if (resolved !== undefined) {
          const neighborBucket = defined(labels.get(resolved))
          votes.set(neighborBucket, (votes.get(neighborBucket) ?? 0) + 2)
        }
      }
      let bestBucket = defined(labels.get(file.path))
      let bestScore = votes.get(bestBucket) ?? 0
      for (const [bucket, score] of votes) {
        if (score > bestScore && defined(counts[bucket]) <= targetSize * 1.25) {
          bestScore = score
          bestBucket = bucket
        }
      }
      labels.set(file.path, bestBucket)
    }
  }

  // Renumber non-empty buckets in lexical order of their earliest file path so `~1`, `~2` are canonical.
  const bucketOrder = new Map<number, number>()
  let nextIndex = 1
  const out = new Map<string, string>()
  for (const file of sorted) {
    const rawBucket = defined(labels.get(file.path))
    let canonical = bucketOrder.get(rawBucket)
    if (canonical === undefined) {
      canonical = nextIndex
      nextIndex += 1
      bucketOrder.set(rawBucket, canonical)
    }
    out.set(file.path, `${baseBlockId}~${String(canonical)}`)
  }
  return out
}

/**
 * Partition files into stable `blk:*` identifiers.
 */
function partitionFiles(
  files: readonly FileFacts[],
  options: GraphBuildOptions,
): Map<string, string> {
  const sortedPkgRoots = [...options.packageRoots].sort((a, b) => b.length - a.length)
  const rawGroups = new Map<string, FileFacts[]>()
  const preserved = new Map<string, string>()

  const dirFallbackBlock = new Map<string, string>()
  if (options.priorModuleBlocks !== undefined) {
    for (const [modPath, blk] of options.priorModuleBlocks) {
      dirFallbackBlock.set(posix.dirname(modPath), blk)
    }
  }

  for (const file of files) {
    const prior = options.priorModuleBlocks?.get(file.path)
      ?? dirFallbackBlock.get(posix.dirname(file.path))
    if (prior !== undefined) {
      preserved.set(file.path, prior)
      continue
    }
    const key = candidateBlockKey(file.path, sortedPkgRoots)
    const list = rawGroups.get(key)
    if (list === undefined) rawGroups.set(key, [file])
    else list.push(file)
  }

  // Merge small groups (< minBlockSymbols) upward into parent keys when other groups exist.
  let keys = [...rawGroups.keys()].sort((a, b) => b.split('.').length - a.split('.').length || a.localeCompare(b))
  for (const key of keys) {
    if (rawGroups.size <= 1 && preserved.size === 0) break
    const members = defined(rawGroups.get(key))
    const symbolCount = members.reduce((sum, f) => sum + Math.max(1, f.symbols.length), 0)
    if (symbolCount >= options.minBlockSymbols) continue
    const parent = parentBlockKey(key) ?? 'root'
    if (parent === key) continue
    rawGroups.delete(key)
    const target = rawGroups.get(parent)
    if (target === undefined) rawGroups.set(parent, members)
    else target.push(...members)
  }

  keys = [...rawGroups.keys()].sort()
  const result = new Map<string, string>(preserved)
  for (const key of keys) {
    const members = defined(rawGroups.get(key))
    const baseBlockId = `blk:${key}`
    const totalSymbols = members.reduce((sum, f) => sum + Math.max(1, f.symbols.length), 0)
    if (totalSymbols > options.clusterThreshold && members.length > 1) {
      const split = deterministicSplitBlock(
        baseBlockId,
        members,
        Math.max(options.minBlockSymbols * 4, Math.floor(options.clusterThreshold / 2)),
        options.clusterSeed,
      )
      for (const [filePath, subBlk] of split) result.set(filePath, subBlk)
    } else {
      for (const file of members) result.set(file.path, baseBlockId)
    }
  }

  return result
}

function resolveRelativeCandidate(
  importerPath: string,
  specifier: string,
  knownPaths: ReadonlySet<string>,
): string | undefined {
  const importerDir = posix.dirname(importerPath)
  const candidates: string[] = []

  if (specifier.startsWith('.')) {
    // Handle Python leading-dot relative imports (`from .foo import bar`, `from ..pkg import x`).
    const dotMatch = /^(\.+)([A-Za-z0-9_.]*)$/u.exec(specifier)
    if (importerPath.endsWith('.py') && dotMatch !== null) {
      const dots = defined(dotMatch[1]).length
      const rest = defined(dotMatch[2]).replaceAll('.', '/')
      let baseDir = importerDir
      for (let i = 1; i < dots; i += 1) baseDir = posix.dirname(baseDir)
      const joined = rest.length > 0 ? posix.normalize(posix.join(baseDir, rest)) : baseDir
      candidates.push(`${joined}.py`, `${joined}.pyi`, posix.join(joined, '__init__.py'))
    } else {
      const normalized = posix.normalize(posix.join(importerDir, specifier))
      const strippedExt = normalized.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/u, '')
      candidates.push(
        normalized,
        `${strippedExt}.ts`,
        `${strippedExt}.tsx`,
        `${strippedExt}.js`,
        `${strippedExt}.jsx`,
        posix.join(strippedExt, 'index.ts'),
        posix.join(strippedExt, 'index.tsx'),
        posix.join(strippedExt, 'index.js'),
      )
    }
  } else if (specifier.includes('::')) {
    // Rust `self::foo`, `super::foo`, `crate::a::b`.
    const rustCleaned = specifier
      .replace(/^crate::/u, 'src/')
      .replace(/^self::/u, `${importerDir}/`)
      .replace(/^super::/u, `${posix.dirname(importerDir)}/`)
      .replaceAll('::', '/')
    const norm = posix.normalize(rustCleaned)
    candidates.push(`${norm}.rs`, posix.join(norm, 'mod.rs'), posix.join(norm, 'lib.rs'))
  } else {
    // Dotted Python module (`pkg.sub.mod`), C/C++ `#include "dir/header.h"`, or Go package suffix.
    const slashForm = specifier.includes('/') ? specifier : specifier.replaceAll('.', '/')
    candidates.push(
      specifier,
      posix.normalize(posix.join(importerDir, specifier)),
      `${slashForm}.py`,
      posix.join(slashForm, '__init__.py'),
      `${slashForm}.ts`,
      posix.join(slashForm, 'index.ts'),
    )
    // Match Go package imports (`module/path/pkg/sub`) or workspace subpaths by directory suffix.
    for (const known of knownPaths) {
      const knownDir = posix.dirname(known)
      if (known.endsWith(`/${specifier}`) || (knownDir !== '.' && (knownDir.endsWith(specifier) || specifier.endsWith(`/${knownDir}`)))) {
        candidates.push(known)
        break
      }
    }
  }

  return candidates.find(c => knownPaths.has(c))
}

function isExternalPackageSpecifier(specifier: string): boolean {
  return !specifier.startsWith('.')
    && !specifier.startsWith('/')
    && !specifier.startsWith('self::')
    && !specifier.startsWith('super::')
    && !specifier.startsWith('crate::')
    && !/\.(?:h|hh|hpp|hxx|c|cc|cpp)$/iu.test(specifier)
}

function normalizeExternalPackageName(specifier: string): string {
  if (specifier.startsWith('node:')) return specifier
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier
  }
  if (specifier.includes('::')) return defined(specifier.split('::')[0])
  if (specifier.includes('/')) return specifier.split('/').slice(0, 2).join('/')
  return defined(specifier.split('.')[0])
}

function formatModuleSkeleton(file: FileFacts): string {
  const headerDoc = file.moduleDoc !== undefined ? ` — ${file.moduleDoc}` : ''
  const lines = [`# ${file.path} [${String(file.totalLines)} lines]${headerDoc}`]
  const importedSpecs = [...new Set(file.imports.map(i => i.specifier))].slice(0, 10)
  if (importedSpecs.length > 0) {
    lines.push(`imports: ${importedSpecs.join(', ')}`)
  }
  for (const sym of file.symbols) {
    const indent = sym.parentQualname === null ? '' : '  '
    const spanLen = sym.endLine - sym.startLine + 1
    const docPart = sym.doc !== undefined ? ` — ${sym.doc}` : ''
    lines.push(`${indent}L${String(sym.startLine)} ${sym.signature} [${String(spanLen)} lines]${docPart}`)
  }
  return lines.join('\n')
}

function formatSymbolOutline(sym: ParsedSymbol, childMethods: readonly ParsedSymbol[], segmentCount: number): string {
  const spanLen = sym.endLine - sym.startLine + 1
  const docPart = sym.doc !== undefined ? ` — ${sym.doc}` : ''
  const lines = [`L${String(sym.startLine)} ${sym.signature} [${String(spanLen)} lines]${docPart}`]
  if (sym.kind === 'class') {
    for (const method of childMethods) {
      const methodDoc = method.doc !== undefined ? ` — ${method.doc}` : ''
      lines.push(`  L${String(method.startLine)} ${method.signature}${methodDoc}`)
    }
  } else {
    for (const item of sym.outlineItems.slice(0, 24)) {
      lines.push(`  L${String(item.line)} ${item.text}`)
    }
    if (segmentCount > 0) {
      lines.push(`  [segmented into ${String(segmentCount)} segments: @1..@${String(segmentCount)}]`)
    }
  }
  return lines.join('\n')
}

/**
 * Compile extracted {@link FileFacts} across all indexed workspace files into a {@link CompiledCanvasGraph}.
 * @param files - extracted file facts for the workspace.
 * @param options - partitioning, segmentation, prior assignments, and persisted summaries.
 * @returns complete compiled graph.
 */
export function buildCanvasGraph(
  files: readonly FileFacts[],
  options: GraphBuildOptions,
): CompiledCanvasGraph {
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path))
  const knownPaths = new Set(sortedFiles.map(f => f.path))
  const fileByPath = new Map(sortedFiles.map(f => [f.path, f]))
  const moduleBlocks = partitionFiles(sortedFiles, options)

  // Build per-module direct symbol table + star-reexport table (`modPath -> symbolName -> symNodeId`).
  const directSymbolsByMod = new Map<string, Map<string, CanvasNodeId>>()
  const exportedSymbolsByMod = new Map<string, Map<string, CanvasNodeId>>()
  for (const file of sortedFiles) {
    const direct = new Map<string, CanvasNodeId>()
    const exported = new Map<string, CanvasNodeId>()
    for (const sym of file.symbols) {
      const id = nodeId(`sym:${file.path}#${sym.qualname}`)
      direct.set(sym.qualname, id)
      if (sym.parentQualname === null) {
        direct.set(sym.name, id)
        if (sym.exported) exported.set(sym.name, id)
      }
    }
    directSymbolsByMod.set(file.path, direct)
    exportedSymbolsByMod.set(file.path, exported)
  }

  // Propagate `from x import *` / `export * from` chains up to 4 hops without cycles.
  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false
    for (const file of sortedFiles) {
      const ownExports = defined(exportedSymbolsByMod.get(file.path))
      const explicitAllow = file.explicitExports !== undefined ? new Set(file.explicitExports) : null
      for (const imp of file.imports) {
        if (imp.importedName !== '*' || imp.localName !== undefined) continue
        const targetPath = resolveRelativeCandidate(file.path, imp.specifier, knownPaths)
        if (targetPath === undefined) continue
        const targetExports = defined(exportedSymbolsByMod.get(targetPath))
        for (const [symName, targetSymId] of targetExports) {
          if (explicitAllow !== null && !explicitAllow.has(symName) && imp.isReExport !== true) continue
          if (!ownExports.has(symName)) {
            ownExports.set(symName, targetSymId)
            changed = true
          }
        }
      }
    }
    if (!changed) break
  }

  // Per-file resolved import bindings: `localName -> target SymId | ModPath`.
  const fileBindings = new Map<string, Map<string, { symId?: CanvasNodeId; modPath: string }>>()
  const edgeWeights = new Map<string, { from: CanvasNodeId; to: CanvasNodeId; type: CanvasEdgeType; weight: number }>()
  const recordEdge = (from: CanvasNodeId, to: CanvasNodeId, type: CanvasEdgeType, weight = 1): void => {
    if (from === to) return
    const key = `${from}\0${to}\0${type}`
    const prev = edgeWeights.get(key)
    if (prev === undefined) edgeWeights.set(key, { from, to, type, weight })
    else prev.weight += weight
  }

  for (const file of sortedFiles) {
    const modId = nodeId(`mod:${file.path}`)
    const bindings = new Map<string, { symId?: CanvasNodeId; modPath: string }>()
    for (const imp of file.imports) {
      const targetPath = resolveRelativeCandidate(file.path, imp.specifier, knownPaths)
      if (targetPath === undefined) continue
      recordEdge(modId, nodeId(`mod:${targetPath}`), 'imports', 1)
      const targetExports = defined(exportedSymbolsByMod.get(targetPath))
      const targetDirect = defined(directSymbolsByMod.get(targetPath))
      if (imp.importedName === '*' && imp.localName !== undefined) {
        bindings.set(imp.localName, { modPath: targetPath })
      } else if (imp.importedName === '*') {
        for (const [symName, symId] of targetExports) {
          if (!bindings.has(symName)) bindings.set(symName, { symId, modPath: targetPath })
        }
      } else if (imp.importedName !== undefined) {
        const local = imp.localName ?? imp.importedName
        const symId = targetExports.get(imp.importedName) ?? targetDirect.get(imp.importedName)
        bindings.set(local, { modPath: targetPath, ...(symId === undefined ? {} : { symId }) })
      }
    }
    fileBindings.set(file.path, bindings)
  }

  const resolveSymbolRef = (
    filePath: string,
    enclosingClass: string | null,
    call: ParsedCallSite,
  ): CanvasNodeId | undefined => {
    const direct = defined(directSymbolsByMod.get(filePath))
    const bindings = defined(fileBindings.get(filePath))
    if (call.receiver !== undefined) {
      if ((call.receiver === 'this' || call.receiver === 'self' || call.receiver === 'cls') && enclosingClass !== null) {
        return direct.get(`${enclosingClass}.${call.callee}`)
      }
      // Check same-file class/type static method (`Class.method`).
      const localClassMethod = direct.get(`${call.receiver}.${call.callee}`)
      if (localClassMethod !== undefined) return localClassMethod
      // Check namespace import (`ns.fn`).
      const nsBinding = bindings.get(call.receiver)
      if (nsBinding !== undefined) {
        if (nsBinding.symId !== undefined) {
          // Imported class (`import { Foo } from './foo'; Foo.bar()`): check `Foo.bar` in target module.
          const targetDirect = defined(directSymbolsByMod.get(nsBinding.modPath))
          const targetQual = defined(nsBinding.symId.split('#')[1])
          return targetDirect.get(`${targetQual}.${call.callee}`)
        }
        return defined(exportedSymbolsByMod.get(nsBinding.modPath)).get(call.callee)
          ?? defined(directSymbolsByMod.get(nsBinding.modPath)).get(call.callee)
      }
      return undefined
    }
    return direct.get(call.callee) ?? bindings.get(call.callee)?.symId
  }

  const nodes = new Map<CanvasNodeId, CanvasNode>()
  const nodeOwnerBlock = new Map<CanvasNodeId, CanvasNodeId>()
  const hyperedgeMembers = new Map<string, { label: string; resource: CanvasHyperedge['resource']; roles: Map<CanvasNodeId, CanvasHyperedgeMember['role']> }>()

  // Build L3 segments & symbols, L2 modules, and record call/inherit/contains edges.
  const blockModules = new Map<string, CanvasNodeId[]>()
  for (const file of sortedFiles) {
    const blkRaw = defined(moduleBlocks.get(file.path))
    const blkId = nodeId(blkRaw)
    const modId = nodeId(`mod:${file.path}`)
    nodeOwnerBlock.set(modId, blkId)
    const modList = blockModules.get(blkRaw)
    if (modList === undefined) blockModules.set(blkRaw, [modId])
    else modList.push(modId)

    const methodsByClass = new Map<string, ParsedSymbol[]>()
    for (const sym of file.symbols) {
      if (sym.parentQualname !== null) {
        const list = methodsByClass.get(sym.parentQualname)
        if (list === undefined) methodsByClass.set(sym.parentQualname, [sym])
        else list.push(sym)
      }
    }

    const topLevelSymIds: CanvasNodeId[] = []
    for (const sym of file.symbols) {
      const symId = nodeId(`sym:${file.path}#${sym.qualname}`)
      nodeOwnerBlock.set(symId, blkId)
      const parentId = sym.parentQualname === null
        ? modId
        : nodeId(`sym:${file.path}#${sym.parentQualname}`)
      if (sym.parentQualname === null) topLevelSymIds.push(symId)

      const targetSegLines = Math.min(80, Math.max(15, Math.floor(options.segmentFunctionOverLines * 0.6)))
      const segments = splitSymbolSegments(sym, options.segmentFunctionOverLines, targetSegLines)
      const segIds: CanvasNodeId[] = []
      for (const seg of segments) {
        const segId = nodeId(`seg:${file.path}#${sym.qualname}@${String(seg.index)}`)
        segIds.push(segId)
        nodeOwnerBlock.set(segId, blkId)
        recordEdge(symId, segId, 'contains', 1)
        const segHash = shortHash(`${file.contentHash}:seg:${String(seg.index)}:${String(seg.startLine)}-${String(seg.endLine)}`)
        const l3Tokens = estimateTokens(seg.outline)
        const l4Tokens = Math.max(1, (seg.endLine - seg.startLine + 1) * 10)
        nodes.set(segId, {
          id: segId,
          kind: 'segment',
          level: 3,
          name: `${sym.qualname}@${String(seg.index)}`,
          parent: symId,
          members: [],
          span: { path: file.path, startLine: seg.startLine, endLine: seg.endLine },
          repr: { skeleton: `${sym.name}@${String(seg.index)} L${String(seg.startLine)}-${String(seg.endLine)}`, outline: seg.outline },
          tokens: { l3: l3Tokens, l4: l4Tokens },
          contentHash: segHash,
          subtreeHash: segHash,
          stale: false,
          language: file.language,
          notes: [],
        })
      }

      const childMethods = methodsByClass.get(sym.qualname) ?? []
      const memberIds = sym.kind === 'class'
        ? childMethods.map(m => nodeId(`sym:${file.path}#${m.qualname}`))
        : segIds
      for (const childId of memberIds) {
        if (sym.kind === 'class') recordEdge(symId, childId, 'contains', 1)
      }

      // Resolve `inherits` edges for class bases.
      for (const rawBase of sym.bases) {
        const parts = rawBase.split(/\.|::/u)
        const targetSym = parts.length === 2
          ? resolveSymbolRef(file.path, null, { receiver: defined(parts[0]), callee: defined(parts[1]), line: sym.startLine })
          : resolveSymbolRef(file.path, null, { callee: defined(parts.at(-1)), line: sym.startLine })
        if (targetSym !== undefined) recordEdge(symId, targetSym, 'inherits', 1)
      }

      // Resolve `calls` edges inside symbol body.
      const enclosingClass = sym.kind === 'class' ? sym.qualname : sym.parentQualname
      for (const call of sym.calls) {
        const targetSym = resolveSymbolRef(file.path, enclosingClass, call)
        if (targetSym !== undefined) recordEdge(symId, targetSym, 'calls', 1)
      }

      // Record shared-resource hyperedge memberships (already deduplicated per symbol by each backend).
      for (const access of sym.sharedAccesses) {
        let entry = hyperedgeMembers.get(access.key)
        if (entry === undefined) {
          entry = { label: access.label, resource: access.resource, roles: new Map() }
          hyperedgeMembers.set(access.key, entry)
        }
        entry.roles.set(symId, access.role)
      }

      const outline = formatSymbolOutline(sym, childMethods, segIds.length)
      const skeleton = `L${String(sym.startLine)} ${sym.signature}${sym.doc !== undefined ? ` — ${sym.doc}` : ''}`
      const ownHash = shortHash(`${file.contentHash}:${sym.qualname}:${String(sym.startLine)}-${String(sym.endLine)}:${sym.signature}`)
      const subtreeHash = memberIds.length === 0
        ? ownHash
        : shortHash(`${ownHash}:${memberIds.join(',')}`)
      nodes.set(symId, {
        id: symId,
        kind: sym.kind,
        level: 3,
        name: sym.qualname,
        parent: parentId,
        members: memberIds,
        span: { path: file.path, startLine: sym.startLine, endLine: sym.endLine },
        repr: { skeleton, outline },
        tokens: {
          l2: estimateTokens(skeleton),
          l3: estimateTokens(outline),
          l4: Math.max(1, (sym.endLine - sym.startLine + 1) * 10),
        },
        contentHash: ownHash,
        subtreeHash,
        stale: false,
        language: file.language,
        notes: [],
      })
    }

    for (const topSymId of topLevelSymIds) {
      recordEdge(modId, topSymId, 'contains', 1)
    }
    for (const modCall of file.moduleCalls) {
      const targetSym = resolveSymbolRef(file.path, null, modCall)
      if (targetSym !== undefined) recordEdge(modId, targetSym, 'calls', 1)
    }

    const modSkeleton = formatModuleSkeleton(file)
    const modSubtree = shortHash(
      `${file.contentHash}:${topLevelSymIds.map(id => defined(nodes.get(id)).subtreeHash).join(',')}`,
    )
    nodes.set(modId, {
      id: modId,
      kind: 'module',
      level: 2,
      name: file.path,
      parent: blkId,
      members: topLevelSymIds,
      span: { path: file.path, startLine: 1, endLine: Math.max(1, file.totalLines) },
      repr: {
        skeleton: modSkeleton,
        ...(file.moduleDoc === undefined ? {} : { summary: file.moduleDoc }),
      },
      tokens: {
        l2: estimateTokens(modSkeleton),
        l4: Math.max(1, file.totalLines * 10),
      },
      contentHash: file.contentHash,
      subtreeHash: modSubtree,
      stale: false,
      language: file.language,
      notes: [],
    })
  }

  for (const extra of options.lspEdges ?? []) {
    if (nodes.has(extra.from) && nodes.has(extra.to)) {
      recordEdge(extra.from, extra.to, 'calls', 1)
    }
  }

  const edges = [...edgeWeights.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type),
  )

  // Compute cross-block links, boundary symbols, and cross-block symbol in-degrees.
  const crossBlockLinks = new Map<string, {
    from: CanvasNodeId
    to: CanvasNodeId
    byType: Partial<Record<CanvasEdgeType, number>>
    witnesses: Array<readonly [CanvasNodeId, CanvasNodeId]>
  }>()
  const boundarySymbolsByBlock = new Map<CanvasNodeId, Set<CanvasNodeId>>()
  const crossBlockInWeight = new Map<CanvasNodeId, number>()
  const dependsOnByBlock = new Map<CanvasNodeId, Set<CanvasNodeId>>()
  const dependedByBlock = new Map<CanvasNodeId, Set<CanvasNodeId>>()

  for (const edge of edges) {
    if (edge.type === 'contains') continue
    const fromBlk = nodeOwnerBlock.get(edge.from)
    const toBlk = nodeOwnerBlock.get(edge.to)
    if (fromBlk === undefined || toBlk === undefined || fromBlk === toBlk) continue

    let deps = dependsOnByBlock.get(fromBlk)
    if (deps === undefined) {
      deps = new Set()
      dependsOnByBlock.set(fromBlk, deps)
    }
    deps.add(toBlk)

    let revDeps = dependedByBlock.get(toBlk)
    if (revDeps === undefined) {
      revDeps = new Set()
      dependedByBlock.set(toBlk, revDeps)
    }
    revDeps.add(fromBlk)

    const linkKey = `${fromBlk}\0${toBlk}`
    let link = crossBlockLinks.get(linkKey)
    if (link === undefined) {
      link = { from: fromBlk, to: toBlk, byType: {}, witnesses: [] }
      crossBlockLinks.set(linkKey, link)
    }
    link.byType[edge.type] = (link.byType[edge.type] ?? 0) + edge.weight
    if (link.witnesses.length < 16) {
      link.witnesses.push([edge.from, edge.to])
    }

    const fromNode = nodes.get(edge.from)
    if (fromNode !== undefined && (fromNode.kind === 'class' || fromNode.kind === 'function')) {
      let set = boundarySymbolsByBlock.get(fromBlk)
      if (set === undefined) {
        set = new Set()
        boundarySymbolsByBlock.set(fromBlk, set)
      }
      set.add(edge.from)
    }
    const toNode = nodes.get(edge.to)
    if (toNode !== undefined && (toNode.kind === 'class' || toNode.kind === 'function')) {
      let set = boundarySymbolsByBlock.get(toBlk)
      if (set === undefined) {
        set = new Set()
        boundarySymbolsByBlock.set(toBlk, set)
      }
      set.add(edge.to)
      crossBlockInWeight.set(edge.to, (crossBlockInWeight.get(edge.to) ?? 0) + edge.weight)
    }
  }

  // Build L1 `blk:*` nodes.
  const sortedBlockNames = [...blockModules.keys()].sort()
  const blockNodeIds: CanvasNodeId[] = []
  for (const blkRaw of sortedBlockNames) {
    const blkId = nodeId(blkRaw)
    blockNodeIds.push(blkId)
    const modIds = defined(blockModules.get(blkRaw)).sort()
    for (const modId of modIds) {
      recordEdge(blkId, modId, 'contains', 1)
    }

    const blockFiles = modIds.map(id => defined(fileByPath.get(id.slice('mod:'.length))))
    const sideEffects = [...new Set(blockFiles.flatMap(f => f.sideEffects))].sort()
    const externalPackages = [...new Set(
      blockFiles.flatMap(f => f.imports
        .map(i => i.specifier)
        .filter(isExternalPackageSpecifier)
        .map(normalizeExternalPackageName)),
    )].sort().slice(0, 12)

    // Rank candidate public API symbols by cross-block in-degree, then exported status, then name.
    const candidateApi: Array<{ id: CanvasNodeId; inWeight: number; exported: boolean }> = []
    for (const f of blockFiles) {
      for (const s of f.symbols) {
        if (s.parentQualname !== null) continue
        const sId = nodeId(`sym:${f.path}#${s.qualname}`)
        const inW = crossBlockInWeight.get(sId) ?? 0
        if (s.exported || inW > 0) {
          candidateApi.push({ id: sId, inWeight: inW, exported: s.exported })
        }
      }
    }
    candidateApi.sort((a, b) =>
      b.inWeight - a.inWeight
      || Number(b.exported) - Number(a.exported)
      || a.id.localeCompare(b.id))
    const publicApi = candidateApi.slice(0, 8).map(c => c.id)

    const boundarySymbols = [...(boundarySymbolsByBlock.get(blkId) ?? [])].sort()
    const dependsOn = [...(dependsOnByBlock.get(blkId) ?? [])].sort()
    const dependedBy = [...(dependedByBlock.get(blkId) ?? [])].sort()

    const docCandidates = blockFiles
      .map(f => f.moduleDoc)
      .filter((d): d is string => d !== undefined && d.length > 0)
    const persistedSummary = options.existingSummaries?.get(blkId)
    const staticResponsibility = blkRaw.includes('~') && docCandidates[0] === undefined
      ? `${blkRaw.slice('blk:'.length)} cluster (${String(modIds.length)} modules; pending LLM contract summary)`
      : (docCandidates[0] ?? `${blkRaw.slice('blk:'.length)} (${String(modIds.length)} module${modIds.length === 1 ? '' : 's'})`)

    const contract: CanvasBlockContract = {
      responsibility: persistedSummary?.summary ?? staticResponsibility,
      publicApi,
      sideEffects,
      dependsOn,
      dependedBy,
      externalPackages,
      invariants: [],
      boundarySymbols,
    }

    const contentHash = shortHash(`${blkRaw}:${modIds.join(',')}`)
    const subtreeHash = shortHash(
      `${contentHash}:${modIds.map(m => defined(nodes.get(m)).subtreeHash).join(',')}`,
    )
    const stale = persistedSummary !== undefined && persistedSummary.summaryBasis !== subtreeHash
    const contractLine = compactSingleLine(
      `[${blkId}] ${contract.responsibility} | api: ${publicApi.map(id => id.slice(id.indexOf('#') + 1)).join(', ') || '-'} | deps: ${dependsOn.join(', ') || '-'}`,
      220,
    )

    nodes.set(blkId, {
      id: blkId,
      kind: 'block',
      level: 1,
      name: blkRaw.slice('blk:'.length),
      parent: nodeId('sys:'),
      members: modIds,
      repr: {
        contract,
        skeleton: contractLine,
        ...(persistedSummary === undefined ? {} : { summary: persistedSummary.summary }),
      },
      tokens: { l1: estimateTokens(contractLine) },
      contentHash,
      subtreeHash,
      stale,
      notes: [],
      ...(persistedSummary === undefined ? {} : { summaryBasis: persistedSummary.summaryBasis }),
    })
  }

  // Finalize `contains` edges from `sys:` -> `blk:*` and build `sys:` root node.
  const sysId = nodeId('sys:')
  for (const blkId of blockNodeIds) {
    recordEdge(sysId, blkId, 'contains', 1)
  }
  const allEdges = [...edgeWeights.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type),
  )

  const sysContentHash = shortHash(`sys:${blockNodeIds.join(',')}`)
  const sysSubtreeHash = shortHash(
    `${sysContentHash}:${blockNodeIds.map(b => defined(nodes.get(b)).subtreeHash).join(',')}`,
  )
  const sysPersisted = options.existingSummaries?.get(sysId)
  nodes.set(sysId, {
    id: sysId,
    kind: 'system',
    level: 0,
    name: 'system',
    parent: null,
    members: blockNodeIds,
    repr: {
      skeleton: `system (${String(blockNodeIds.length)} blocks, ${String(sortedFiles.length)} modules)`,
      ...(sysPersisted === undefined ? {} : { summary: sysPersisted.summary }),
    },
    tokens: { l0: Math.max(32, blockNodeIds.length * 24) },
    contentHash: sysContentHash,
    subtreeHash: sysSubtreeHash,
    stale: sysPersisted !== undefined && sysPersisted.summaryBasis !== sysSubtreeHash,
    notes: [],
    ...(sysPersisted === undefined ? {} : { summaryBasis: sysPersisted.summaryBasis }),
  })

  // Filter hyperedges to shared resources accessed by >= 2 distinct symbols.
  const hyperedges: CanvasHyperedge[] = []
  for (const [key, entry] of [...hyperedgeMembers.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (entry.roles.size < 2) continue
    const members: CanvasHyperedgeMember[] = [...entry.roles.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([node, role]) => ({ node, role }))
    hyperedges.push({
      id: hyperedgeId(`he:${key}`),
      label: entry.label,
      resource: entry.resource,
      members,
    })
  }

  const blockLinks: CanvasBlockLink[] = [...crossBlockLinks.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  )

  return {
    nodes,
    edges: allEdges,
    blockLinks,
    hyperedges,
    moduleBlocks,
  }
}
