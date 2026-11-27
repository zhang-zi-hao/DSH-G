/**
 * Concrete `ctx.canvas` provider (`@deepseek-ai/dsh-canvas-indexer`) combining multi-language
 * static parsing (TypeScript/JavaScript, Python, Go, Rust, C/C++), optional `ctx.lsp` cross-file
 * call enrichment, and workspace-isolated `node:sqlite` FTS5 graph persistence.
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
  type CanvasIndexReport,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasSearchRequest,
  type CanvasSearchResult,
  type CanvasSearchSpec,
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
import { pythonLanguageBackend } from './backends/python.ts'
import { typescriptLanguageBackend } from './backends/typescript.ts'
import { defined, estimateTokens, shortHash, type CanvasLanguageBackend, type FileFacts } from './facts.ts'
import { buildCanvasGraph } from './graph-builder.ts'
import { executeTrace, executeUnfold, renderSystemMap } from './render.ts'
import { SqliteCanvasStore, type StoredFileEntry } from './sqlite-store.ts'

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
])

const PACKAGE_MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'go.mod',
  'Cargo.toml',
])

/** Deployment configuration for `@deepseek-ai/dsh-canvas-indexer`. */
export interface Config {
  /**
   * Optional directory holding workspace SQLite databases (`<storeDir>/<workspaceKey>/canvas.db`),
   * or `':memory:'` for ephemeral in-memory indexes. Defaults to `$DSH_HOME/cache/canvas/<workspaceKey>/canvas.db`.
   */
  storeDir?: string
  /** Optional explicit Harness home override used when `storeDir` is omitted. */
  dshHome?: string
  /** Additional directory or basename patterns skipped during workspace discovery. */
  ignore?: string[]
  /** Minimum symbol count before merging a small directory block into its parent. Defaults to `12`. */
  minBlockSymbols?: number
  /** Symbol threshold above which a directory block splits into deterministic sub-clusters. Defaults to `400`. */
  clusterThreshold?: number
  /** Deterministic clustering seed. Defaults to `42`. */
  clusterSeed?: number
  /** Function line-count threshold above which `seg:*@k` segments are created. Defaults to `150`. */
  segmentFunctionOverLines?: number
  /** Maximum source file size in bytes indexed statically; larger generated files are skipped. Defaults to `1048576` (1 MiB). */
  maxFileBytes?: number
  /** Default hit limit for `canvas_search` when omitted by the caller. Defaults to `15`. */
  defaultSearchLimit?: number
  /** Maximum hit limit allowed for `canvas_search`. Defaults to `50`. */
  maxSearchLimit?: number
  /** Maximum estimated tokens returned by one unwindowed `source` unfold before requiring segments/lines. Defaults to `3000`. */
  maxSourceTokens?: number
  /** Maximum hop distance allowed in `canvas_trace`. Defaults to `3`. */
  maxTraceHops?: number
  /** Maximum neighbor nodes returned in one `canvas_trace` response. Defaults to `40`. */
  maxTraceNeighbors?: number
  /** Enable opportunistic cross-file call enrichment via `ctx.lsp` when a language provider is mounted. Defaults to `false`. */
  enableLspEnrichment?: boolean
  /** Optional `ctx.llm` provider route used by `refreshSummaries` for bottom-up L1/L0 summaries. */
  summaryProvider?: string
  /** Optional `ctx.llm` model identifier paired with `summaryProvider` for `refreshSummaries`. */
  summaryModel?: string
  /** Maximum output tokens requested per node summary in `refreshSummaries`. Defaults to `256`. */
  summaryMaxTokens?: number
}

interface ResolvedIndexerConfig {
  readonly storeDir?: string
  readonly dshHome?: string
  readonly ignore: ReadonlySet<string>
  readonly minBlockSymbols: number
  readonly clusterThreshold: number
  readonly clusterSeed: number
  readonly segmentFunctionOverLines: number
  readonly maxFileBytes: number
  readonly defaultSearchLimit: number
  readonly maxSearchLimit: number
  readonly maxSourceTokens: number
  readonly maxTraceHops: number
  readonly maxTraceNeighbors: number
  readonly enableLspEnrichment: boolean
  readonly summaryProvider?: string
  readonly summaryModel?: string
  readonly summaryMaxTokens: number
}

function assertPositiveInt(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CanvasError(`canvas-indexer: ${field} must be a positive integer`, 'CANVAS_INVALID_ARGUMENT')
  }
}

function resolveIndexerConfig(config: Config): ResolvedIndexerConfig {
  const minBlockSymbols = config.minBlockSymbols ?? 12
  const clusterThreshold = config.clusterThreshold ?? 400
  const clusterSeed = config.clusterSeed ?? 42
  const segmentFunctionOverLines = config.segmentFunctionOverLines ?? 150
  const maxFileBytes = config.maxFileBytes ?? 1_048_576
  const defaultSearchLimit = config.defaultSearchLimit ?? 15
  const maxSearchLimit = config.maxSearchLimit ?? 50
  const maxSourceTokens = config.maxSourceTokens ?? 3_000
  const maxTraceHops = config.maxTraceHops ?? 3
  const maxTraceNeighbors = config.maxTraceNeighbors ?? 40
  const summaryMaxTokens = config.summaryMaxTokens ?? 256
  const summaryProvider = config.summaryProvider?.trim()
  const summaryModel = config.summaryModel?.trim()

  assertPositiveInt('minBlockSymbols', minBlockSymbols)
  assertPositiveInt('clusterThreshold', clusterThreshold)
  if (!Number.isSafeInteger(clusterSeed)) {
    throw new CanvasError('canvas-indexer: clusterSeed must be a safe integer', 'CANVAS_INVALID_ARGUMENT')
  }
  assertPositiveInt('segmentFunctionOverLines', segmentFunctionOverLines)
  assertPositiveInt('maxFileBytes', maxFileBytes)
  assertPositiveInt('defaultSearchLimit', defaultSearchLimit)
  assertPositiveInt('maxSearchLimit', maxSearchLimit)
  if (defaultSearchLimit > maxSearchLimit) {
    throw new CanvasError('canvas-indexer: defaultSearchLimit must not exceed maxSearchLimit', 'CANVAS_INVALID_ARGUMENT')
  }
  assertPositiveInt('maxSourceTokens', maxSourceTokens)
  assertPositiveInt('maxTraceHops', maxTraceHops)
  assertPositiveInt('maxTraceNeighbors', maxTraceNeighbors)
  assertPositiveInt('summaryMaxTokens', summaryMaxTokens)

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
    const trimmed = item.trim()
    if (trimmed.length > 0) ignore.add(trimmed)
  }

  return {
    ignore,
    minBlockSymbols,
    clusterThreshold,
    clusterSeed,
    segmentFunctionOverLines,
    maxFileBytes,
    defaultSearchLimit,
    maxSearchLimit,
    maxSourceTokens,
    maxTraceHops,
    maxTraceNeighbors,
    enableLspEnrichment: config.enableLspEnrichment ?? false,
    summaryMaxTokens,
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
    clusterSeed: z.number().step(1).default(42),
    segmentFunctionOverLines: z.number().step(1).min(20).default(150),
    maxFileBytes: z.number().step(1).min(1024).default(1_048_576),
    defaultSearchLimit: z.number().step(1).min(1).default(15),
    maxSearchLimit: z.number().step(1).min(1).default(50),
    maxSourceTokens: z.number().step(1).min(100).default(3_000),
    maxTraceHops: z.number().step(1).min(1).max(6).default(3),
    maxTraceNeighbors: z.number().step(1).min(1).default(40),
    enableLspEnrichment: z.boolean().default(false),
    summaryProvider: z.string(),
    summaryModel: z.string(),
    summaryMaxTokens: z.number().step(1).min(32).default(256),
  })

  private readonly resolvedConfig: ResolvedIndexerConfig
  private readonly backendsById = new Map<string, CanvasLanguageBackend>()
  private readonly backendsByExt = new Map<string, CanvasLanguageBackend>()
  private readonly stores = new Map<string, SqliteCanvasStore>()
  private readonly workspaceLocks = new Map<string, Promise<void>>()
  private readonly operations = new Set<Promise<unknown>>()
  private readonly lifecycle = new AbortController()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this.resolvedConfig = resolveIndexerConfig(config)
    for (const builtin of [
      typescriptLanguageBackend,
      pythonLanguageBackend,
      goLanguageBackend,
      rustLanguageBackend,
      cppLanguageBackend,
    ]) {
      this.registerLanguageBackend(builtin)
    }
    ctx.effect(() => async () => {
      this.lifecycle.abort(new CanvasError('canvas-indexer service disposed', 'CANVAS_UNAVAILABLE'))
      await Promise.allSettled(this.operations)
      for (const store of this.stores.values()) {
        store.close()
      }
      this.stores.clear()
    })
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

    this.backendsById.set(id, backend)
    for (const ext of normalizedExts) {
      this.backendsByExt.set(ext, backend)
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.backendsById.delete(id)
      for (const ext of normalizedExts) {
        this.backendsByExt.delete(ext)
      }
    }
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

  private async canonicalWorkspaceRoot(rawRoot: string, signal: AbortSignal): Promise<string> {
    if (rawRoot.trim().length === 0) {
      throw new CanvasError('workspaceRoot must be a non-empty path', 'CANVAS_INVALID_ARGUMENT')
    }
    let resolvedPath: string
    try {
      resolvedPath = await realpath(resolve(rawRoot))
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
  ): Promise<{ files: DiscoveredFile[]; packageRoots: string[] }> {
    const files: DiscoveredFile[] = []
    const packageRoots: string[] = []
    const queue: string[] = [canonicalRoot]

    for (const dir of queue) {
      signal.throwIfAborted()
      const entries = await readdir(dir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (this.resolvedConfig.ignore.has(entry.name)) continue
        const fullPath = join(dir, entry.name)
        const relPosix = toPosixPath(relative(canonicalRoot, fullPath))
        if (this.resolvedConfig.ignore.has(relPosix)) continue

        if (entry.isDirectory()) {
          queue.push(fullPath)
          continue
        }
        if (!entry.isFile()) continue

        if (PACKAGE_MANIFEST_NAMES.has(entry.name) && dir !== canonicalRoot) {
          packageRoots.push(toPosixPath(relative(canonicalRoot, dir)))
        }

        // Skip TypeScript `.d.ts` declaration outputs.
        if (entry.name.endsWith('.d.ts')) continue
        const ext = extensionOf(entry.name)
        const backend = this.backendsByExt.get(ext)
        if (backend === undefined) continue

        const fileStat = await stat(fullPath)
        if (fileStat.size > this.resolvedConfig.maxFileBytes) continue
        files.push({
          relPath: relPosix,
          absPath: fullPath,
          mtimeMs: fileStat.mtimeMs,
          sizeBytes: fileStat.size,
          backend,
        })
      }
    }

    return { files, packageRoots }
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
            // Missing or unsupported LSP route falls back cleanly to static edges.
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
    const control = this.assertActive(options?.signal)
    const startedAt = performance.now()
    const canonicalRoot = await this.canonicalWorkspaceRoot(workspaceRoot, control)

    return this.serializeWorkspace(canonicalRoot, async () => {
      const store = this.getOrOpenStore(canonicalRoot)
      const storedFiles = options?.forceRebuild === true ? new Map<string, StoredFileEntry>() : store.loadStoredFiles()
      const { files: discovered, packageRoots } = await this.walkWorkspace(canonicalRoot, control)

      const discoveredPaths = new Set(discovered.map(f => f.relPath))
      const deletedPaths = [...storedFiles.keys()].filter(p => !discoveredPaths.has(p))
      const upsertedEntries: StoredFileEntry[] = []
      const effectiveFacts: FileFacts[] = []
      let parsedFiles = 0
      let invalidatedFiles = deletedPaths.length

      for (const item of discovered) {
        control.throwIfAborted()
        const cached = storedFiles.get(item.relPath)
        if (
          cached !== undefined
          && cached.mtimeMs === item.mtimeMs
          && cached.sizeBytes === item.sizeBytes
        ) {
          effectiveFacts.push(cached.facts)
          continue
        }

        const source = await readFile(item.absPath, { encoding: 'utf8', signal: control })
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
          effectiveFacts.push(cached.facts)
          continue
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
        effectiveFacts.push(facts)
      }

      const needsGraphCompile = store.version === 0
        || options?.forceRebuild === true
        || options?.repartition === true
        || parsedFiles > 0
        || deletedPaths.length > 0

      let version = store.version
      if (needsGraphCompile) {
        const priorModuleBlocks = options?.repartition === true ? undefined : store.loadModuleBlocks()
        const existingSummaries = store.loadSummaries()
        const lspEdges = await this.collectOptionalLspEdges(canonicalRoot, effectiveFacts, control)
        const compiled = buildCanvasGraph(effectiveFacts, {
          minBlockSymbols: this.resolvedConfig.minBlockSymbols,
          clusterThreshold: this.resolvedConfig.clusterThreshold,
          clusterSeed: this.resolvedConfig.clusterSeed,
          segmentFunctionOverLines: this.resolvedConfig.segmentFunctionOverLines,
          packageRoots,
          existingSummaries,
          lspEdges,
          ...(priorModuleBlocks === undefined || priorModuleBlocks.size === 0 ? {} : { priorModuleBlocks }),
        })
        version = store.commitGraph(upsertedEntries, deletedPaths, compiled)
      } else if (upsertedEntries.length > 0) {
        store.refreshFileMetadata(upsertedEntries)
      }

      const counts = store.summaryCounts()
      return {
        workspaceRoot: canonicalRoot,
        version,
        ...counts,
        parsedFiles,
        invalidatedFiles,
        durationMs: Math.round(performance.now() - startedAt),
      }
    })
  }

  override async updatePaths(
    workspaceRoot: string,
    changedPaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<CanvasIndexReport> {
    const control = this.assertActive(signal)
    const startedAt = performance.now()
    const canonicalRoot = await this.canonicalWorkspaceRoot(workspaceRoot, control)

    const store = this.getOrOpenStore(canonicalRoot)
    if (store.version === 0) {
      return this.ensureIndexed(canonicalRoot, { signal: control })
    }

    return this.serializeWorkspace(canonicalRoot, async () => {
      const storedFiles = store.loadStoredFiles()
      const deletedPaths: string[] = []
      const upsertedEntries: StoredFileEntry[] = []
      let parsedFiles = 0
      let invalidatedFiles = 0

      for (const rawChanged of changedPaths) {
        control.throwIfAborted()
        const abs = resolve(canonicalRoot, rawChanged)
        const rel = toPosixPath(relative(canonicalRoot, abs))
        if (rel.startsWith('..') || posix.isAbsolute(rel)) continue

        let fileStat: Awaited<ReturnType<typeof stat>> | null = null
        try {
          fileStat = await stat(abs)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }

        if (fileStat === null || !fileStat.isFile()) {
          if (storedFiles.delete(rel)) {
            deletedPaths.push(rel)
            invalidatedFiles += 1
          }
          continue
        }

        if (rel.endsWith('.d.ts') || fileStat.size > this.resolvedConfig.maxFileBytes) continue
        const backend = this.backendsByExt.get(extensionOf(rel))
        if (backend === undefined) continue

        const source = await readFile(abs, { encoding: 'utf8', signal: control })
        const contentHash = shortHash(source)
        const prev = storedFiles.get(rel)
        if (prev !== undefined && prev.contentHash === contentHash) continue

        if (prev !== undefined) invalidatedFiles += 1
        parsedFiles += 1
        const facts = backend.parse(rel, source)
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

      if (parsedFiles > 0 || deletedPaths.length > 0) {
        const allFacts = [...storedFiles.values()].map(e => e.facts)
        const priorModuleBlocks = store.loadModuleBlocks()
        const existingSummaries = store.loadSummaries()
        const lspEdges = await this.collectOptionalLspEdges(canonicalRoot, allFacts, control)
        const compiled = buildCanvasGraph(allFacts, {
          minBlockSymbols: this.resolvedConfig.minBlockSymbols,
          clusterThreshold: this.resolvedConfig.clusterThreshold,
          clusterSeed: this.resolvedConfig.clusterSeed,
          segmentFunctionOverLines: this.resolvedConfig.segmentFunctionOverLines,
          packageRoots: [],
          existingSummaries,
          lspEdges,
          ...(priorModuleBlocks.size === 0 ? {} : { priorModuleBlocks }),
        })
        store.commitGraph(upsertedEntries, deletedPaths, compiled)
      }

      const counts = store.summaryCounts()
      return {
        workspaceRoot: canonicalRoot,
        version: store.version,
        ...counts,
        parsedFiles,
        invalidatedFiles,
        durationMs: Math.round(performance.now() - startedAt),
      }
    })
  }

  private async ensureStoreReady(workspaceRoot: string, signal?: AbortSignal): Promise<SqliteCanvasStore> {
    const control = this.assertActive(signal)
    const canonicalRoot = await this.canonicalWorkspaceRoot(workspaceRoot, control)
    const store = this.getOrOpenStore(canonicalRoot)
    if (store.version === 0) {
      await this.ensureIndexed(canonicalRoot, { signal: control })
    }
    return store
  }

  override async getSnapshot(workspaceRoot: string, signal?: AbortSignal): Promise<CanvasWorkspaceSnapshot> {
    const store = await this.ensureStoreReady(workspaceRoot, signal)
    const mapText = renderSystemMap(store)
    return {
      workspaceRoot: store.workspaceRoot,
      version: store.version,
      mapText,
      mapTokens: estimateTokens(mapText),
      staleNodes: store.getStaleNodeIds(),
    }
  }

  override async getNode(
    workspaceRoot: string,
    id: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<CanvasNode | undefined> {
    const store = await this.ensureStoreReady(workspaceRoot, signal)
    return store.getNode(id)
  }

  override async getEdges(
    workspaceRoot: string,
    id: CanvasNodeId,
    options?: {
      readonly type?: CanvasEdgeType
      readonly dir?: CanvasEdgeDirection
      readonly signal?: AbortSignal
    },
  ): Promise<readonly CanvasEdge[]> {
    const store = await this.ensureStoreReady(workspaceRoot, options?.signal)
    return store.getEdges(id, options)
  }

  override async distance(
    workspaceRoot: string,
    a: CanvasNodeId,
    b: CanvasNodeId,
    maxHops = 6,
    signal?: AbortSignal,
  ): Promise<number> {
    const store = await this.ensureStoreReady(workspaceRoot, signal)
    const clampedHops = Math.max(1, Math.min(20, Math.trunc(maxHops)))
    return store.distance(a, b, clampedHops)
  }

  override async distancesFrom(
    workspaceRoot: string,
    roots: readonly CanvasNodeId[],
    targets: readonly CanvasNodeId[],
    maxHops = 6,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<CanvasNodeId, number>> {
    const store = await this.ensureStoreReady(workspaceRoot, signal)
    const clampedHops = Math.max(1, Math.min(20, Math.trunc(maxHops)))
    return store.distancesFrom(roots, targets, clampedHops)
  }

  override resolveSearch(request: CanvasSearchRequest): CanvasSearchSpec {
    this.assertActive()
    const workspaceRoot = request.workspaceRoot.trim()
    const query = request.query.trim()
    if (workspaceRoot.length === 0) {
      throw new CanvasError('search workspaceRoot must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    if (query.length === 0) {
      throw new CanvasError('search query must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    const rawLimit = request.limit ?? this.resolvedConfig.defaultSearchLimit
    if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
      throw new CanvasError('search limit must be a positive integer', 'CANVAS_INVALID_ARGUMENT')
    }
    const limit = Math.min(rawLimit, this.resolvedConfig.maxSearchLimit)
    const kinds = request.kinds === undefined ? [] : [...new Set(request.kinds)]
    const within = request.within?.trim()
    return {
      workspaceRoot,
      query,
      kinds,
      limit,
      mode: request.mode ?? 'hybrid',
      ...(within === undefined || within.length === 0 ? {} : { within: brandString<CanvasNodeId>(within) }),
    }
  }

  override async search(spec: CanvasSearchSpec, signal?: AbortSignal): Promise<CanvasSearchResult> {
    const store = await this.ensureStoreReady(spec.workspaceRoot, signal)
    return store.search({ ...spec, workspaceRoot: store.workspaceRoot })
  }

  override resolveUnfold(request: CanvasUnfoldRequest): CanvasUnfoldSpec {
    this.assertActive()
    const workspaceRoot = request.workspaceRoot.trim()
    const node = request.node.trim()
    const reason = request.reason.trim()
    if (workspaceRoot.length === 0) {
      throw new CanvasError('unfold workspaceRoot must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    if (node.length === 0) {
      throw new CanvasError('unfold node identifier must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    if (reason.length === 0) {
      throw new CanvasError('unfold reason must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    let lines: readonly [number, number] | undefined
    if (request.lines !== undefined) {
      const [start, end] = request.lines
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw new CanvasError(
          'unfold lines must be 1-based inclusive integers [startLine, endLine] with endLine >= startLine',
          'CANVAS_INVALID_ARGUMENT',
        )
      }
      lines = [start, end]
    }
    return {
      workspaceRoot,
      node: brandString<CanvasNodeId>(node),
      reason,
      maxSourceTokens: this.resolvedConfig.maxSourceTokens,
      ...(request.to === undefined ? {} : { to: request.to }),
      ...(lines === undefined ? {} : { lines }),
    }
  }

  override async unfold(spec: CanvasUnfoldSpec, signal?: AbortSignal): Promise<CanvasUnfoldResult> {
    const control = this.assertActive(signal)
    const store = await this.ensureStoreReady(spec.workspaceRoot, control)
    return executeUnfold({ ...spec, workspaceRoot: store.workspaceRoot }, store, control)
  }

  override resolveTrace(request: CanvasTraceRequest): CanvasTraceSpec {
    this.assertActive()
    const workspaceRoot = request.workspaceRoot.trim()
    const node = request.node.trim()
    if (workspaceRoot.length === 0) {
      throw new CanvasError('trace workspaceRoot must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    if (node.length === 0) {
      throw new CanvasError('trace node identifier must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    const rawHops = request.hops ?? 1
    if (!Number.isSafeInteger(rawHops) || rawHops < 1) {
      throw new CanvasError('trace hops must be a positive integer', 'CANVAS_INVALID_ARGUMENT')
    }
    return {
      workspaceRoot,
      node: brandString<CanvasNodeId>(node),
      dir: request.dir ?? 'both',
      hops: Math.min(rawHops, this.resolvedConfig.maxTraceHops),
      at: request.at ?? 'symbol',
      maxNeighbors: this.resolvedConfig.maxTraceNeighbors,
      ...(request.edge === undefined ? {} : { edge: request.edge }),
    }
  }

  override async trace(spec: CanvasTraceSpec, signal?: AbortSignal): Promise<CanvasTraceResult> {
    const control = this.assertActive(signal)
    const store = await this.ensureStoreReady(spec.workspaceRoot, control)
    return executeTrace({ ...spec, workspaceRoot: store.workspaceRoot }, store, control)
  }

  override async setSummary(
    workspaceRoot: string,
    node: CanvasNodeId,
    summary: string,
    signal?: AbortSignal,
  ): Promise<CanvasNode> {
    const control = this.assertActive(signal)
    if (summary.trim().length === 0) {
      throw new CanvasError('summary text must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    const store = await this.ensureStoreReady(workspaceRoot, control)
    return this.serializeWorkspace(store.workspaceRoot, () => Promise.resolve(store.setSummary(node, summary)))
  }

  private buildSummaryPrompt(node: CanvasNode, store: SqliteCanvasStore): string {
    if (node.kind === 'system') {
      const blocks = store.getBlockNodes().map(block => `- ${block.id}: ${defined(block.repr.contract).responsibility}`)
      return [
        'Summarize this repository architecture in one concise English sentence (<= 24 words).',
        'Output only the sentence with no markdown or preamble.',
        ...blocks,
      ].join('\n')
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
    llm: NonNullable<Context['llm']>,
    node: CanvasNode,
    store: SqliteCanvasStore,
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<string> {
    const options: GenerateOptions = {
      provider,
      model,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: this.buildSummaryPrompt(node, store) }],
        },
      ],
      maxTokens: this.resolvedConfig.summaryMaxTokens,
      purpose: 'canvas-summary',
      signal,
    }
    const deltas = new Map<number, string>()
    const finished = new Map<number, string>()
    let finishReason: FinishReason | undefined
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'text-delta') {
        deltas.set(chunk.index, (deltas.get(chunk.index) ?? '') + chunk.text)
      } else if (chunk.type === 'block-end' && chunk.block.type === 'text') {
        finished.set(chunk.index, chunk.block.text)
      } else if (chunk.type === 'finish') {
        finishReason = chunk.reason
      }
    }
    if (finishReason?.kind === 'aborted') {
      if (signal.aborted) {
        throw signal.reason
      }
      throw new CanvasError(finishReason.failure.message, 'CANVAS_INDEX_FAILED')
    }
    if (finishReason?.kind === 'error') {
      throw new CanvasError(finishReason.failure.message, 'CANVAS_INDEX_FAILED')
    }
    const sourceMap = finished.size > 0 ? finished : deltas
    const raw = [...sourceMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text)
      .join(' ')
    return raw.replaceAll(/\s+/gu, ' ').trim()
  }

  override async refreshSummaries(
    workspaceRoot: string,
    options?: {
      readonly nodeIds?: readonly CanvasNodeId[]
      readonly force?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<CanvasSummaryRefreshReport> {
    const control = this.assertActive(options?.signal)
    const store = await this.ensureStoreReady(workspaceRoot, control)
    return this.serializeWorkspace(store.workspaceRoot, async () => {
      const filter = options?.nodeIds === undefined ? undefined : new Set(options.nodeIds)
      const force = options?.force === true
      const blockTargets = store.getBlockNodes().filter((node) => {
        if (filter !== undefined && !filter.has(node.id)) return false
        return force || node.stale || node.summaryBasis !== node.subtreeHash
      })
      const sysId = brandString<CanvasNodeId>('sys:')
      const sysNode = store.getNode(sysId)
      const includeSys = sysNode !== undefined && (filter === undefined || filter.has(sysId))
      const sysInitiallyDue = includeSys && (
        force || sysNode.stale || sysNode.summaryBasis !== sysNode.subtreeHash
      )

      const llm = this.ctx.get('llm')
      const provider = this.resolvedConfig.summaryProvider
      const model = this.resolvedConfig.summaryModel
      if (llm === undefined || provider === undefined || model === undefined) {
        return {
          workspaceRoot: store.workspaceRoot,
          version: store.version,
          updated: 0,
          skipped: blockTargets.length + (sysInitiallyDue ? 1 : 0),
          updatedNodes: [],
        }
      }

      const updatedNodes: CanvasNodeId[] = []
      let skipped = 0
      for (const block of blockTargets) {
        control.throwIfAborted()
        const text = await this.generateOneSummary(llm, block, store, provider, model, control)
        if (text.length === 0) {
          skipped += 1
          continue
        }
        store.setSummary(block.id, text)
        updatedNodes.push(block.id)
      }

      if (includeSys && (sysInitiallyDue || updatedNodes.length > 0)) {
        control.throwIfAborted()
        const text = await this.generateOneSummary(llm, sysNode, store, provider, model, control)
        if (text.length === 0) {
          skipped += 1
        } else {
          store.setSummary(sysNode.id, text)
          updatedNodes.push(sysNode.id)
        }
      }

      return {
        workspaceRoot: store.workspaceRoot,
        version: store.version,
        updated: updatedNodes.length,
        skipped,
        updatedNodes,
      }
    })
  }
}

export default CanvasIndexerService
