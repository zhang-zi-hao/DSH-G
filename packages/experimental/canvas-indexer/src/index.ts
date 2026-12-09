/**
 * Concrete `ctx.canvas` provider (`@deepseek-ai/dsh-canvas-indexer`) combining multi-language
 * static & manifest analysis (TypeScript/JavaScript + `package.json`/`tsconfig.json`, Python +
 * `pyproject.toml`, C/C++ + `CMakeLists.txt`, Go + `go.mod`, Rust + `Cargo.toml`), weighted
 * modularity community clustering, Personalized PageRank (PPR) attention & 1-step `focus`,
 * optional `ctx.lsp` call enrichment, and workspace-isolated `node:sqlite` FTS5 persistence.
 *
 * @module @deepseek-ai/dsh-canvas-indexer
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, join, posix, relative, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import CanvasService, {
  CanvasError,
  type CanvasEdge,
  type CanvasEdgeDirection,
  type CanvasEdgeType,
  type CanvasFocusRequest,
  type CanvasFocusResult,
  type CanvasFocusSeed,
  type CanvasFocusSpec,
  type CanvasIndexReport,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasSearchRequest,
  type CanvasSearchResult,
  type CanvasSearchSpec,
  type CanvasSubgraph,
  type CanvasSummaryRefreshReport,
  type CanvasTraceRequest,
  type CanvasTraceResult,
  type CanvasTraceSpec,
  type CanvasUnfoldRequest,
  type CanvasUnfoldResult,
  type CanvasUnfoldSpec,
  type CanvasWorkspaceSnapshot,
} from '@deepseek-ai/dsh-canvas'
import { dshCachePath } from '@deepseek-ai/dsh-home-paths'
import type { FinishReason, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-lsp'
import z from '@deepseek-ai/schemastery'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'canvas-summary': true
  }
}

import { cppLanguageBackend, goLanguageBackend, rustLanguageBackend } from './backends/c-family.ts'
import { cmakeLanguageBackend } from './backends/cmake.ts'
import { pythonLanguageBackend } from './backends/python.ts'
import { typescriptLanguageBackend } from './backends/typescript.ts'
import { defined, estimateTokens, shortHash, type CanvasLanguageBackend, type FileFacts } from './facts.ts'
import { buildCanvasGraph, type CachedFileNodeArtifacts } from './graph-builder.ts'
import { computeGraphAttention, executeFocus } from './ppr.ts'
import {
  discoverWorkspaceProjectChecks,
  inspectProjectChecks,
  isPathOutsideRoot,
  isProjectCheckManifestFilename,
  isProjectCheckPresenceFilename,
  isVerificationScript,
  type ProjectCheckLocation,
  type WorkspaceProjectChecksIndex,
} from './project-checks.ts'
import { executeTrace, executeUnfold, renderSystemMap, type GraphReadView } from './render.ts'
import { SqliteCanvasStore, type StoredFileEntry } from './sqlite-store.ts'
import { buildWorkspaceResolver, type WorkspaceModuleResolver } from './workspace-resolver.ts'

export {
  discoverWorkspaceProjectChecks,
  inspectProjectChecks,
  isProjectCheckManifestFilename,
  isProjectCheckPresenceFilename,
  isVerificationScript,
  type ProjectCheckLocation,
  type WorkspaceProjectChecksIndex,
}

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm',
  'dist',
  'build',
  'out',
  'lib',
  'target',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.venv',
  'venv',
  '.tox',
  '.next',
  '.nuxt',
  '.turbo',
  '.dsh-canvas',
  'vendor',
  '3rd_party',
])

const PACKAGE_MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'go.mod',
  'cargo.toml',
  'cmakelists.txt',
])

const HIGH_PRIORITY_DIRS = new Set([
  'include',
  'headers',
  'developer',
  'core',
  'framework',
  'api',
  'src',
  'source',
  'pkg',
  'packages',
])

const LOW_PRIORITY_DIRS = new Set([
  'demo',
  'demos',
  'example',
  'examples',
  'doc',
  'docs',
  'training',
  'tutorial',
  'tutorials',
  'test',
  'tests',
  'spec',
  'specs',
  'scenarios',
  'data',
  'assets',
  'tools',
  'wsf_src',
])

function entryWalkPriority(name: string, isDirectory: boolean): number {
  const lower = name.toLowerCase()
  if (!isDirectory) {
    return PACKAGE_MANIFEST_NAMES.has(lower) || /\.(?:h|hh|hpp|hxx)$/iu.test(lower) ? 0 : 1
  }
  if (HIGH_PRIORITY_DIRS.has(lower)) return 0
  if (LOW_PRIORITY_DIRS.has(lower)) return 2
  return 1
}

function isResolverManifestFilename(lowerName: string): boolean {
  return lowerName === 'package.json'
    || lowerName === 'pyproject.toml'
    || lowerName === 'go.mod'
    || lowerName === 'cargo.toml'
    || (lowerName.startsWith('tsconfig') && lowerName.endsWith('.json'))
}

/** Deployment configuration for `@deepseek-ai/dsh-canvas-indexer`. */
export interface Config {
  /** Directory holding workspace SQLite databases (`<storeDir>/<workspaceKey>/canvas.db`), or `':memory:'`. */
  storeDir?: string
  /** Optional explicit Harness home override used when `storeDir` is omitted. */
  dshHome?: string
  /** Additional directory or basename patterns skipped during workspace discovery. */
  ignore?: string[]
  /** Minimum symbol count before merging a plain directory block into its parent. Defaults to `12`. */
  minBlockSymbols?: number
  /** Symbol threshold above which a directory block splits into deterministic sub-clusters. Defaults to `400`. */
  clusterThreshold?: number
  /** Minimum module count in a flat directory before weighted community clustering runs. Defaults to `6`. */
  flatClusterMinModules?: number
  /** Deterministic clustering seed. Defaults to `42`. */
  clusterSeed?: number
  /** Function line-count threshold above which `seg:*@k` segments are created. Defaults to `150`. */
  segmentFunctionOverLines?: number
  /** Maximum source file size in bytes indexed statically; larger files are skipped. Defaults to `1048576`. */
  maxFileBytes?: number
  /** Default hit limit for search queries when omitted by the caller. Defaults to `15`. */
  defaultSearchLimit?: number
  /** Maximum hit limit allowed for search queries. Defaults to `50`. */
  maxSearchLimit?: number
  /** Default token budget for one `canvas_focus` multi-resolution slice. Defaults to `3600`. */
  defaultFocusBudgetTokens?: number
  /** Maximum token budget allowed for one `canvas_focus` slice. Defaults to `12000`. */
  maxFocusBudgetTokens?: number
  /** Maximum estimated tokens for an unwindowed `source` unfold before requiring segments/lines. Defaults to `3000`. */
  maxSourceTokens?: number
  /** Maximum hop distance allowed in `trace` and `focus`. Defaults to `3`. */
  maxTraceHops?: number
  /** Maximum neighbor nodes returned in one `trace` response. Defaults to `40`. */
  maxTraceNeighbors?: number
  /** Maximum number of `blk:*` lines emitted in `<canvas-map>` before emitting a rollup line. Defaults to `64`. */
  maxMapBlocks?: number
  /** Optional read-only extra directory roots indexed for `@<alias>:*` cross-root lookups. */
  extraRoots?: string[]
  /** Maximum source files indexed per extra root so large external trees never stall startup. Defaults to `2000`. */
  maxExtraRootFiles?: number
  /** Soft per-extra-root indexing deadline (ms) preserving partial progress (`version >= 1`). Defaults to `2500`. */
  extraRootIndexTimeoutMs?: number
  /** Enable opportunistic cross-file call enrichment via `ctx.lsp` when a language provider is mounted. Defaults to `false`. */
  enableLspEnrichment?: boolean
  /** Optional `ctx.llm` provider route used by `refreshSummaries` for bottom-up L1/L0 summaries. */
  summaryProvider?: string
  /** Optional `ctx.llm` model identifier paired with `summaryProvider` for `refreshSummaries`. */
  summaryModel?: string
  /** Maximum output tokens requested per node summary in `refreshSummaries`. Defaults to `256`. */
  summaryMaxTokens?: number
  /** Maximum stale blocks summarized in a single `refreshSummaries` pass. Defaults to `12`. */
  maxSummaryNodesPerPass?: number
}

type ResolvedIndexerConfig = Required<Omit<Config, 'storeDir' | 'dshHome' | 'ignore' | 'extraRoots' | 'summaryProvider' | 'summaryModel'>> & {
  readonly storeDir?: string
  readonly dshHome?: string
  readonly ignore: ReadonlySet<string>
  readonly extraRoots: readonly string[]
  readonly summaryProvider?: string
  readonly summaryModel?: string
}

function assertMinInt(field: string, value: number, min = 1): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CanvasError(`canvas-indexer: ${field} must be an integer >= ${String(min)}`, 'CANVAS_INVALID_ARGUMENT')
  }
}

function normalizeOptionalLineRange(
  raw: readonly [number, number] | undefined,
  opLabel: string,
): readonly [number, number] | undefined {
  if (raw === undefined) return undefined
  const [start, end] = raw
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    throw new CanvasError(
      `${opLabel} lines must be 1-based inclusive integers [startLine, endLine] with endLine >= startLine`,
      'CANVAS_INVALID_ARGUMENT',
    )
  }
  return [start, end]
}

function resolveIndexerConfig(config: Config): ResolvedIndexerConfig {
  const minBlockSymbols = config.minBlockSymbols ?? 12
  const clusterThreshold = config.clusterThreshold ?? 400
  const flatClusterMinModules = config.flatClusterMinModules ?? 6
  const clusterSeed = config.clusterSeed ?? 42
  const segmentFunctionOverLines = config.segmentFunctionOverLines ?? 150
  const maxFileBytes = config.maxFileBytes ?? 1_048_576
  const defaultSearchLimit = config.defaultSearchLimit ?? 15
  const maxSearchLimit = config.maxSearchLimit ?? 50
  const defaultFocusBudgetTokens = config.defaultFocusBudgetTokens ?? 3_600
  const maxFocusBudgetTokens = config.maxFocusBudgetTokens ?? 12_000
  const maxSourceTokens = config.maxSourceTokens ?? 3_000
  const maxTraceHops = config.maxTraceHops ?? 3
  const maxTraceNeighbors = config.maxTraceNeighbors ?? 40
  const maxMapBlocks = config.maxMapBlocks ?? 64
  const maxExtraRootFiles = config.maxExtraRootFiles ?? 2_000
  const extraRootIndexTimeoutMs = config.extraRootIndexTimeoutMs ?? 2_500
  const summaryMaxTokens = config.summaryMaxTokens ?? 256
  const maxSummaryNodesPerPass = config.maxSummaryNodesPerPass ?? 12
  const summaryProvider = config.summaryProvider?.trim()
  const summaryModel = config.summaryModel?.trim()

  for (const [k, v] of [
    ['minBlockSymbols', minBlockSymbols],
    ['clusterThreshold', clusterThreshold],
    ['segmentFunctionOverLines', segmentFunctionOverLines],
    ['maxFileBytes', maxFileBytes],
    ['defaultSearchLimit', defaultSearchLimit],
    ['maxSearchLimit', maxSearchLimit],
    ['defaultFocusBudgetTokens', defaultFocusBudgetTokens],
    ['maxFocusBudgetTokens', maxFocusBudgetTokens],
    ['maxSourceTokens', maxSourceTokens],
    ['maxTraceHops', maxTraceHops],
    ['maxTraceNeighbors', maxTraceNeighbors],
    ['maxMapBlocks', maxMapBlocks],
    ['maxExtraRootFiles', maxExtraRootFiles],
    ['summaryMaxTokens', summaryMaxTokens],
    ['maxSummaryNodesPerPass', maxSummaryNodesPerPass],
  ] as const) {
    assertMinInt(k, v)
  }
  assertMinInt('flatClusterMinModules', flatClusterMinModules, 2)
  assertMinInt('extraRootIndexTimeoutMs', extraRootIndexTimeoutMs, 50)
  if (!Number.isSafeInteger(clusterSeed)) {
    throw new CanvasError('canvas-indexer: clusterSeed must be a safe integer', 'CANVAS_INVALID_ARGUMENT')
  }
  if (defaultSearchLimit > maxSearchLimit) {
    throw new CanvasError('canvas-indexer: defaultSearchLimit must not exceed maxSearchLimit', 'CANVAS_INVALID_ARGUMENT')
  }
  if (defaultFocusBudgetTokens > maxFocusBudgetTokens) {
    throw new CanvasError('canvas-indexer: defaultFocusBudgetTokens must not exceed maxFocusBudgetTokens', 'CANVAS_INVALID_ARGUMENT')
  }

  const hasSummaryProvider = summaryProvider !== undefined && summaryProvider.length > 0
  const hasSummaryModel = summaryModel !== undefined && summaryModel.length > 0
  if (hasSummaryProvider !== hasSummaryModel) {
    throw new CanvasError(
      'canvas-indexer: summaryProvider and summaryModel must both be set or both be omitted',
      'CANVAS_INVALID_ARGUMENT',
    )
  }

  const ignore = new Set(DEFAULT_IGNORED_DIRS)
  for (const item of config.ignore ?? []) {
    const trimmed = item.trim().toLowerCase()
    if (trimmed.length > 0) ignore.add(trimmed)
  }

  const extraRoots: string[] = []
  for (const raw of config.extraRoots ?? []) {
    const trimmed = raw.trim()
    if (trimmed.length > 0) extraRoots.push(trimmed)
  }

  return {
    ignore,
    minBlockSymbols,
    clusterThreshold,
    flatClusterMinModules,
    clusterSeed,
    segmentFunctionOverLines,
    maxFileBytes,
    defaultSearchLimit,
    maxSearchLimit,
    defaultFocusBudgetTokens,
    maxFocusBudgetTokens,
    maxSourceTokens,
    maxTraceHops,
    maxTraceNeighbors,
    maxMapBlocks,
    extraRoots,
    maxExtraRootFiles,
    extraRootIndexTimeoutMs,
    enableLspEnrichment: config.enableLspEnrichment ?? false,
    summaryMaxTokens,
    maxSummaryNodesPerPass,
    ...(hasSummaryProvider && hasSummaryModel ? { summaryProvider, summaryModel } : {}),
    ...(config.storeDir === undefined ? {} : { storeDir: config.storeDir }),
    ...(config.dshHome === undefined ? {} : { dshHome: config.dshHome }),
  }
}

interface DiscoveredFile {
  readonly relPath: string
  readonly absPath: string
  readonly mtimeMs: number
  readonly sizeBytes: number
  readonly backend: CanvasLanguageBackend
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function toPosixPath(p: string): string {
  return p.replaceAll('\\', '/')
}

function normalizeDriveCase(p: string): string {
  return /^[a-z]:/u.test(p) ? `${(p[0] as string).toUpperCase()}:${p.slice(2)}` : p
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const laneCount = Math.min(concurrency, items.length)
  const lanes = Array.from({ length: laneCount }, async () => {
    while (nextIdx < items.length) {
      signal.throwIfAborted()
      const idx = nextIdx
      nextIdx += 1
      results[idx] = await worker(defined(items[idx]), idx)
    }
  })
  await Promise.all(lanes)
  return results
}

interface ResolvedExtraRoot {
  readonly alias: string
  readonly canonicalRoot: string
}

function readHeadlessAdditionalRoots(ctx: Context): readonly string[] {
  const startup = (ctx as { get(name: string): { readonly additionalWritableRoots?: readonly string[] } | undefined })
    .get('headlessStartup')
  return startup?.additionalWritableRoots ?? []
}

function parseQualifiedNodeId(id: CanvasNodeId): { readonly alias: string; readonly innerId: CanvasNodeId } | undefined {
  if (!id.startsWith('@')) return undefined
  const colon = id.indexOf(':')
  if (colon <= 1 || colon === id.length - 1) return undefined
  return {
    alias: id.slice(1, colon),
    innerId: brandString<CanvasNodeId>(id.slice(colon + 1)),
  }
}

function qualifyNodeId(alias: string, id: CanvasNodeId): CanvasNodeId {
  return brandString<CanvasNodeId>(`@${alias}:${id}`)
}

function requireNonEmpty(raw: string, message: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new CanvasError(message, 'CANVAS_INVALID_ARGUMENT')
  }
  return trimmed
}

function qualifyFocusResult(
  alias: string,
  res: CanvasFocusResult,
  override?: { readonly indexVersion?: number; readonly query?: string },
): CanvasFocusResult {
  const attention: Record<string, number> = {}
  for (const [k, v] of Object.entries(res.attention)) {
    attention[qualifyNodeId(alias, brandString<CanvasNodeId>(k))] = v
  }
  return {
    ...res,
    ...(override?.indexVersion === undefined ? {} : { indexVersion: override.indexVersion }),
    ...(override?.query === undefined ? {} : { query: override.query }),
    focusNodes: res.focusNodes.map(id => qualifyNodeId(alias, id)),
    attention,
    items: res.items.map(it => ({ ...it, node: qualifyNodeId(alias, it.node) })),
  }
}

/**
 * Concrete multi-language SQLite provider for `ctx.canvas`.
 */
export class CanvasIndexerService extends CanvasService {
  static Config: z<Config> = z.object({
    storeDir: z.string(),
    dshHome: z.string(),
    ignore: z.array(z.string()).default([]),
    minBlockSymbols: z.number().step(1).min(1).default(12),
    clusterThreshold: z.number().step(1).min(2).default(400),
    flatClusterMinModules: z.number().step(1).min(2).default(6),
    clusterSeed: z.number().step(1).default(42),
    segmentFunctionOverLines: z.number().step(1).min(20).default(150),
    maxFileBytes: z.number().step(1).min(1024).default(1_048_576),
    defaultSearchLimit: z.number().step(1).min(1).default(15),
    maxSearchLimit: z.number().step(1).min(1).default(50),
    defaultFocusBudgetTokens: z.number().step(1).min(200).default(3_600),
    maxFocusBudgetTokens: z.number().step(1).min(200).default(12_000),
    maxSourceTokens: z.number().step(1).min(100).default(3_000),
    maxTraceHops: z.number().step(1).min(1).max(6).default(3),
    maxTraceNeighbors: z.number().step(1).min(1).default(40),
    maxMapBlocks: z.number().step(1).min(1).default(64),
    extraRoots: z.array(z.string()).default([]),
    maxExtraRootFiles: z.number().step(1).min(1).default(2_000),
    extraRootIndexTimeoutMs: z.number().step(1).min(50).default(2_500),
    enableLspEnrichment: z.boolean().default(false),
    summaryProvider: z.string(),
    summaryModel: z.string(),
    summaryMaxTokens: z.number().step(1).min(32).default(256),
    maxSummaryNodesPerPass: z.number().step(1).min(1).default(12),
  })

  private readonly resolvedConfig: ResolvedIndexerConfig
  private readonly backendsById = new Map<string, CanvasLanguageBackend>()
  private readonly backendsByExt = new Map<string, CanvasLanguageBackend>()
  private readonly stores = new Map<string, SqliteCanvasStore>()
  private readonly canonicalRootCache = new Map<string, string>()
  private readonly fileNodeCache = new WeakMap<FileFacts, CachedFileNodeArtifacts>()
  private readonly resolverCache = new Map<string, WorkspaceModuleResolver>()
  private readonly incompleteExtraRoots = new Set<string>()
  private readonly workspaceLocks = new Map<string, Promise<void>>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly lifecycle = new AbortController()
  private consumerLeases = 0
  private consumerDrainWaiters: Array<() => void> = []

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this.resolvedConfig = resolveIndexerConfig(config)
    for (const builtin of [
      typescriptLanguageBackend,
      pythonLanguageBackend,
      goLanguageBackend,
      rustLanguageBackend,
      cppLanguageBackend,
      cmakeLanguageBackend,
    ]) {
      this.registerLanguageBackend(builtin)
    }
    ctx.effect(() => async () => {
      if (this.consumerLeases > 0) {
        await new Promise<void>(resolveDrain => this.consumerDrainWaiters.push(resolveDrain))
      }
      this.lifecycle.abort(new CanvasError('canvas-indexer service disposed', 'CANVAS_UNAVAILABLE'))
      await Promise.allSettled(this.operations)
      for (const store of this.stores.values()) {
        store.close()
      }
      this.stores.clear()
      this.canonicalRootCache.clear()
      this.resolverCache.clear()
    })
  }

  override retainConsumer(): () => void {
    let released = false
    this.consumerLeases += 1
    return () => {
      if (released) return
      released = true
      this.consumerLeases = Math.max(0, this.consumerLeases - 1)
      if (this.consumerLeases === 0 && this.consumerDrainWaiters.length > 0) {
        const waiters = this.consumerDrainWaiters.splice(0)
        for (const resolveDrain of waiters) resolveDrain()
      }
    }
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.finally(() => this.operations.delete(tracked))
    this.operations.add(tracked)
    return tracked
  }

  /**
   * Register a custom language static fact backend for its declared file extensions.
   * Validates extensions atomically before mutating routes and returns the exact disposer.
   * @param backend - language backend implementation.
   * @returns disposer that unregisters the backend and its extension routes.
   * @throws {CanvasError} `CANVAS_INVALID_ARGUMENT` when `id` or `extensions` are invalid or collide.
   */
  registerLanguageBackend(backend: CanvasLanguageBackend): () => void {
    const id = backend.id.trim()
    if (id.length === 0 || backend.extensions.length === 0) {
      throw new CanvasError('language backend requires a non-empty id and at least one extension', 'CANVAS_INVALID_ARGUMENT')
    }
    if (this.backendsById.has(id)) {
      throw new CanvasError(`language backend "${id}" is already registered`, 'CANVAS_INVALID_ARGUMENT')
    }
    const normalizedExts: string[] = []
    for (const raw of backend.extensions) {
      const clean = raw.replace(/^\./u, '').trim().toLowerCase()
      if (clean.length === 0 || clean.includes('/') || clean.includes('\\')) {
        throw new CanvasError(`invalid language extension "${raw}" on backend "${id}"`, 'CANVAS_INVALID_ARGUMENT')
      }
      if (this.backendsByExt.has(clean) || normalizedExts.includes(clean)) {
        throw new CanvasError(`extension ".${clean}" is already claimed by another canvas backend`, 'CANVAS_INVALID_ARGUMENT')
      }
      normalizedExts.push(clean)
    }

    let cleaned = false
    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      this.backendsById.delete(id)
      for (const ext of normalizedExts) {
        this.backendsByExt.delete(ext)
      }
    }

    const dispose = this.ctx.effect(() => {
      this.backendsById.set(id, backend)
      for (const ext of normalizedExts) {
        this.backendsByExt.set(ext, backend)
      }
      return cleanup
    })
    return () => {
      cleanup()
      void dispose()
    }
  }

  private resolveBackendForFilename(fileName: string): CanvasLanguageBackend | undefined {
    if (fileName.toLowerCase() === 'cmakelists.txt') {
      return this.backendsById.get('cmake')
    }
    if (fileName.endsWith('.d.ts')) return undefined
    return this.backendsByExt.get(extensionOf(fileName))
  }

  private assertActive(signal?: AbortSignal): AbortSignal {
    if (this.lifecycle.signal.aborted) {
      throw new CanvasError('canvas-indexer service is disposed', 'CANVAS_UNAVAILABLE')
    }
    signal?.throwIfAborted()
    return signal === undefined
      ? this.lifecycle.signal
      : AbortSignal.any([this.lifecycle.signal, signal])
  }

  private isIgnoredRelPath(relPosix: string): boolean {
    const lower = relPosix.toLowerCase()
    if (this.resolvedConfig.ignore.has(lower)) return true
    for (const seg of lower.split('/')) {
      if (this.resolvedConfig.ignore.has(seg)) return true
    }
    return false
  }

  private async canonicalWorkspaceRoot(rawRoot: string, signal: AbortSignal): Promise<string> {
    if (rawRoot.trim().length === 0) {
      throw new CanvasError('workspaceRoot must be a non-empty path', 'CANVAS_INVALID_ARGUMENT')
    }
    const cacheKey = normalizeDriveCase(resolve(rawRoot))
    const cached = this.canonicalRootCache.get(cacheKey)
    if (cached !== undefined) {
      signal.throwIfAborted()
      return cached
    }
    let resolvedPath: string
    try {
      resolvedPath = normalizeDriveCase(await realpath(cacheKey))
      const info = await stat(resolvedPath)
      signal.throwIfAborted()
      if (!info.isDirectory()) {
        throw new CanvasError(`workspaceRoot "${rawRoot}" is not a directory`, 'CANVAS_WORKSPACE_NOT_FOUND')
      }
    } catch (error) {
      if (error instanceof CanvasError || (error as Error).name === 'AbortError') throw error
      throw new CanvasError(
        `workspace directory "${rawRoot}" does not exist or cannot be read`,
        'CANVAS_WORKSPACE_NOT_FOUND',
        { cause: error },
      )
    }
    this.canonicalRootCache.set(cacheKey, resolvedPath)
    return resolvedPath
  }

  private dbPathForWorkspace(canonicalRoot: string): string {
    if (this.resolvedConfig.storeDir === ':memory:') return ':memory:'
    const prefix = basename(canonicalRoot).replaceAll(/[^A-Za-z0-9._-]/gu, '_')
    const key = `${prefix}_${shortHash(canonicalRoot)}`
    if (this.resolvedConfig.storeDir !== undefined) {
      return join(resolve(this.resolvedConfig.storeDir), key, 'canvas.db')
    }
    return dshCachePath(
      this.resolvedConfig.dshHome === undefined ? {} : { dshHome: this.resolvedConfig.dshHome },
      'canvas',
      key,
      'canvas.db',
    )
  }

  private getOrOpenStore(canonicalRoot: string): SqliteCanvasStore {
    const existing = this.stores.get(canonicalRoot)
    if (existing !== undefined) return existing
    const store = new SqliteCanvasStore(canonicalRoot, this.dbPathForWorkspace(canonicalRoot))
    this.stores.set(canonicalRoot, store)
    return store
  }

  private serializeWorkspace<T>(canonicalRoot: string, task: () => Promise<T>): Promise<T> {
    const prev = this.workspaceLocks.get(canonicalRoot) ?? Promise.resolve()
    const run = prev.then(task)
    const tracked = run.finally(() => this.operations.delete(tracked))
    this.operations.add(tracked)
    this.workspaceLocks.set(canonicalRoot, tracked.then(() => {}, () => {}))
    return tracked
  }

  private async walkWorkspace(
    canonicalRoot: string,
    signal: AbortSignal,
    maxFiles?: number,
    softDeadlineAt?: number,
  ): Promise<{ files: DiscoveredFile[]; packageRoots: string[]; manifests: Map<string, string> }> {
    const files: DiscoveredFile[] = []
    const packageRoots: string[] = []
    const manifests = new Map<string, string>()
    const highQueue: string[] = [canonicalRoot]
    const normalQueue: string[] = []
    const lowQueue: string[] = []
    let highHead = 0
    let normalHead = 0
    let lowHead = 0
    const popNextDir = (): { readonly dir: string; readonly tier: 0 | 1 | 2 } | undefined => {
      if (highHead < highQueue.length) return { dir: defined(highQueue[highHead++]), tier: 0 }
      if (normalHead < normalQueue.length) return { dir: defined(normalQueue[normalHead++]), tier: 1 }
      if (lowHead < lowQueue.length) return { dir: defined(lowQueue[lowHead++]), tier: 2 }
      return undefined
    }

    for (let item = popNextDir(); item !== undefined; item = popNextDir()) {
      const { dir, tier } = item
      signal.throwIfAborted()
      if (softDeadlineAt !== undefined && performance.now() >= softDeadlineAt) break
      const entries = await readdir(dir, { withFileTypes: true })
      entries.sort((a, b) => {
        const aPrio = entryWalkPriority(a.name, a.isDirectory())
        const bPrio = entryWalkPriority(b.name, b.isDirectory())
        return aPrio - bPrio || a.name.localeCompare(b.name)
      })
      interface PendingFileInspection {
        readonly fullPath: string
        readonly relPosix: string
        readonly isManifest: boolean
        readonly backend?: CanvasLanguageBackend
      }
      const pendingInspections: PendingFileInspection[] = []

      for (const entry of entries) {
        signal.throwIfAborted()
        if (softDeadlineAt !== undefined && performance.now() >= softDeadlineAt) {
          return { files, packageRoots, manifests }
        }
        if (this.resolvedConfig.ignore.has(entry.name.toLowerCase())) continue
        const fullPath = join(dir, entry.name)
        const relPosix = toPosixPath(relative(canonicalRoot, fullPath))
        if (this.resolvedConfig.ignore.has(relPosix.toLowerCase())) continue

        if (entry.isDirectory()) {
          const childPrio = entryWalkPriority(entry.name, true)
          if (tier === 2 || childPrio === 2) lowQueue.push(fullPath)
          else if (childPrio === 0) highQueue.push(fullPath)
          else normalQueue.push(fullPath)
          continue
        }
        if (!entry.isFile()) continue

        const lowerName = entry.name.toLowerCase()
        if (PACKAGE_MANIFEST_NAMES.has(lowerName) && dir !== canonicalRoot) {
          packageRoots.push(toPosixPath(relative(canonicalRoot, dir)))
        }
        const isManifest = isResolverManifestFilename(lowerName) || isProjectCheckManifestFilename(lowerName)
        const isCheckPresenceOnly = !isManifest && isProjectCheckPresenceFilename(lowerName)
        if (isCheckPresenceOnly) {
          manifests.set(relPosix, '')
        }
        const backend = this.resolveBackendForFilename(entry.name)
        if (!isManifest && backend === undefined) continue
        pendingInspections.push({
          fullPath,
          relPosix,
          isManifest,
          ...(backend === undefined ? {} : { backend }),
        })
      }

      const statAndManifests = await mapConcurrent(pendingInspections, 32, signal, async (item) => {
        const fileStat = await stat(item.fullPath)
        const manifestText = item.isManifest && fileStat.size <= 262_144
          ? await readFile(item.fullPath, { encoding: 'utf8', signal })
          : undefined
        return { item, fileStat, manifestText }
      })

      for (const { item, fileStat, manifestText } of statAndManifests) {
        if (manifestText !== undefined) {
          manifests.set(item.relPosix, manifestText)
        }
        if (item.backend === undefined || fileStat.size > this.resolvedConfig.maxFileBytes) continue
        if (maxFiles !== undefined && files.length >= maxFiles) {
          return { files, packageRoots, manifests }
        }
        if (softDeadlineAt !== undefined && performance.now() >= softDeadlineAt) {
          return { files, packageRoots, manifests }
        }
        files.push({
          relPath: item.relPosix,
          absPath: item.fullPath,
          mtimeMs: fileStat.mtimeMs,
          sizeBytes: fileStat.size,
          backend: item.backend,
        })
      }
    }

    return { files, packageRoots, manifests }
  }

  private async collectOptionalLspEdges(
    canonicalRoot: string,
    allFacts: readonly FileFacts[],
    signal: AbortSignal,
  ): Promise<Array<{ from: CanvasNodeId; to: CanvasNodeId }>> {
    const lsp = this.ctx.get('lsp')
    if (!this.resolvedConfig.enableLspEnrichment || lsp === undefined) return []

    const resolvedEdges: Array<{ from: CanvasNodeId; to: CanvasNodeId }> = []
    const symBySpan = new Map<string, Array<{ id: CanvasNodeId; kind: 'class' | 'function'; startLine: number; endLine: number }>>()
    for (const file of allFacts) {
      const list = file.symbols.map(s => ({
        id: brandString<CanvasNodeId>(`sym:${file.path}#${s.qualname}`),
        kind: s.kind,
        startLine: s.startLine,
        endLine: s.endLine,
      }))
      symBySpan.set(file.path, list)
    }

    let queryBudget = 64
    for (const file of allFacts) {
      for (const sym of file.symbols) {
        const fromId = brandString<CanvasNodeId>(`sym:${file.path}#${sym.qualname}`)
        for (const call of sym.calls) {
          if (queryBudget <= 0) return resolvedEdges
          if (call.receiver === undefined || call.character === undefined) continue
          queryBudget -= 1
          try {
            const defResult = await lsp.query({
              operation: 'goToDefinition',
              workspaceRoot: canonicalRoot,
              filePath: file.path,
              position: {
                line: Math.max(0, call.line - 1),
                character: Math.max(0, call.character - 1),
              },
            }, signal)
            if (defResult.kind === 'hover') continue
            const baseUri = defResult.resolvedWorkspaceUri.endsWith('/')
              ? defResult.resolvedWorkspaceUri
              : `${defResult.resolvedWorkspaceUri}/`
            for (const loc of defResult.locations) {
              if (!loc.uri.startsWith(baseUri)) continue
              const targetRel = toPosixPath(decodeURIComponent(loc.uri.slice(baseUri.length)))
              const targetLine = loc.range.start.line + 1
              const candidates = symBySpan.get(targetRel) ?? []
              const hit = candidates
                .filter(c => targetLine >= c.startLine && targetLine <= c.endLine)
                .sort((a, b) => {
                  const spanDiff = (a.endLine - a.startLine) - (b.endLine - b.startLine)
                  if (spanDiff !== 0) return spanDiff
                  return (a.kind === 'function' ? 0 : 1) - (b.kind === 'function' ? 0 : 1)
                })[0]
              if (hit !== undefined && hit.id !== fromId) {
                resolvedEdges.push({ from: fromId, to: hit.id })
              }
            }
          } catch (error) {
            if ((error as Error).name === 'AbortError') throw error
          }
        }
      }
    }
    return resolvedEdges
  }

  override async ensureIndexed(
    workspaceRoot: string,
    options?: {
      readonly forceRebuild?: boolean
      readonly repartition?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<CanvasIndexReport> {
    return this.indexWorkspace(workspaceRoot, options)
  }

  private async buildExternalImportResolver(
    primaryCanonicalRoot: string,
    signal: AbortSignal,
  ): Promise<((importerPath: string, specifier: string) => CanvasNodeId | undefined) | undefined> {
    const extras = await this.resolveExtraRoots(primaryCanonicalRoot, signal)
    if (extras.length === 0) return undefined
    const rootResolvers: Array<{ readonly alias: string; readonly resolve: (imp: string, spec: string) => string | undefined }> = []
    for (const extra of extras) {
      signal.throwIfAborted()
      const extraStore = await this.ensureExtraStoreReady(extra.canonicalRoot, signal)
      const facts = [...extraStore.loadStoredFiles().values()].map(e => e.facts)
      const meta = extraStore.loadWorkspaceMetadata()
      const res = buildWorkspaceResolver(facts, meta.manifests)
      rootResolvers.push({ alias: extra.alias, resolve: (imp, spec) => res.resolve(imp, spec) })
    }
    return (importerPath: string, specifier: string): CanvasNodeId | undefined => {
      for (const ext of rootResolvers) {
        const hit = ext.resolve(importerPath, specifier)
        if (hit !== undefined) {
          return qualifyNodeId(ext.alias, brandString<CanvasNodeId>(`mod:${hit}`))
        }
      }
      return undefined
    }
  }

  private async compileAndCommitWorkspace(input: {
    readonly canonicalRoot: string
    readonly store: SqliteCanvasStore
    readonly allFacts: readonly FileFacts[]
    readonly upsertedEntries: readonly StoredFileEntry[]
    readonly deletedPaths: readonly string[]
    readonly packageRoots: readonly string[]
    readonly manifests: ReadonlyMap<string, string>
    readonly externalResolver?: (importerPath: string, specifier: string) => CanvasNodeId | undefined
    readonly repartition: boolean
    readonly canReuseResolver: boolean
    readonly control: AbortSignal
  }): Promise<number> {
    const {
      canonicalRoot,
      store,
      allFacts,
      upsertedEntries,
      deletedPaths,
      packageRoots,
      manifests,
      externalResolver,
      repartition,
      canReuseResolver,
      control,
    } = input
    control.throwIfAborted()
    const cachedResolver = canReuseResolver ? this.resolverCache.get(canonicalRoot) : undefined
    let resolver: WorkspaceModuleResolver
    if (
      cachedResolver !== undefined
      && cachedResolver.paths.size === allFacts.length
      && allFacts.every(f => cachedResolver.paths.has(f.path))
    ) {
      resolver = cachedResolver
    } else {
      const sorted = [...allFacts].sort((a, b) => a.path.localeCompare(b.path))
      resolver = buildWorkspaceResolver(sorted, manifests)
      this.resolverCache.set(canonicalRoot, resolver)
    }

    const priorModuleBlocks = repartition ? undefined : store.loadModuleBlocks()
    const existingSummaries = store.loadSummaries()
    const lspEdges = await this.collectOptionalLspEdges(canonicalRoot, allFacts, control)
    control.throwIfAborted()
    const compiled = buildCanvasGraph(allFacts, {
      minBlockSymbols: this.resolvedConfig.minBlockSymbols,
      clusterThreshold: this.resolvedConfig.clusterThreshold,
      flatClusterMinModules: this.resolvedConfig.flatClusterMinModules,
      clusterSeed: this.resolvedConfig.clusterSeed,
      segmentFunctionOverLines: this.resolvedConfig.segmentFunctionOverLines,
      packageRoots,
      manifests,
      existingSummaries,
      lspEdges,
      resolver,
      fileNodeCache: this.fileNodeCache,
      ...(externalResolver === undefined ? {} : { externalResolver }),
      ...(priorModuleBlocks === undefined || priorModuleBlocks.size === 0 ? {} : { priorModuleBlocks }),
    })
    return store.commitGraph(upsertedEntries, deletedPaths, compiled)
  }

  private async indexWorkspace(
    workspaceRoot: string,
    options?: {
      readonly forceRebuild?: boolean
      readonly repartition?: boolean
      readonly signal?: AbortSignal
      readonly maxFiles?: number
      readonly softDeadlineAt?: number
      readonly isExtraRoot?: boolean
    },
  ): Promise<CanvasIndexReport> {
    const control = this.assertActive(options?.signal)
    const startedAt = performance.now()
    const canonicalRoot = await this.trackOp(this.canonicalWorkspaceRoot(workspaceRoot, control))
    this.getOrOpenStore(canonicalRoot)
    const externalResolver = options?.isExtraRoot === true
      ? undefined
      : await this.trackOp(this.buildExternalImportResolver(canonicalRoot, control))

    return this.serializeWorkspace(canonicalRoot, () =>
      this.indexWorkspaceLocked(canonicalRoot, this.getOrOpenStore(canonicalRoot), options, startedAt, control, externalResolver))
  }

  private async indexWorkspaceLocked(
    canonicalRoot: string,
    store: SqliteCanvasStore,
    options: {
      readonly forceRebuild?: boolean
      readonly repartition?: boolean
      readonly maxFiles?: number
      readonly softDeadlineAt?: number
      readonly isExtraRoot?: boolean
    } | undefined,
    startedAt: number,
    control: AbortSignal,
    externalResolver: ((importerPath: string, specifier: string) => CanvasNodeId | undefined) | undefined,
  ): Promise<CanvasIndexReport> {
    const storedFiles = options?.forceRebuild === true ? new Map<string, StoredFileEntry>() : store.loadStoredFiles()
    const { files: discovered, packageRoots, manifests } = await this.walkWorkspace(
      canonicalRoot,
      control,
      options?.maxFiles,
      options?.softDeadlineAt,
    )

    const hitDeadlineDuringWalk = options?.softDeadlineAt !== undefined
      && performance.now() >= options.softDeadlineAt
      && (options.maxFiles === undefined || discovered.length < options.maxFiles)
    let hitDeadlineDuringParse = false
    const discoveredPaths = new Set(discovered.map(f => f.relPath))
    const deletedPaths = hitDeadlineDuringWalk
      ? []
      : [...storedFiles.keys()].filter(p => !discoveredPaths.has(p))
    const upsertedEntries: StoredFileEntry[] = []
    const effectiveFacts = new Map<string, FileFacts>()
    if (hitDeadlineDuringWalk) {
      for (const [p, entry] of storedFiles) effectiveFacts.set(p, entry.facts)
    }
    let parsedFiles = 0
    let invalidatedFiles = deletedPaths.length

    const processReadSource = (item: DiscoveredFile, cached: StoredFileEntry | undefined, source: string): void => {
      const contentHash = shortHash(source)
      if (cached !== undefined && cached.contentHash === contentHash) {
        const refreshed: StoredFileEntry = {
          path: item.relPath,
          mtimeMs: item.mtimeMs,
          sizeBytes: item.sizeBytes,
          contentHash,
          facts: cached.facts,
        }
        upsertedEntries.push(refreshed)
        effectiveFacts.set(item.relPath, cached.facts)
        return
      }
      if (cached !== undefined) invalidatedFiles += 1
      parsedFiles += 1
      const facts = item.backend.parse(item.relPath, source)
      const nextEntry: StoredFileEntry = {
        path: item.relPath,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.sizeBytes,
        contentHash: facts.contentHash,
        facts,
      }
      upsertedEntries.push(nextEntry)
      effectiveFacts.set(item.relPath, facts)
    }

    if (options?.softDeadlineAt !== undefined) {
      for (const item of discovered) {
        control.throwIfAborted()
        if (performance.now() >= options.softDeadlineAt && effectiveFacts.size > 0) {
          hitDeadlineDuringParse = true
          break
        }
        const cached = storedFiles.get(item.relPath)
        if (cached !== undefined && cached.mtimeMs === item.mtimeMs && cached.sizeBytes === item.sizeBytes) {
          effectiveFacts.set(item.relPath, cached.facts)
          continue
        }
        const source = await readFile(item.absPath, { encoding: 'utf8', signal: control })
        processReadSource(item, cached, source)
      }
    } else {
      const staleItems: Array<{ readonly item: DiscoveredFile; readonly cached: StoredFileEntry | undefined }> = []
      for (const item of discovered) {
        const cached = storedFiles.get(item.relPath)
        if (cached !== undefined && cached.mtimeMs === item.mtimeMs && cached.sizeBytes === item.sizeBytes) {
          effectiveFacts.set(item.relPath, cached.facts)
        } else {
          staleItems.push({ item, cached })
        }
      }
      const sources = await mapConcurrent(staleItems, 32, control, ({ item }) =>
        readFile(item.absPath, { encoding: 'utf8', signal: control }))
      for (let i = 0; i < staleItems.length; i += 1) {
        const { item, cached } = defined(staleItems[i])
        processReadSource(item, cached, defined(sources[i]))
      }
    }

    if (hitDeadlineDuringParse) {
      for (const [p, entry] of storedFiles) {
        if (!effectiveFacts.has(p)) effectiveFacts.set(p, entry.facts)
      }
    }
    if (options?.isExtraRoot === true) {
      if (hitDeadlineDuringWalk || hitDeadlineDuringParse) this.incompleteExtraRoots.add(canonicalRoot)
      else this.incompleteExtraRoots.delete(canonicalRoot)
    }

    const prevMeta = store.loadWorkspaceMetadata()
    const mergedManifests = hitDeadlineDuringWalk
      ? new Map([...prevMeta.manifests, ...manifests])
      : manifests
    const mergedPkgRoots = hitDeadlineDuringWalk
      ? [...new Set([...prevMeta.packageRoots, ...packageRoots])]
      : packageRoots
    const manifestsChanged = prevMeta.manifests.size !== mergedManifests.size
      || [...mergedManifests.entries()].some(([k, v]) => prevMeta.manifests.get(k) !== v)
    if (manifestsChanged || prevMeta.packageRoots.length !== mergedPkgRoots.length) {
      store.saveWorkspaceMetadata(mergedManifests, mergedPkgRoots)
    }

    const needsGraphCompile = store.version === 0
      || options?.forceRebuild === true
      || options?.repartition === true
      || parsedFiles > 0
      || deletedPaths.length > 0
      || manifestsChanged

    let version = store.version
    if (needsGraphCompile) {
      const canReuseResolver = store.version > 0
        && options?.forceRebuild !== true
        && options?.repartition !== true
        && deletedPaths.length === 0
        && !manifestsChanged
        && !upsertedEntries.some(e => e.facts.language === 'cmake')
      version = await this.compileAndCommitWorkspace({
        canonicalRoot,
        store,
        allFacts: [...effectiveFacts.values()],
        upsertedEntries,
        deletedPaths,
        packageRoots: mergedPkgRoots,
        manifests: mergedManifests,
        repartition: options?.repartition === true,
        canReuseResolver,
        control,
        ...(externalResolver === undefined ? {} : { externalResolver }),
      })
    } else if (upsertedEntries.length > 0) {
      store.refreshFileMetadata(upsertedEntries)
    }

    return this.buildReport(canonicalRoot, store, version, parsedFiles, invalidatedFiles, startedAt)
  }

  override async updatePaths(
    workspaceRoot: string,
    changedPaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<CanvasIndexReport> {
    const control = this.assertActive(signal)
    const startedAt = performance.now()
    const canonicalRoot = await this.trackOp(this.canonicalWorkspaceRoot(workspaceRoot, control))

    return this.serializeWorkspace(canonicalRoot, async () => {
      const store = this.getOrOpenStore(canonicalRoot)
      if (store.version === 0) {
        const externalResolver = await this.buildExternalImportResolver(canonicalRoot, control)
        return this.indexWorkspaceLocked(canonicalRoot, store, undefined, startedAt, control, externalResolver)
      }

      const candidateTargets: Array<{ readonly abs: string; readonly rel: string }> = []
      const seenRel = new Set<string>()
      for (const rawChanged of changedPaths) {
        const abs = resolve(canonicalRoot, rawChanged)
        if (isPathOutsideRoot(canonicalRoot, abs)) continue
        const rel = toPosixPath(relative(canonicalRoot, abs))
        if (rel.length === 0 || this.isIgnoredRelPath(rel)) {
          continue
        }
        if (seenRel.has(rel)) continue
        seenRel.add(rel)
        candidateTargets.push({ abs, rel })
      }

      const inspected = await mapConcurrent(candidateTargets, 32, control, async ({ abs, rel }) => {
        let fileStat: Awaited<ReturnType<typeof stat>> | null = null
        let realTarget = abs
        try {
          realTarget = normalizeDriveCase(await realpath(abs))
          if (isPathOutsideRoot(canonicalRoot, realTarget)) {
            return { rel, exists: false as const, fileStat: null, manifestText: undefined, sourceText: undefined, backend: undefined }
          }
          fileStat = await stat(realTarget)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (fileStat === null || !fileStat.isFile()) {
          return { rel, exists: false as const, fileStat: null, manifestText: undefined, sourceText: undefined, backend: undefined }
        }
        const fileName = posix.basename(rel)
        const lowerName = fileName.toLowerCase()
        const needsManifestContent = isResolverManifestFilename(lowerName) || isProjectCheckManifestFilename(lowerName)
        const manifestText = needsManifestContent && fileStat.size <= 262_144
          ? await readFile(realTarget, { encoding: 'utf8', signal: control })
          : (!needsManifestContent && isProjectCheckPresenceFilename(lowerName) ? '' : undefined)
        const backend = fileStat.size <= this.resolvedConfig.maxFileBytes ? this.resolveBackendForFilename(fileName) : undefined
        const sourceText = backend !== undefined
          ? await readFile(realTarget, { encoding: 'utf8', signal: control })
          : undefined
        return { rel, exists: true as const, fileStat, manifestText, sourceText, backend }
      })

      const storedFiles = store.loadStoredFiles()
      const meta = store.loadWorkspaceMetadata()
      const packageRootsSet = new Set(meta.packageRoots)
      let metadataMutated = false
      const deletedPaths: string[] = []
      const upsertedEntries: StoredFileEntry[] = []
      let parsedFiles = 0
      let invalidatedFiles = 0

      for (const item of inspected) {
        const { rel, exists, fileStat, manifestText, sourceText, backend } = item
        if (!exists) {
          if (meta.manifests.delete(rel)) metadataMutated = true
          if (storedFiles.delete(rel)) {
            deletedPaths.push(rel)
            invalidatedFiles += 1
          }
          continue
        }

        const lowerName = posix.basename(rel).toLowerCase()
        if (PACKAGE_MANIFEST_NAMES.has(lowerName) && posix.dirname(rel) !== '.') {
          const pkgDir = posix.dirname(rel)
          if (!packageRootsSet.has(pkgDir)) {
            packageRootsSet.add(pkgDir)
            metadataMutated = true
          }
        }
        if (manifestText !== undefined && meta.manifests.get(rel) !== manifestText) {
          meta.manifests.set(rel, manifestText)
          metadataMutated = true
        }

        if (backend === undefined || sourceText === undefined) {
          if (storedFiles.delete(rel)) {
            deletedPaths.push(rel)
            invalidatedFiles += 1
          }
          continue
        }

        const contentHash = shortHash(sourceText)
        const prev = storedFiles.get(rel)
        if (prev !== undefined && prev.contentHash === contentHash) continue

        if (prev !== undefined) invalidatedFiles += 1
        parsedFiles += 1
        const facts = backend.parse(rel, sourceText)
        const entry: StoredFileEntry = {
          path: rel,
          mtimeMs: fileStat.mtimeMs,
          sizeBytes: fileStat.size,
          contentHash: facts.contentHash,
          facts,
        }
        storedFiles.set(rel, entry)
        upsertedEntries.push(entry)
      }

      if (parsedFiles === 0 && deletedPaths.length === 0 && !metadataMutated) {
        return this.buildReport(canonicalRoot, store, store.version, 0, 0, startedAt)
      }

      const packageRoots = [...packageRootsSet].sort()
      if (metadataMutated) {
        store.saveWorkspaceMetadata(meta.manifests, packageRoots)
      }

      const externalResolver = await this.buildExternalImportResolver(canonicalRoot, control)
      const canReuseResolver = deletedPaths.length === 0
        && !metadataMutated
        && !upsertedEntries.some(e => e.facts.language === 'cmake')
      const nextVersion = await this.compileAndCommitWorkspace({
        canonicalRoot,
        store,
        allFacts: [...storedFiles.values()].map(e => e.facts),
        upsertedEntries,
        deletedPaths,
        packageRoots,
        manifests: meta.manifests,
        repartition: false,
        canReuseResolver,
        control,
        ...(externalResolver === undefined ? {} : { externalResolver }),
      })
      return this.buildReport(canonicalRoot, store, nextVersion, parsedFiles, invalidatedFiles, startedAt)
    })
  }

  private async ensureStoreReady(workspaceRoot: string, signal?: AbortSignal): Promise<SqliteCanvasStore> {
    const control = this.assertActive(signal)
    const canonicalRoot = await this.trackOp(this.canonicalWorkspaceRoot(workspaceRoot, control))
    const store = this.getOrOpenStore(canonicalRoot)
    if (store.version === 0) {
      await this.indexWorkspace(canonicalRoot, { signal: control })
    }
    return store
  }

  private async ensureExtraStoreReady(
    canonicalExtraRoot: string,
    signal: AbortSignal,
  ): Promise<SqliteCanvasStore> {
    const store = this.getOrOpenStore(canonicalExtraRoot)
    if (store.version > 0 && !this.incompleteExtraRoots.has(canonicalExtraRoot)) return store
    await this.indexWorkspace(canonicalExtraRoot, {
      signal,
      maxFiles: this.resolvedConfig.maxExtraRootFiles,
      softDeadlineAt: performance.now() + this.resolvedConfig.extraRootIndexTimeoutMs,
      isExtraRoot: true,
    })
    return store
  }

  private async resolveExtraRoots(primaryCanonicalRoot: string, signal: AbortSignal): Promise<readonly ResolvedExtraRoot[]> {
    const candidates = [...this.resolvedConfig.extraRoots, ...readHeadlessAdditionalRoots(this.ctx)]
    if (candidates.length === 0) return []
    const canonicals: string[] = []
    const seen = new Set<string>([primaryCanonicalRoot])
    for (const raw of candidates) {
      signal.throwIfAborted()
      try {
        const canonical = await this.canonicalWorkspaceRoot(raw, signal)
        if (!seen.has(canonical)) {
          seen.add(canonical)
          canonicals.push(canonical)
        }
      } catch (error) {
        /* v8 ignore next -- mid-realpath cancellation propagates unchanged. */
        if ((error as Error).name === 'AbortError') throw error
      }
    }
    const baseCounts = new Map<string, number>()
    const rawBases = canonicals.map(root => basename(root).replaceAll(/[^A-Za-z0-9._-]/gu, '_'))
    for (const base of rawBases) {
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
    }
    return canonicals.map((canonicalRoot, idx) => {
      const base = defined(rawBases[idx])
      const alias = defined(baseCounts.get(base)) > 1
        ? `${base}_${shortHash(canonicalRoot).slice(0, 6)}`
        : base
      return { alias, canonicalRoot }
    })
  }

  private buildReport(
    workspaceRoot: string,
    store: SqliteCanvasStore,
    version: number,
    parsedFiles: number,
    invalidatedFiles: number,
    startedAt: number,
  ): CanvasIndexReport {
    return {
      workspaceRoot,
      version,
      ...store.summaryCounts(),
      parsedFiles,
      invalidatedFiles,
      durationMs: Math.round(performance.now() - startedAt),
    }
  }

  private async findExtraStore(
    primaryRoot: string,
    alias: string,
    control: AbortSignal,
  ): Promise<{ readonly alias: string; readonly store: SqliteCanvasStore } | undefined> {
    const extras = await this.resolveExtraRoots(primaryRoot, control)
    const matched = extras.find(item => item.alias === alias)
    if (matched === undefined) return undefined
    return { alias: matched.alias, store: await this.ensureExtraStoreReady(matched.canonicalRoot, control) }
  }

  private async resolveNodeTarget(
    workspaceRoot: string,
    id: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<{ readonly store: SqliteCanvasStore; readonly nodeId: CanvasNodeId; readonly alias?: string }> {
    const control = this.assertActive(signal)
    const primaryStore = await this.ensureStoreReady(workspaceRoot, control)
    const qualified = parseQualifiedNodeId(id)
    if (qualified === undefined) return { store: primaryStore, nodeId: id }
    const found = await this.findExtraStore(primaryStore.workspaceRoot, qualified.alias, control)
    if (found === undefined) {
      throw new CanvasError(`canvas node "${id}" does not exist in any indexed extra root`, 'CANVAS_NODE_NOT_FOUND')
    }
    return { store: found.store, nodeId: qualified.innerId, alias: found.alias }
  }

  override getSnapshot(
    workspaceRoot: string,
    signal?: AbortSignal,
    options?: { readonly attention?: Readonly<Record<string, number>> },
  ): Promise<CanvasWorkspaceSnapshot> {
    return this.trackOp((async () => {
      const store = await this.ensureStoreReady(workspaceRoot, signal)
      const mapText = renderSystemMap(store, {
        maxMapBlocks: this.resolvedConfig.maxMapBlocks,
        ...(options?.attention === undefined ? {} : { attention: options.attention }),
      })
      return {
        workspaceRoot: store.workspaceRoot,
        version: store.version,
        mapText,
        mapTokens: estimateTokens(mapText),
        staleNodes: store.getStaleNodeIds(),
      }
    })())
  }

  override getSubgraph(
    workspaceRoot: string,
    scope?: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<CanvasSubgraph> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const targetId = scope ?? brandString<CanvasNodeId>('sys:')
      const target = await this.resolveNodeTarget(workspaceRoot, targetId, control)
      const sub = target.store.getSubgraph(target.nodeId)
      if (target.alias === undefined) return sub
      const alias = target.alias
      return {
        indexVersion: sub.indexVersion,
        scope: qualifyNodeId(alias, sub.scope),
        breadcrumbs: sub.breadcrumbs.map(b => ({ ...b, id: qualifyNodeId(alias, b.id) })),
        nodes: sub.nodes.map(n => ({ ...n, id: qualifyNodeId(alias, n.id) })),
        edges: sub.edges.map(e => ({ ...e, from: qualifyNodeId(alias, e.from), to: qualifyNodeId(alias, e.to) })),
        blockLinks: sub.blockLinks.map(l => ({ ...l, from: qualifyNodeId(alias, l.from), to: qualifyNodeId(alias, l.to) })),
      }
    })())
  }

  override computeAttention(
    workspaceRoot: string,
    seeds: readonly CanvasFocusSeed[],
    options?: { readonly damping?: number; readonly limit?: number; readonly signal?: AbortSignal },
  ): Promise<Readonly<Record<string, number>>> {
    return this.trackOp((async () => {
      const control = this.assertActive(options?.signal)
      const store = await this.ensureStoreReady(workspaceRoot, control)
      return computeGraphAttention(store, store.workspaceRoot, seeds, {
        ...(options?.damping === undefined ? {} : { damping: options.damping }),
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        signal: control,
      })
    })())
  }

  override resolveFocus(request: CanvasFocusRequest): CanvasFocusSpec {
    this.assertActive()
    const workspaceRoot = requireNonEmpty(request.workspaceRoot, 'focus workspaceRoot must not be empty')
    const query = requireNonEmpty(request.query, 'focus query must not be empty')
    const rawBudget = request.budgetTokens ?? this.resolvedConfig.defaultFocusBudgetTokens
    assertMinInt('focus budgetTokens', rawBudget, 100)
    const rawHops = request.hops ?? 2
    assertMinInt('focus hops', rawHops, 1)
    const lines = normalizeOptionalLineRange(request.lines, 'focus')
    return {
      workspaceRoot, query, seeds: request.seeds ?? [],
      budgetTokens: Math.min(rawBudget, this.resolvedConfig.maxFocusBudgetTokens),
      hops: Math.min(rawHops, this.resolvedConfig.maxTraceHops),
      maxLevel: request.maxLevel ?? 'source',
      maxSourceTokens: this.resolvedConfig.maxSourceTokens,
      ...(lines === undefined ? {} : { lines }),
    }
  }

  override focus(spec: CanvasFocusSpec, signal?: AbortSignal): Promise<CanvasFocusResult> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const qualifiedQuery = parseQualifiedNodeId(brandString<CanvasNodeId>(spec.query))
      if (qualifiedQuery !== undefined) {
        const target = await this.resolveNodeTarget(spec.workspaceRoot, brandString<CanvasNodeId>(spec.query), control)
        const innerSpec = { ...spec, workspaceRoot: target.store.workspaceRoot, query: target.nodeId }
        const innerRes = await executeFocus(innerSpec, target.store, control)
        return qualifyFocusResult(defined(target.alias), innerRes, { query: spec.query })
      }
      const store = await this.ensureStoreReady(spec.workspaceRoot, control)
      const primaryRes = await executeFocus({ ...spec, workspaceRoot: store.workspaceRoot }, store, control)
      if (primaryRes.items.length > 0) return primaryRes
      for (const extra of await this.resolveExtraRoots(store.workspaceRoot, control)) {
        control.throwIfAborted()
        const extraStore = await this.ensureExtraStoreReady(extra.canonicalRoot, control)
        const extraRes = await executeFocus({ ...spec, workspaceRoot: extraStore.workspaceRoot }, extraStore, control)
        if (extraRes.items.length > 0) return qualifyFocusResult(extra.alias, extraRes, { indexVersion: store.version })
      }
      return primaryRes
    })())
  }

  override getNode(
    workspaceRoot: string,
    id: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<CanvasNode | undefined> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const primaryStore = await this.ensureStoreReady(workspaceRoot, control)
      const qualified = parseQualifiedNodeId(id)
      if (qualified === undefined) return primaryStore.getNode(id)
      const found = await this.findExtraStore(primaryStore.workspaceRoot, qualified.alias, control)
      const node = found?.store.getNode(qualified.innerId)
      return node === undefined ? undefined : { ...node, id: qualifyNodeId(qualified.alias, node.id) }
    })())
  }

  override getEdges(
    workspaceRoot: string,
    id: CanvasNodeId,
    options?: {
      readonly type?: CanvasEdgeType
      readonly dir?: CanvasEdgeDirection
      readonly signal?: AbortSignal
    },
  ): Promise<readonly CanvasEdge[]> {
    return this.trackOp((async () => {
      const target = await this.resolveNodeTarget(workspaceRoot, id, options?.signal)
      const edges = target.store.getEdges(target.nodeId, options)
      if (target.alias === undefined) return edges
      const alias = target.alias
      return edges.map(e => ({
        ...e,
        from: qualifyNodeId(alias, e.from),
        to: qualifyNodeId(alias, e.to),
      }))
    })())
  }

  override distance(
    workspaceRoot: string,
    a: CanvasNodeId,
    b: CanvasNodeId,
    maxHops = 6,
    signal?: AbortSignal,
  ): Promise<number> {
    return this.trackOp((async () => {
      const store = await this.ensureStoreReady(workspaceRoot, signal)
      const clampedHops = Math.max(1, Math.min(20, Math.trunc(maxHops)))
      return store.distance(a, b, clampedHops)
    })())
  }

  override distancesFrom(
    workspaceRoot: string,
    roots: readonly CanvasNodeId[],
    targets: readonly CanvasNodeId[],
    maxHops = 6,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<CanvasNodeId, number>> {
    return this.trackOp((async () => {
      const store = await this.ensureStoreReady(workspaceRoot, signal)
      const clampedHops = Math.max(1, Math.min(20, Math.trunc(maxHops)))
      return store.distancesFrom(roots, targets, clampedHops)
    })())
  }

  override resolveSearch(request: CanvasSearchRequest): CanvasSearchSpec {
    this.assertActive()
    const workspaceRoot = requireNonEmpty(request.workspaceRoot, 'search workspaceRoot must not be empty')
    const query = requireNonEmpty(request.query, 'search query must not be empty')
    const rawLimit = request.limit ?? this.resolvedConfig.defaultSearchLimit
    assertMinInt('search limit', rawLimit, 1)
    const within = request.within?.trim()
    return {
      workspaceRoot, query,
      kinds: request.kinds === undefined ? [] : [...new Set(request.kinds)],
      limit: Math.min(rawLimit, this.resolvedConfig.maxSearchLimit),
      mode: request.mode ?? 'hybrid',
      ...(within === undefined || within.length === 0 ? {} : { within: brandString<CanvasNodeId>(within) }),
    }
  }

  override search(spec: CanvasSearchSpec, signal?: AbortSignal): Promise<CanvasSearchResult> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const store = await this.ensureStoreReady(spec.workspaceRoot, control)
      const qualifiedWithin = spec.within === undefined ? undefined : parseQualifiedNodeId(spec.within)
      if (qualifiedWithin !== undefined) {
        const found = await this.findExtraStore(store.workspaceRoot, qualifiedWithin.alias, control)
        if (found === undefined) return { indexVersion: store.version, hits: [], truncated: false, total: 0 }
        const res = found.store.search({ ...spec, workspaceRoot: found.store.workspaceRoot, within: qualifiedWithin.innerId })
        return { ...res, hits: res.hits.map(hit => ({ ...hit, id: qualifyNodeId(found.alias, hit.id) })) }
      }

      const primaryRes = store.search({ ...spec, workspaceRoot: store.workspaceRoot })
      if (spec.within !== undefined) return primaryRes

      const extras = await this.resolveExtraRoots(store.workspaceRoot, control)
      if (extras.length === 0) return primaryRes

      const mergedHits = [...primaryRes.hits]
      let total = primaryRes.total
      for (const extra of extras) {
        control.throwIfAborted()
        const extraStore = await this.ensureExtraStoreReady(extra.canonicalRoot, control)
        const extraRes = extraStore.search({ ...spec, workspaceRoot: extraStore.workspaceRoot })
        total += extraRes.total
        for (const hit of extraRes.hits) {
          mergedHits.push({ ...hit, id: qualifyNodeId(extra.alias, hit.id) })
        }
      }
      mergedHits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      const hits = mergedHits.slice(0, spec.limit)
      return {
        indexVersion: primaryRes.indexVersion,
        hits,
        truncated: total > spec.limit,
        total,
      }
    })())
  }

  override resolveUnfold(request: CanvasUnfoldRequest): CanvasUnfoldSpec {
    this.assertActive()
    const workspaceRoot = requireNonEmpty(request.workspaceRoot, 'unfold workspaceRoot must not be empty')
    const node = requireNonEmpty(request.node, 'unfold node identifier must not be empty')
    const reason = requireNonEmpty(request.reason, 'unfold reason must not be empty')
    const lines = normalizeOptionalLineRange(request.lines, 'unfold')
    return {
      workspaceRoot, node: brandString<CanvasNodeId>(node), reason, maxSourceTokens: this.resolvedConfig.maxSourceTokens,
      ...(request.to === undefined ? {} : { to: request.to }),
      ...(lines === undefined ? {} : { lines }),
    }
  }

  override unfold(spec: CanvasUnfoldSpec, signal?: AbortSignal): Promise<CanvasUnfoldResult> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const target = await this.resolveNodeTarget(spec.workspaceRoot, spec.node, control)
      const result = await executeUnfold(
        { ...spec, workspaceRoot: target.store.workspaceRoot, node: target.nodeId },
        target.store, control, { maxMapBlocks: this.resolvedConfig.maxMapBlocks },
      )
      if (target.alias === undefined) return result
      const alias = target.alias
      return {
        ...result,
        node: qualifyNodeId(alias, result.node),
        ...(result.suggestedSegments === undefined
          ? {}
          : { suggestedSegments: result.suggestedSegments.map(s => qualifyNodeId(alias, s)) }),
      }
    })())
  }

  override resolveTrace(request: CanvasTraceRequest): CanvasTraceSpec {
    this.assertActive()
    const workspaceRoot = requireNonEmpty(request.workspaceRoot, 'trace workspaceRoot must not be empty')
    const node = requireNonEmpty(request.node, 'trace node identifier must not be empty')
    const rawHops = request.hops ?? 1
    assertMinInt('trace hops', rawHops, 1)
    return {
      workspaceRoot, node: brandString<CanvasNodeId>(node), dir: request.dir ?? 'both',
      hops: Math.min(rawHops, this.resolvedConfig.maxTraceHops), at: request.at ?? 'symbol',
      maxNeighbors: this.resolvedConfig.maxTraceNeighbors,
      ...(request.edge === undefined ? {} : { edge: request.edge }),
    }
  }

  override trace(spec: CanvasTraceSpec, signal?: AbortSignal): Promise<CanvasTraceResult> {
    return this.trackOp((async () => {
      const control = this.assertActive(signal)
      const target = await this.resolveNodeTarget(spec.workspaceRoot, spec.node, control)
      let view: Pick<GraphReadView, 'version' | 'getNode' | 'getEdges' | 'getBlockLinks' | 'getHyperedges'> = target.store
      if (target.alias === undefined) {
        const extras = await this.resolveExtraRoots(target.store.workspaceRoot, control)
        if (extras.length > 0) {
          const extraStoreByAlias = new Map<string, SqliteCanvasStore>()
          for (const extra of extras) {
            extraStoreByAlias.set(extra.alias, await this.ensureExtraStoreReady(extra.canonicalRoot, control))
          }
          view = {
            version: target.store.version,
            getNode: (id: CanvasNodeId) => {
              const qual = parseQualifiedNodeId(id)
              if (qual === undefined) return target.store.getNode(id)
              const inner = extraStoreByAlias.get(qual.alias)?.getNode(qual.innerId)
              return inner === undefined ? undefined : {
                ...inner, id: qualifyNodeId(qual.alias, inner.id),
                parent: inner.parent === null ? null : qualifyNodeId(qual.alias, inner.parent),
              }
            },
            getEdges: (id: CanvasNodeId) => {
              const qual = parseQualifiedNodeId(id)
              if (qual === undefined) return target.store.getEdges(id)
              return (extraStoreByAlias.get(qual.alias)?.getEdges(qual.innerId) ?? []).map(e => ({
                ...e, from: qualifyNodeId(qual.alias, e.from), to: qualifyNodeId(qual.alias, e.to),
              }))
            },
            getBlockLinks: target.store.getBlockLinks.bind(target.store),
            getHyperedges: target.store.getHyperedges.bind(target.store),
          }
        }
      }
      const result = executeTrace({ ...spec, workspaceRoot: target.store.workspaceRoot, node: target.nodeId }, view, control)
      if (target.alias === undefined) return result
      const alias = target.alias
      return {
        ...result, root: qualifyNodeId(alias, result.root),
        neighbors: result.neighbors.map(nb => ({ ...nb, id: qualifyNodeId(alias, nb.id) })),
        edges: result.edges.map(e => ({ ...e, from: qualifyNodeId(alias, e.from), to: qualifyNodeId(alias, e.to) })),
        hyperedges: result.hyperedges.map(he => ({ ...he, members: he.members.map(m => ({ ...m, node: qualifyNodeId(alias, m.node) })) })),
      }
    })())
  }

  override async setSummary(workspaceRoot: string, node: CanvasNodeId, summary: string, signal?: AbortSignal): Promise<CanvasNode> {
    const control = this.assertActive(signal)
    if (summary.trim().length === 0) throw new CanvasError('summary text must not be empty', 'CANVAS_INVALID_ARGUMENT')
    const store = await this.ensureStoreReady(workspaceRoot, control)
    return this.serializeWorkspace(store.workspaceRoot, () => Promise.resolve(store.setSummary(node, summary)))
  }

  private buildSummaryPrompt(node: CanvasNode, store: SqliteCanvasStore): string {
    if (node.kind === 'system') {
      const blocks = store.getBlockNodes().slice(0, 32).map(block => `- ${block.id}: ${defined(block.repr.contract).responsibility}`)
      return ['Summarize this repository architecture in one concise English sentence (<= 24 words).', 'Output only the sentence with no markdown or preamble.', ...blocks].join('\n')
    }
    const contract = defined(node.repr.contract)
    const exportsList = contract.publicApi.slice(0, 12).join(', ')
    const depsList = contract.dependsOn.slice(0, 8).join(', ')
    return [
      `Summarize the responsibility of code block ${node.id} in one concise English sentence (<= 24 words).`,
      'Output only the sentence with no markdown or preamble.',
      `Members: ${node.members.slice(0, 16).join(', ')}`,
      ...(exportsList.length > 0 ? [`Exports: ${exportsList}`] : []),
      ...(depsList.length > 0 ? [`Dependencies: ${depsList}`] : []),
    ].join('\n')
  }

  private async generateOneSummary(
    llm: NonNullable<Context['llm']>, node: CanvasNode, store: SqliteCanvasStore, provider: string, model: string, signal: AbortSignal,
  ): Promise<string> {
    const options: GenerateOptions = {
      provider, model, maxTokens: this.resolvedConfig.summaryMaxTokens, purpose: 'canvas-summary', signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: this.buildSummaryPrompt(node, store) }] }],
    }
    const deltas = new Map<number, string>()
    const finished = new Map<number, string>()
    let finishReason: FinishReason | undefined
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'text-delta') deltas.set(chunk.index, (deltas.get(chunk.index) ?? '') + chunk.text)
      else if (chunk.type === 'block-end' && chunk.block.type === 'text') finished.set(chunk.index, chunk.block.text)
      else if (chunk.type === 'finish') finishReason = chunk.reason
    }
    if (finishReason?.kind === 'aborted') {
      if (signal.aborted) throw signal.reason
      throw new CanvasError(finishReason.failure.message, 'CANVAS_INDEX_FAILED')
    }
    if (finishReason?.kind === 'error') throw new CanvasError(finishReason.failure.message, 'CANVAS_INDEX_FAILED')
    const sourceMap = finished.size > 0 ? finished : deltas
    return [...sourceMap.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join(' ').replaceAll(/\s+/gu, ' ').trim()
  }

  override async refreshSummaries(
    workspaceRoot: string,
    options?: {
      readonly nodeIds?: readonly CanvasNodeId[]
      readonly force?: boolean
      readonly fallbackRoute?: { readonly provider: string; readonly model: string }
      readonly signal?: AbortSignal
    },
  ): Promise<CanvasSummaryRefreshReport> {
    const control = this.assertActive(options?.signal)
    const store = await this.ensureStoreReady(workspaceRoot, control)
    return this.serializeWorkspace(store.workspaceRoot, async () => {
      const filter = options?.nodeIds === undefined ? undefined : new Set(options.nodeIds)
      const force = options?.force === true
      const blockTargets = store.getBlockNodes().filter(
        node => (filter === undefined || filter.has(node.id)) && (force || node.stale || node.summaryBasis !== node.subtreeHash),
      )
      const sysId = brandString<CanvasNodeId>('sys:')
      const sysNode = store.getNode(sysId)
      const includeSys = sysNode !== undefined && (filter === undefined || filter.has(sysId))
      const sysInitiallyDue = includeSys && (force || sysNode.stale || sysNode.summaryBasis !== sysNode.subtreeHash)

      const llm = this.ctx.get('llm')
      const provider = this.resolvedConfig.summaryProvider ?? options?.fallbackRoute?.provider
      const model = this.resolvedConfig.summaryModel ?? options?.fallbackRoute?.model
      if (llm === undefined || provider === undefined || model === undefined || provider.length === 0 || model.length === 0) {
        return {
          workspaceRoot: store.workspaceRoot, version: store.version, updated: 0,
          skipped: blockTargets.length + (sysInitiallyDue ? 1 : 0), updatedNodes: [],
        }
      }

      const cappedBlocks = blockTargets.slice(0, this.resolvedConfig.maxSummaryNodesPerPass)
      const updatedNodes: CanvasNodeId[] = []
      let skipped = Math.max(0, blockTargets.length - cappedBlocks.length)
      for (const block of cappedBlocks) {
        control.throwIfAborted()
        const text = await this.generateOneSummary(llm, block, store, provider, model, control)
        if (text.length === 0) { skipped += 1; continue }
        store.setSummary(block.id, text)
        updatedNodes.push(block.id)
      }

      if (includeSys && (sysInitiallyDue || updatedNodes.length > 0)) {
        control.throwIfAborted()
        const text = await this.generateOneSummary(llm, sysNode, store, provider, model, control)
        if (text.length === 0) skipped += 1
        else { store.setSummary(sysNode.id, text); updatedNodes.push(sysNode.id) }
      }

      return { workspaceRoot: store.workspaceRoot, version: store.version, updated: updatedNodes.length, skipped, updatedNodes }
    })
  }
}

export default CanvasIndexerService
