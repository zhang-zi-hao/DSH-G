/**
 * Deterministic multi-resolution graph compiler from per-file {@link FileFacts}.
 *
 * Implements explicit package-boundary preservation, weighted modularity community clustering for
 * flat/oversized directories, cross-package & cross-file module/symbol resolution (TS/Node, Python,
 * C/C++, CMake, Go, Rust), ETM `CanvasBlockContract` synthesis, ILM `boundarySymbols`, hyperedges,
 * and bottom-up Merkle `subtreeHash` computation with `~stale` summary tracking.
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
import {
  discoverWorkspaceProjectChecks,
  type WorkspaceProjectChecksIndex,
} from './project-checks.ts'
import {
  buildWorkspaceResolver,
  type WorkspaceManifestMap,
  type WorkspaceModuleResolver,
} from './workspace-resolver.ts'

/** Service-owned cache of immutable per-`FileFacts` node/skeleton/segment artifacts across incremental updates. */
export interface CachedFileNodeArtifacts {
  readonly segmentFunctionOverLines: number
  readonly preparedNodes: readonly CanvasNode[]
  readonly containmentEdges: readonly CanvasEdge[]
  readonly topLevelSymIds: readonly CanvasNodeId[]
  readonly modSkeleton: string
  readonly modSubtree: string
}

/** Deterministic block-partitioning, manifest-resolution, and function-segmentation parameters. */
export interface GraphBuildOptions {
  /** Minimum symbol count for a plain directory to stand as its own block before merging upward. */
  readonly minBlockSymbols: number
  /** Symbol threshold above which a directory block is split into deterministic sub-clusters. */
  readonly clusterThreshold: number
  /** Fixed integer seed for deterministic sub-cluster initialization. */
  readonly clusterSeed: number
  /** Function line-count threshold above which `seg:*@k` child nodes are emitted. */
  readonly segmentFunctionOverLines: number
  /** Minimum module count in a flat single-directory project before community clustering runs. Defaults to `6`. */
  readonly flatClusterMinModules?: number
  /** Known subpackage directory prefixes (`packages/core/agent`, `apps/cli`) whose boundaries are never merged upward. */
  readonly packageRoots: readonly string[]
  /** Discovered workspace manifest contents (`package.json`, `tsconfig.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`). */
  readonly manifests?: WorkspaceManifestMap
  /** Previous `modulePath -> blockId` mapping preserved during incremental updates unless `repartition` is true. */
  readonly priorModuleBlocks?: ReadonlyMap<string, string>
  /** Persisted `nodeId -> { summary, summaryBasis }` entries retained across rebuilds. */
  readonly existingSummaries?: ReadonlyMap<string, { readonly summary: string; readonly summaryBasis: string }>
  /** Extra resolved call edges supplied by optional `ctx.lsp` queries (`fromNodeId -> toNodeId`). */
  readonly lspEdges?: readonly { readonly from: CanvasNodeId; readonly to: CanvasNodeId }[]
  /** Optional cross-root module resolver mapping unresolved specifiers to `@<alias>:mod:<path>` targets. */
  readonly externalResolver?: (importerPath: string, specifier: string) => CanvasNodeId | undefined
  /** Optional pre-built workspace resolver reused across pure file-body incremental updates. */
  readonly resolver?: WorkspaceModuleResolver
  /** Optional service-owned cache avoiding re-hashing/re-formatting unchanged files across incremental updates. */
  readonly fileNodeCache?: WeakMap<FileFacts, CachedFileNodeArtifacts>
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

const GENERIC_STEM_TOKENS = new Set([
  'index', 'main', 'mod', 'lib', 'init', 'utils', 'util', 'common', 'shared',
  'types', 'type', 'base', 'core', 'helper', 'helpers', 'config', 'constants',
  'cmakelists',
])

function nodeId(raw: string): CanvasNodeId {
  return brandString<CanvasNodeId>(raw)
}

function hyperedgeId(raw: string): CanvasHyperedgeId {
  return brandString<CanvasHyperedgeId>(raw)
}

function candidateBlockKey(
  filePath: string,
  sortedPackageRoots: readonly string[],
): { readonly key: string; readonly explicitPkg: boolean } {
  for (const pkgRoot of sortedPackageRoots) {
    if (filePath === pkgRoot || filePath.startsWith(`${pkgRoot}/`)) {
      return { key: pkgRoot.replaceAll('/', '.'), explicitPkg: true }
    }
  }
  const dir = posix.dirname(filePath)
  if (dir === '.' || dir === '') return { key: 'root', explicitPkg: false }
  const stripped = dir.replace(/(?:^|\/)src(?:\/|$)/u, '/').replace(/^\/+|\/+$/gu, '')
  const effective = stripped.length === 0 ? dir : stripped
  return { key: effective.replaceAll('/', '.'), explicitPkg: false }
}

function parentBlockKey(key: string): string | null {
  const dot = key.lastIndexOf('.')
  return dot <= 0 ? null : key.slice(0, dot)
}

function normalizeStemToken(tok: string): string {
  if (tok.length >= 5 && tok.endsWith('s') && !tok.endsWith('ss') && !tok.endsWith('us') && !tok.endsWith('is')) {
    return tok.slice(0, -1)
  }
  return tok
}

function extractStemTokens(filePath: string): string[] {
  const base = posix.basename(filePath).replace(/\.[^.]+$/u, '')
  // Split snake_case, kebab-case, and camelCase into lowercase tokens.
  return base
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .map(normalizeStemToken)
    .filter(tok => tok.length >= 2 && !GENERIC_STEM_TOKENS.has(tok) && !/^\d+$/u.test(tok))
}

/**
 * Weighted modularity / Leiden-inspired community clustering for flat repositories (`blk:root`)
 * and oversized directory blocks. Combines import/call edges, shared globals/envs, and filename
 * stem tokens to partition modules into cohesive, semantically named functional blocks.
 */
function clusterModuleCommunity(
  baseBlockId: string,
  files: readonly FileFacts[],
  resolver: WorkspaceModuleResolver,
  seed: number,
  targetClusters: number,
): Map<string, string> {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path))
  const m = sorted.length
  const idxByPath = new Map(sorted.map((f, idx) => [f.path, idx]))
  const maxClusterSize = Math.max(2, Math.ceil((m / targetClusters) * 1.6))

  const adj: Array<Map<number, number>> = Array.from({ length: m }, () => new Map<number, number>())
  const addUndirected = (u: number, v: number, w: number): void => {
    if (u === v || w <= 0) return
    const mu = defined(adj[u])
    const mv = defined(adj[v])
    mu.set(v, (mu.get(v) ?? 0) + w)
    mv.set(u, (mv.get(u) ?? 0) + w)
  }

  const stemTokensByIdx = sorted.map(f => extractStemTokens(f.path))
  const tokenDocFreq = new Map<string, number[]>()
  for (let i = 0; i < m; i += 1) {
    for (const tok of new Set(defined(stemTokensByIdx[i]))) {
      const list = tokenDocFreq.get(tok) ?? []
      list.push(i)
      tokenDocFreq.set(tok, list)
    }
  }

  // 1. Direct import affinity (`+4.0`) & co-import target affinity (`+1.2`).
  const importersByTarget = new Map<string, number[]>()
  for (let i = 0; i < m; i += 1) {
    const file = defined(sorted[i])
    for (const imp of file.imports) {
      const resolved = resolver.resolve(file.path, imp.specifier)
      if (resolved === undefined) continue
      const peerIdx = idxByPath.get(resolved)
      if (peerIdx !== undefined) addUndirected(i, peerIdx, 4.0)
      const list = importersByTarget.get(resolved) ?? []
      list.push(i)
      importersByTarget.set(resolved, list)
    }
  }
  const addGroupCoupling = (group: readonly number[], weight: number): void => {
    if (group.length <= 12) {
      for (let i = 0; i < group.length; i += 1) {
        const u = defined(group[i])
        for (let j = i + 1; j < group.length; j += 1) {
          addUndirected(u, defined(group[j]), weight)
        }
      }
      return
    }
    // Bound large co-import / shared-token cohorts to a star+ring backbone (`O(M)` instead of `O(M^2)`).
    const anchor = defined(group[0])
    const scaled = (weight * 12) / group.length
    for (let i = 1; i < group.length; i += 1) {
      const node = defined(group[i])
      addUndirected(anchor, node, scaled)
      addUndirected(defined(group[i - 1]), node, scaled)
    }
  }

  for (const group of importersByTarget.values()) {
    if (group.length < 2 || group.length > Math.ceil(m * 0.6)) continue
    addGroupCoupling(group, 1.2)
  }

  // 2. Shared stem token affinity (`env_c2`, `train_c2`, `mappo_c2` -> `c2`).
  for (const [, holders] of tokenDocFreq) {
    if (holders.length < 2 || holders.length > Math.ceil(m * 0.65)) continue
    addGroupCoupling(holders, 2.8 / Math.log2(holders.length + 1))
  }

  // Deterministic initialization seeded across `targetClusters` buckets, seeded first by dominant stem tokens.
  const labels = new Array<number>(m).fill(0)
  const rankedTokens = [...tokenDocFreq.entries()]
    .filter(([, holders]) => holders.length >= 2 && holders.length <= maxClusterSize)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))

  const assigned = new Set<number>()
  const foundationPinned = new Set<number>()
  let nextSeedCluster = 0

  // Pin shared foundational hub modules (imported by >= 2 distinct-stem consumers, e.g. `afsim_bridge.py`)
  // into their own dedicated foundation cluster so cross-cluster dependencies stay directed and visible!
  const hubCandidates: number[] = []
  for (let i = 0; i < m; i += 1) {
    const file = defined(sorted[i])
    const importers = importersByTarget.get(file.path) ?? []
    if (importers.length < 2) continue
    const ownTokens = new Set(defined(stemTokensByIdx[i]))
    const externalConsumers = importers.filter((impIdx) => {
      const impTokens = defined(stemTokensByIdx[impIdx])
      return !impTokens.some(t => ownTokens.has(t))
    })
    if (externalConsumers.length >= 2) hubCandidates.push(i)
  }
  if (hubCandidates.length > 0 && targetClusters >= 3) {
    for (const idx of hubCandidates.slice(0, maxClusterSize)) {
      labels[idx] = nextSeedCluster
      assigned.add(idx)
      foundationPinned.add(idx)
    }
    nextSeedCluster += 1
  }

  for (const [, holders] of rankedTokens) {
    if (nextSeedCluster >= targetClusters) break
    const unassigned = holders.filter(idx => !assigned.has(idx))
    if (unassigned.length < 2) continue
    for (const idx of unassigned.slice(0, maxClusterSize)) {
      labels[idx] = nextSeedCluster
      assigned.add(idx)
    }
    nextSeedCluster += 1
  }

  for (let i = 0; i < m; i += 1) {
    if (assigned.has(i)) continue
    const file = defined(sorted[i])
    const hashNum = Number.parseInt(shortHash(`${String(seed)}:${file.path}`).slice(0, 8), 16)
    labels[i] = (i + (hashNum % 3)) % targetClusters
  }

  // Modularity + size-regularized refinement passes.
  for (let iter = 0; iter < 8; iter += 1) {
    let moved = false
    const clusterSizes = new Array<number>(targetClusters).fill(0)
    for (const c of labels) clusterSizes[c] = defined(clusterSizes[c]) + 1

    for (let i = 0; i < m; i += 1) {
      if (foundationPinned.has(i)) continue
      const cur = defined(labels[i])
      const scores = new Map<number, number>()
      for (const [peer, w] of defined(adj[i])) {
        const peerCluster = defined(labels[peer])
        scores.set(peerCluster, (scores.get(peerCluster) ?? 0) + w)
      }
      let bestCluster = cur
      let bestScore = (scores.get(cur) ?? 0) - Math.max(0, defined(clusterSizes[cur]) - 1) * 0.15
      for (let c = 0; c < targetClusters; c += 1) {
        if (c === cur || defined(clusterSizes[c]) >= maxClusterSize) continue
        const candidateScore = (scores.get(c) ?? 0) - defined(clusterSizes[c]) * 0.15
        if (candidateScore > bestScore + 0.05) {
          bestScore = candidateScore
          bestCluster = c
        }
      }
      if (bestCluster !== cur) {
        clusterSizes[cur] = defined(clusterSizes[cur]) - 1
        clusterSizes[bestCluster] = defined(clusterSizes[bestCluster]) + 1
        labels[i] = bestCluster
        moved = true
      }
    }
    if (!moved) break
  }

  // Group clusters in canonical lexical order of earliest member path and assign semantic labels when possible.
  const membersByRaw = new Map<number, number[]>()
  for (let i = 0; i < m; i += 1) {
    const raw = defined(labels[i])
    const list = membersByRaw.get(raw) ?? []
    list.push(i)
    membersByRaw.set(raw, list)
  }

  const orderedGroups = [...membersByRaw.values()].sort((a, b) => defined(a[0]) - defined(b[0]))
  const usedBlockIds = new Set<string>()
  const out = new Map<string, string>()

  for (let gIdx = 0; gIdx < orderedGroups.length; gIdx += 1) {
    const group = defined(orderedGroups[gIdx])
    let semanticSuffix: string | undefined
    const tokCounts = new Map<string, number>()
    const hubBonus = new Map<string, number>()
    for (const idx of group) {
      const inDeg = (importersByTarget.get(defined(sorted[idx]).path) ?? []).length
      for (const tok of new Set(defined(stemTokensByIdx[idx]))) {
        tokCounts.set(tok, (tokCounts.get(tok) ?? 0) + 1)
        if (inDeg >= 2) {
          hubBonus.set(tok, Math.max(hubBonus.get(tok) ?? 0, Math.min(1.5, inDeg * 0.25)))
        }
      }
    }
    const scoreToken = (tok: string, count: number): number => {
      const coverage = count / Math.max(1, group.length)
      const specificity = count / Math.max(1, defined(tokenDocFreq.get(tok)).length)
      return coverage * specificity * 2 + coverage + (hubBonus.get(tok) ?? 0)
    }
    const rankedGroupTokens = [...tokCounts.entries()].sort(
      (a, b) => scoreToken(b[0], b[1]) - scoreToken(a[0], a[1]) || b[1] - a[1] || a[0].localeCompare(b[0]),
    )

    for (const [tok, count] of rankedGroupTokens) {
      if (baseBlockId !== 'blk:root' && count < 2) continue
      const candidateId = baseBlockId === 'blk:root'
        ? `blk:${tok}`
        : `${baseBlockId}.${tok}`
      if (!usedBlockIds.has(candidateId)) {
        semanticSuffix = candidateId
        break
      }
    }

    const finalBlockId = semanticSuffix ?? `${baseBlockId}~${String(gIdx + 1)}`
    usedBlockIds.add(finalBlockId)
    for (const idx of group) {
      out.set(defined(sorted[idx]).path, finalBlockId)
    }
  }

  return out
}

function partitionFiles(
  files: readonly FileFacts[],
  resolver: WorkspaceModuleResolver,
  options: GraphBuildOptions,
): Map<string, string> {
  const sortedPkgRoots = [...options.packageRoots].sort((a, b) => b.length - a.length)
  const rawGroups = new Map<string, FileFacts[]>()
  const explicitKeys = new Set<string>()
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
    const { key, explicitPkg } = candidateBlockKey(file.path, sortedPkgRoots)
    if (explicitPkg) explicitKeys.add(key)
    const list = rawGroups.get(key)
    if (list === undefined) rawGroups.set(key, [file])
    else list.push(file)
  }

  // Merge small plain directory groups (< minBlockSymbols) upward into parent keys,
  // while NEVER merging explicit subpackage roots (`package.json`, `CMakeLists.txt`, `pyproject.toml`, etc.).
  let keys = [...rawGroups.keys()].sort((a, b) => b.split('.').length - a.split('.').length || a.localeCompare(b))
  for (const key of keys) {
    if (rawGroups.size <= 1 && preserved.size === 0) break
    if (explicitKeys.has(key)) continue
    const members = defined(rawGroups.get(key))
    const symbolCount = members.reduce((sum, f) => sum + Math.max(1, f.symbols.length), 0)
    if (symbolCount >= options.minBlockSymbols) continue
    const parent = parentBlockKey(key) ?? 'root'
    if (parent === key || explicitKeys.has(parent)) continue
    rawGroups.delete(key)
    const target = rawGroups.get(parent)
    if (target === undefined) rawGroups.set(parent, members)
    else target.push(...members)
  }

  keys = [...rawGroups.keys()].sort()
  const flatMinModules = options.flatClusterMinModules ?? 6
  const isFlatRepo = keys.length <= 2 && preserved.size === 0
  const result = new Map<string, string>(preserved)

  for (const key of keys) {
    const members = defined(rawGroups.get(key))
    const baseBlockId = `blk:${key}`
    const totalSymbols = members.reduce((sum, f) => sum + Math.max(1, f.symbols.length), 0)
    const needsOversizedSplit = totalSymbols > options.clusterThreshold && members.length > 1
    const needsFlatCommunitySplit = isFlatRepo && !explicitKeys.has(key) && members.length >= flatMinModules

    if (needsOversizedSplit || needsFlatCommunitySplit) {
      const desiredCount = needsOversizedSplit
        ? Math.max(2, Math.ceil(totalSymbols / Math.max(options.minBlockSymbols * 4, Math.floor(options.clusterThreshold / 2))))
        : Math.max(3, Math.min(8, Math.ceil(members.length / 4)))
      const split = clusterModuleCommunity(
        baseBlockId,
        members,
        resolver,
        options.clusterSeed,
        desiredCount,
      )
      for (const [filePath, subBlk] of split) result.set(filePath, subBlk)
    } else {
      for (const file of members) result.set(file.path, baseBlockId)
    }
  }

  return result
}

function isExternalPackageSpecifier(specifier: string): boolean {
  return !/^(?:\.|\/|self::|super::|crate::|cmake:|cmake_inc:)/u.test(specifier)
    && !/\.(?:h|hh|hpp|hxx|c|cc|cpp|cmake)$/iu.test(specifier)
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

function synthesizeBlockResponsibility(
  blkRaw: string,
  modIds: readonly CanvasNodeId[],
  docCandidates: readonly string[],
  publicApi: readonly CanvasNodeId[],
): string {
  if (docCandidates[0] !== undefined) return docCandidates[0]
  const topNames = publicApi
    .slice(0, 4)
    .map(id => id.slice(id.indexOf('#') + 1))
    .filter(n => n.length > 0)
  const label = blkRaw.slice('blk:'.length)
  if (topNames.length > 0) {
    return `${label}: defines ${topNames.join(', ')} (${String(modIds.length)} module${modIds.length === 1 ? '' : 's'})`
  }
  return `${label} (${String(modIds.length)} module${modIds.length === 1 ? '' : 's'})`
}

/**
 * Compile extracted {@link FileFacts} across all indexed workspace files into a {@link CompiledCanvasGraph}.
 * @param files - extracted file facts for the workspace.
 * @param options - partitioning, manifest resolution, segmentation, prior assignments, and persisted summaries.
 * @returns complete compiled graph.
 */
function commonBlockDir(blockFiles: readonly FileFacts[]): string {
  const firstDir = posix.dirname(defined(blockFiles[0]).path)
  if (blockFiles.length === 1 || firstDir === '.') return firstDir
  const parts = firstDir.split('/')
  let sharedLen = parts.length
  for (let i = 1; i < blockFiles.length && sharedLen > 0; i += 1) {
    const dir = posix.dirname(defined(blockFiles[i]).path)
    if (dir === '.') return '.'
    const nextParts = dir.split('/')
    const limit = Math.min(sharedLen, nextParts.length)
    let matched = 0
    while (matched < limit && parts[matched] === nextParts[matched]) {
      matched += 1
    }
    sharedLen = matched
  }
  return sharedLen === 0 ? '.' : parts.slice(0, sharedLen).join('/')
}

function addToSetMap<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  let set = map.get(key)
  if (set === undefined) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

/**
 * Compile extracted file facts into the multi-resolution canvas graph (L0–L4 nodes, edges,
 * cross-block contracts, hyperedges, and persistent `module -> block` partition assignments).
 * @param files - extracted syntactic facts for every active workspace file.
 * @param options - clustering thresholds, manifests, previous partition hints, and optional caches.
 * @returns compiled graph tables and incremental block assignments.
 */
export function buildCanvasGraph(
  files: readonly FileFacts[],
  options: GraphBuildOptions,
): CompiledCanvasGraph {
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path))
  const resolver = options.resolver ?? buildWorkspaceResolver(sortedFiles, options.manifests)
  const fileByPath = new Map(sortedFiles.map(f => [f.path, f]))
  const moduleBlocks = partitionFiles(sortedFiles, resolver, options)

  const directSymbolsByMod = new Map<string, Map<string, CanvasNodeId>>()
  const exportedSymbolsByMod = new Map<string, Map<string, CanvasNodeId>>()
  const uniqueHeaderClasses = new Map<string, CanvasNodeId | null>()

  for (const file of sortedFiles) {
    const direct = new Map<string, CanvasNodeId>()
    const exported = new Map<string, CanvasNodeId>()
    for (const sym of file.symbols) {
      const id = nodeId(`sym:${file.path}#${sym.qualname}`)
      direct.set(sym.qualname, id)
      if (sym.parentQualname === null) {
        direct.set(sym.name, id)
        if (sym.exported) exported.set(sym.name, id)
        if (sym.kind === 'class' && /\.(?:h|hh|hpp|hxx)$/iu.test(file.path)) {
          uniqueHeaderClasses.set(sym.name, uniqueHeaderClasses.has(sym.name) ? null : id)
        }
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
        const targetPath = resolver.resolve(file.path, imp.specifier)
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
      // Propagate named re-exports (`export { foo as bar } from './x'`) so package entry barrels expose real target symbols!
      for (const imp of file.imports) {
        if (imp.isReExport !== true || imp.importedName === undefined || imp.importedName === '*') continue
        const targetPath = resolver.resolve(file.path, imp.specifier)
        if (targetPath === undefined) continue
        const exportedAs = imp.localName ?? imp.importedName
        const resolvedSym = defined(exportedSymbolsByMod.get(targetPath)).get(imp.importedName)
          ?? defined(directSymbolsByMod.get(targetPath)).get(imp.importedName)
        if (resolvedSym !== undefined && !ownExports.has(exportedAs)) {
          ownExports.set(exportedAs, resolvedSym)
          changed = true
        }
      }
    }
    if (!changed) break
  }

  const fileBindings = new Map<string, Map<string, { symId?: CanvasNodeId; modPath: string }>>()
  const resolvedSpecifiersByFile = new Map<string, Set<string>>()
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
    const resolvedSpecs = new Set<string>()

    for (const imp of file.imports) {
      let targetPath = resolver.resolve(file.path, imp.specifier)
      let submoduleImport = false
      // Support Python `from pkg import submod` where `pkg/submod.py` is itself a module!
      if (imp.importedName !== undefined && imp.importedName !== '*' && file.language === 'python') {
        const subSpec = imp.specifier.endsWith('.')
          ? `${imp.specifier}${imp.importedName}`
          : `${imp.specifier}.${imp.importedName}`
        const subModPath = resolver.resolve(file.path, subSpec)
        if (subModPath !== undefined) {
          targetPath = subModPath
          submoduleImport = true
        }
      }
      if (targetPath === undefined) {
        const extTarget = options.externalResolver?.(file.path, imp.specifier)
        if (extTarget !== undefined) {
          resolvedSpecs.add(imp.specifier)
          recordEdge(modId, extTarget, 'imports', 1)
        }
        continue
      }
      resolvedSpecs.add(imp.specifier)
      recordEdge(modId, nodeId(`mod:${targetPath}`), 'imports', 1)
      const targetExports = defined(exportedSymbolsByMod.get(targetPath))
      const targetDirect = defined(directSymbolsByMod.get(targetPath))

      if (submoduleImport || (imp.importedName === '*' && imp.localName !== undefined)) {
        const local = defined(imp.localName ?? imp.importedName)
        bindings.set(local, { modPath: targetPath })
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
    resolvedSpecifiersByFile.set(file.path, resolvedSpecs)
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
      const localClassMethod = direct.get(`${call.receiver}.${call.callee}`)
      if (localClassMethod !== undefined) return localClassMethod
      const nsBinding = bindings.get(call.receiver)
      if (nsBinding !== undefined) {
        if (nsBinding.symId !== undefined) {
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

  const blockModules = new Map<string, CanvasNodeId[]>()
  for (const file of sortedFiles) {
    const blkRaw = defined(moduleBlocks.get(file.path))
    const blkId = nodeId(blkRaw)
    const modId = nodeId(`mod:${file.path}`)
    nodeOwnerBlock.set(modId, blkId)
    const modList = blockModules.get(blkRaw)
    if (modList === undefined) blockModules.set(blkRaw, [modId])
    else modList.push(modId)

    const cachedFileArt = options.fileNodeCache?.get(file)
    let fileArt: CachedFileNodeArtifacts
    if (cachedFileArt !== undefined && cachedFileArt.segmentFunctionOverLines === options.segmentFunctionOverLines) {
      fileArt = cachedFileArt
    } else {
      const preparedNodes: CanvasNode[] = []
      const containmentEdges: CanvasEdge[] = []
      const localNodeById = new Map<CanvasNodeId, CanvasNode>()
      const methodsByClass = new Map<string, ParsedSymbol[]>()
      for (const sym of file.symbols) {
        if (sym.parentQualname !== null) {
          const list = methodsByClass.get(sym.parentQualname)
          if (list === undefined) methodsByClass.set(sym.parentQualname, [sym])
          else list.push(sym)
        }
      }
      const targetSegLines = Math.min(80, Math.max(15, Math.floor(options.segmentFunctionOverLines * 0.6)))
      const topLevelSymIds: CanvasNodeId[] = []
      for (const sym of file.symbols) {
        const symId = nodeId(`sym:${file.path}#${sym.qualname}`)
        const parentId = sym.parentQualname === null
          ? modId
          : nodeId(`sym:${file.path}#${sym.parentQualname}`)
        if (sym.parentQualname === null) topLevelSymIds.push(symId)

        const segments = splitSymbolSegments(sym, options.segmentFunctionOverLines, targetSegLines)
        const segIds: CanvasNodeId[] = []
        for (const seg of segments) {
          const segId = nodeId(`seg:${file.path}#${sym.qualname}@${String(seg.index)}`)
          segIds.push(segId)
          containmentEdges.push({ from: symId, to: segId, type: 'contains', weight: 1 })
          const segHash = shortHash(`${file.contentHash}:seg:${String(seg.index)}:${String(seg.startLine)}-${String(seg.endLine)}`)
          const segNode: CanvasNode = {
            id: segId, kind: 'segment', level: 3, name: `${sym.qualname}@${String(seg.index)}`, parent: symId, members: [],
            span: { path: file.path, startLine: seg.startLine, endLine: seg.endLine },
            repr: { skeleton: `${sym.name}@${String(seg.index)} L${String(seg.startLine)}-${String(seg.endLine)}`, outline: seg.outline },
            tokens: { l3: estimateTokens(seg.outline), l4: Math.max(1, (seg.endLine - seg.startLine + 1) * 10) },
            contentHash: segHash, subtreeHash: segHash, stale: false, language: file.language, notes: [],
          }
          preparedNodes.push(segNode)
          localNodeById.set(segId, segNode)
        }

        const childMethods = methodsByClass.get(sym.qualname) ?? []
        const memberIds = sym.kind === 'class' ? childMethods.map(m => nodeId(`sym:${file.path}#${m.qualname}`)) : segIds
        if (sym.kind === 'class') {
          for (const childId of memberIds) containmentEdges.push({ from: symId, to: childId, type: 'contains', weight: 1 })
        }
        const outline = formatSymbolOutline(sym, childMethods, segIds.length)
        const skeleton = `L${String(sym.startLine)} ${sym.signature}${sym.doc !== undefined ? ` — ${sym.doc}` : ''}`
        const ownHash = shortHash(`${file.contentHash}:${sym.qualname}:${String(sym.startLine)}-${String(sym.endLine)}:${sym.signature}`)
        const subtreeHash = memberIds.length === 0 ? ownHash : shortHash(`${ownHash}:${memberIds.join(',')}`)
        const symNode: CanvasNode = {
          id: symId, kind: sym.kind, level: 3, name: sym.qualname, parent: parentId, members: memberIds,
          span: { path: file.path, startLine: sym.startLine, endLine: sym.endLine }, repr: { skeleton, outline },
          tokens: { l2: estimateTokens(skeleton), l3: estimateTokens(outline), l4: Math.max(1, (sym.endLine - sym.startLine + 1) * 10) },
          contentHash: ownHash, subtreeHash, stale: false, language: file.language, notes: [],
        }
        preparedNodes.push(symNode)
        localNodeById.set(symId, symNode)
      }
      for (const topSymId of topLevelSymIds) containmentEdges.push({ from: modId, to: topSymId, type: 'contains', weight: 1 })
      const modSkeleton = formatModuleSkeleton(file)
      const modSubtree = shortHash(`${file.contentHash}:${topLevelSymIds.map(id => defined(localNodeById.get(id)).subtreeHash).join(',')}`)
      fileArt = {
        segmentFunctionOverLines: options.segmentFunctionOverLines,
        preparedNodes, containmentEdges, topLevelSymIds, modSkeleton, modSubtree,
      }
      options.fileNodeCache?.set(file, fileArt)
    }

    for (const artNode of fileArt.preparedNodes) {
      nodes.set(artNode.id, artNode)
      nodeOwnerBlock.set(artNode.id, blkId)
    }
    for (const cEdge of fileArt.containmentEdges) {
      recordEdge(cEdge.from, cEdge.to, cEdge.type, cEdge.weight)
    }

    for (const sym of file.symbols) {
      const symId = nodeId(`sym:${file.path}#${sym.qualname}`)
      // Link out-of-line C++ `Class::Method` in `.cpp/.cc` to its header `class Class` in `.h/.hpp`!
      if ((file.language === 'cpp' || file.language === 'c') && sym.parentQualname === null && sym.qualname.includes('.')) {
        const ownerClassName = defined(sym.qualname.split('.')[0])
        const headerClassId = uniqueHeaderClasses.get(ownerClassName)
        if (headerClassId !== undefined && headerClassId !== null) {
          recordEdge(symId, headerClassId, 'inherits', 1)
        }
      }
      for (const rawBase of sym.bases) {
        const parts = rawBase.split(/\.|::/u)
        const targetSym = parts.length === 2
          ? resolveSymbolRef(file.path, null, { receiver: defined(parts[0]), callee: defined(parts[1]), line: sym.startLine })
          : (resolveSymbolRef(file.path, null, { callee: defined(parts.at(-1)), line: sym.startLine })
            ?? uniqueHeaderClasses.get(defined(parts.at(-1))) ?? undefined)
        if (targetSym !== undefined) recordEdge(symId, targetSym, 'inherits', 1)
      }
      const enclosingClass = sym.kind === 'class' ? sym.qualname : sym.parentQualname
      for (const call of sym.calls) {
        const targetSym = resolveSymbolRef(file.path, enclosingClass, call)
        if (targetSym !== undefined) recordEdge(symId, targetSym, 'calls', 1)
      }
      for (const access of sym.sharedAccesses) {
        let entry = hyperedgeMembers.get(access.key)
        if (entry === undefined) {
          entry = { label: access.label, resource: access.resource, roles: new Map() }
          hyperedgeMembers.set(access.key, entry)
        }
        entry.roles.set(symId, access.role)
      }
    }

    for (const modCall of file.moduleCalls) {
      const targetSym = resolveSymbolRef(file.path, null, modCall)
      if (targetSym !== undefined) recordEdge(modId, targetSym, 'calls', 1)
    }

    nodes.set(modId, {
      id: modId, kind: 'module', level: 2, name: file.path, parent: blkId, members: fileArt.topLevelSymIds,
      span: { path: file.path, startLine: 1, endLine: Math.max(1, file.totalLines) },
      repr: { skeleton: fileArt.modSkeleton, ...(file.moduleDoc === undefined ? {} : { summary: file.moduleDoc }) },
      tokens: { l2: estimateTokens(fileArt.modSkeleton), l4: Math.max(1, file.totalLines * 10) },
      contentHash: file.contentHash, subtreeHash: fileArt.modSubtree, stale: false, language: file.language, notes: [],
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

    addToSetMap(dependsOnByBlock, fromBlk, toBlk)
    addToSetMap(dependedByBlock, toBlk, fromBlk)

    const linkKey = `${fromBlk}\0${toBlk}`
    let link = crossBlockLinks.get(linkKey)
    if (link === undefined) {
      link = { from: fromBlk, to: toBlk, byType: {}, witnesses: [] }
      crossBlockLinks.set(linkKey, link)
    }
    link.byType[edge.type] = (link.byType[edge.type] ?? 0) + edge.weight
    if (link.witnesses.length < 16) link.witnesses.push([edge.from, edge.to])

    const fromNode = nodes.get(edge.from)
    if (fromNode !== undefined && (fromNode.kind === 'class' || fromNode.kind === 'function')) {
      addToSetMap(boundarySymbolsByBlock, fromBlk, edge.from)
    }
    const toNode = nodes.get(edge.to)
    if (toNode !== undefined && (toNode.kind === 'class' || toNode.kind === 'function')) {
      addToSetMap(boundarySymbolsByBlock, toBlk, edge.to)
      crossBlockInWeight.set(edge.to, (crossBlockInWeight.get(edge.to) ?? 0) + edge.weight)
    }
  }

  const sortedBlockNames = [...blockModules.keys()].sort()
  const projectChecksIndex: WorkspaceProjectChecksIndex | undefined =
    options.manifests !== undefined && options.manifests.size > 0
      ? discoverWorkspaceProjectChecks(options.manifests)
      : undefined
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
    // Exclude specifiers that resolved to internal workspace modules so `externalPackages` lists true external dependencies.
    const externalPackages = [...new Set(
      blockFiles.flatMap((f) => {
        const internal = defined(resolvedSpecifiersByFile.get(f.path))
        return f.imports
          .map(i => i.specifier)
          .filter(spec => !internal.has(spec) && isExternalPackageSpecifier(spec))
          .map(normalizeExternalPackageName)
      }),
    )].sort().slice(0, 12)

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
    const staticResponsibility = synthesizeBlockResponsibility(blkRaw, modIds, docCandidates, publicApi)

    const checkLoc = projectChecksIndex?.resolveForDirectory(commonBlockDir(blockFiles))
    const checks = checkLoc !== undefined && checkLoc.checks.length > 0 ? checkLoc.checks : undefined
    const checkIssues = checkLoc !== undefined && checkLoc.issues.length > 0 ? checkLoc.issues : undefined

    const contract: CanvasBlockContract = {
      responsibility: persistedSummary?.summary ?? staticResponsibility,
      publicApi,
      sideEffects,
      dependsOn,
      dependedBy,
      externalPackages,
      invariants: [],
      boundarySymbols,
      ...(checks === undefined ? {} : { checks }),
      ...(checkIssues === undefined ? {} : { checkIssues }),
    }

    const checksFingerprint = checks !== undefined || checkIssues !== undefined
      ? `|checks:${JSON.stringify(checks ?? [])}|issues:${JSON.stringify(checkIssues ?? [])}`
      : ''
    const contentHash = shortHash(`${blkRaw}:${modIds.join(',')}${checksFingerprint}`)
    const subtreeHash = shortHash(
      `${contentHash}:${modIds.map(m => defined(nodes.get(m)).subtreeHash).join(',')}`,
    )
    const stale = persistedSummary !== undefined && persistedSummary.summaryBasis !== subtreeHash
    const contractLine = compactSingleLine(
      `[${blkId}] ${contract.responsibility} | api: ${publicApi.map(id => id.slice(id.indexOf('#') + 1)).join(', ') || '-'} | deps: ${dependsOn.join(', ') || '-'}`,
      220,
    )

    nodes.set(blkId, {
      id: blkId, kind: 'block', level: 1, name: blkRaw.slice('blk:'.length), parent: nodeId('sys:'), members: modIds,
      repr: { contract, skeleton: contractLine, ...(persistedSummary === undefined ? {} : { summary: persistedSummary.summary }) },
      tokens: { l1: estimateTokens(contractLine) }, contentHash, subtreeHash, stale, notes: [],
      ...(persistedSummary === undefined ? {} : { summaryBasis: persistedSummary.summaryBasis }),
    })
  }

  const sysId = nodeId('sys:')
  for (const blkId of blockNodeIds) recordEdge(sysId, blkId, 'contains', 1)
  const allEdges = [...edgeWeights.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type),
  )

  const sysContentHash = shortHash(`sys:${blockNodeIds.join(',')}`)
  const sysSubtreeHash = shortHash(`${sysContentHash}:${blockNodeIds.map(b => defined(nodes.get(b)).subtreeHash).join(',')}`)
  const sysPersisted = options.existingSummaries?.get(sysId)
  nodes.set(sysId, {
    id: sysId, kind: 'system', level: 0, name: 'system', parent: null, members: blockNodeIds,
    repr: {
      skeleton: `system (${String(blockNodeIds.length)} blocks, ${String(sortedFiles.length)} modules)`,
      ...(sysPersisted === undefined ? {} : { summary: sysPersisted.summary }),
    },
    tokens: { l0: Math.max(32, blockNodeIds.length * 24) },
    contentHash: sysContentHash, subtreeHash: sysSubtreeHash,
    stale: sysPersisted !== undefined && sysPersisted.summaryBasis !== sysSubtreeHash, notes: [],
    ...(sysPersisted === undefined ? {} : { summaryBasis: sysPersisted.summaryBasis }),
  })

  const hyperedges: CanvasHyperedge[] = []
  for (const [key, entry] of [...hyperedgeMembers.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (entry.roles.size < 2) continue
    const members: CanvasHyperedgeMember[] = [...entry.roles.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([node, role]) => ({ node, role }))
    hyperedges.push({ id: hyperedgeId(`he:${key}`), label: entry.label, resource: entry.resource, members })
  }

  const blockLinks: CanvasBlockLink[] = [...crossBlockLinks.values()].sort(
    (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  )

  return { nodes, edges: allEdges, blockLinks, hyperedges, moduleBlocks }
}
