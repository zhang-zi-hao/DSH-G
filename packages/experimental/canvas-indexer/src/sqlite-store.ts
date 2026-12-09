/**
 * Per-workspace `node:sqlite` graph store with WAL durability, `application_id` safety verification,
 * incremental per-file fact & manifest caching, differential transactions, pre-indexed in-memory
 * CSR/adjacency structures, FTS5 lexical indexing, hierarchical subgraph queries, and BFS hop queries.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/sqlite-store
 */

import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CanvasError,
  type CanvasBlockLink,
  type CanvasEdge,
  type CanvasEdgeDirection,
  type CanvasEdgeType,
  type CanvasHyperedge,
  type CanvasHyperedgeId,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasNodeKind,
  type CanvasSearchHit,
  type CanvasSearchResult,
  type CanvasSearchSpec,
  type CanvasSubgraph,
  type CanvasSubgraphCrumb,
} from '@deepseek-ai/dsh-canvas'
import { compactSingleLine, defined, shortHash, type FileFacts } from './facts.ts'
import type { CompiledCanvasGraph } from './graph-builder.ts'
import { buildPprCsrGraph, type PprCsrGraph, type SearchableGraphView } from './ppr.ts'

/** Dedicated SQLite `application_id` (`"DSHC"`) protecting non-canvas databases from derived resets. */
export const CANVAS_SQLITE_APPLICATION_ID = 0x44534843

/** Schema generation for derived canvas databases; mismatched derived versions reset cleanly in place. */
export const CANVAS_SQLITE_SCHEMA_VERSION = 2

const RECOGNIZED_TABLES = new Set([
  'canvas_meta', 'indexed_files', 'workspace_manifests', 'module_blocks', 'node_summaries',
  'nodes', 'edges', 'block_links', 'hyperedges',
  'nodes_fts', 'nodes_fts_data', 'nodes_fts_idx', 'nodes_fts_content', 'nodes_fts_docsize', 'nodes_fts_config',
])

/** Cached file metadata stored in `indexed_files` for fast incremental change detection. */
export interface StoredFileEntry {
  readonly path: string
  readonly mtimeMs: number
  readonly sizeBytes: number
  readonly contentHash: string
  readonly facts: FileFacts
}

interface SearchableNodeEntry {
  readonly node: CanvasNode
  readonly lowerName: string
  readonly shortName: string
  readonly lowerPath: string
  readonly preview: string
}

interface SummaryCountsSnapshot {
  readonly nodes: number
  readonly edges: number
  readonly blocks: number
  readonly modules: number
  readonly symbols: number
  readonly segments: number
  readonly hyperedges: number
  readonly staleSummaries: number
}

interface MaterializedGraphIndex {
  version: number
  readonly digest: string
  readonly all: CanvasNode[]
  readonly byId: Map<CanvasNodeId, CanvasNode>
  readonly blocks: CanvasNode[]
  staleIds: readonly CanvasNodeId[]
  counts: SummaryCountsSnapshot
  readonly edges: readonly CanvasEdge[]
  readonly edgeWeightByKey: ReadonlyMap<string, number>
  readonly outEdges: ReadonlyMap<CanvasNodeId, readonly CanvasEdge[]>
  readonly inEdges: ReadonlyMap<CanvasNodeId, readonly CanvasEdge[]>
  readonly bothEdges: ReadonlyMap<CanvasNodeId, readonly CanvasEdge[]>
  readonly bothNeighbors: ReadonlyMap<CanvasNodeId, readonly CanvasNodeId[]>
  readonly blockLinks: readonly CanvasBlockLink[]
  readonly blockLinkJsonByKey: ReadonlyMap<string, string>
  readonly blockLinksByBlock: ReadonlyMap<CanvasNodeId, readonly CanvasBlockLink[]>
  readonly hyperedges: readonly CanvasHyperedge[]
  readonly hyperedgeJsonById: ReadonlyMap<string, string>
  readonly hyperedgesByNode: ReadonlyMap<CanvasNodeId, readonly CanvasHyperedge[]>
  readonly searchable: SearchableNodeEntry[]
  readonly searchableById: Map<CanvasNodeId, SearchableNodeEntry>
  pprCsr: PprCsrGraph | null
}

interface CompiledStatements {
  readonly upsertWorkspaceManifest: StatementSync
  readonly upsertIndexedFile: StatementSync
  readonly refreshIndexedFileMeta: StatementSync
  readonly deleteIndexedFile: StatementSync
  readonly upsertModuleBlock: StatementSync
  readonly deleteModuleBlock: StatementSync
  readonly upsertNode: StatementSync
  readonly deleteNode: StatementSync
  readonly insertFts: StatementSync
  readonly deleteFtsByNode: StatementSync
  readonly upsertEdge: StatementSync
  readonly deleteEdge: StatementSync
  readonly upsertBlockLink: StatementSync
  readonly deleteBlockLink: StatementSync
  readonly upsertHyperedge: StatementSync
  readonly deleteHyperedge: StatementSync
  readonly updateMeta: StatementSync
  readonly upsertSummary: StatementSync
  readonly updateNodeJson: StatementSync
  readonly ftsSearch: StatementSync
}

function ensureOwnerOnlyDbFile(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  try {
    const fd = openSync(dbPath, 'wx', 0o600)
    closeSync(fd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

function sanitizeFtsTokens(rawQuery: string): string[] {
  return (rawQuery.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .map(tok => tok.trim())
    .filter(tok => tok.length > 0)
    .slice(0, 12)
}

function buildFtsBody(node: CanvasNode): string {
  return [
    node.repr.summary ?? '',
    node.repr.contract?.responsibility ?? '',
    defined(node.repr.skeleton),
    node.repr.outline ?? '',
  ].filter(s => s.length > 0).join('\n')
}

function buildSearchableEntry(node: CanvasNode): SearchableNodeEntry {
  const firstSkelLine = defined(defined(node.repr.skeleton).split('\n')[0])
  const previewSource = node.kind === 'block' && node.repr.contract !== undefined
    ? node.repr.contract.responsibility
    : firstSkelLine
  return {
    node,
    lowerName: node.name.toLowerCase(),
    shortName: defined(node.name.split(/[#.]/u).at(-1)).toLowerCase(),
    lowerPath: (node.span?.path ?? '').toLowerCase(),
    preview: compactSingleLine(previewSource, 160),
  }
}

function pushGroupedItem<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [item])
  else list.push(item)
}

const EMPTY_NEIGHBORS: readonly CanvasNodeId[] = []

function buildMaterializedGraphIndex(
  version: number,
  digest: string,
  allInput: readonly CanvasNode[],
  edgesInput: readonly CanvasEdge[],
  blockLinksInput: readonly CanvasBlockLink[],
  hyperedgesInput: readonly CanvasHyperedge[],
): MaterializedGraphIndex {
  const byId = new Map<CanvasNodeId, CanvasNode>()
  const bothNeighbors = new Map<CanvasNodeId, readonly CanvasNodeId[]>()
  const blocks: CanvasNode[] = []
  const staleIds: CanvasNodeId[] = []
  const searchable: SearchableNodeEntry[] = []
  const searchableById = new Map<CanvasNodeId, SearchableNodeEntry>()
  let modules = 0
  let symbols = 0
  let segments = 0

  for (const node of allInput) {
    byId.set(node.id, node)
    bothNeighbors.set(node.id, EMPTY_NEIGHBORS)
    if (node.stale) staleIds.push(node.id)
    if (node.kind === 'system') continue
    const entry = buildSearchableEntry(node)
    searchable.push(entry)
    searchableById.set(node.id, entry)
    if (node.kind === 'block') blocks.push(node)
    else if (node.kind === 'module') modules += 1
    else if (node.kind === 'segment') segments += 1
    else symbols += 1
  }

  const edgeWeightByKey = new Map<string, number>()
  const outEdges = new Map<CanvasNodeId, CanvasEdge[]>()
  const inEdges = new Map<CanvasNodeId, CanvasEdge[]>()
  const bothEdges = new Map<CanvasNodeId, CanvasEdge[]>()
  const neighborSets = new Map<CanvasNodeId, Set<CanvasNodeId>>()

  const addNeighbor = (a: CanvasNodeId, b: CanvasNodeId): void => {
    let set = neighborSets.get(a)
    if (set === undefined) {
      set = new Set()
      neighborSets.set(a, set)
    }
    set.add(b)
  }

  for (const edge of edgesInput) {
    edgeWeightByKey.set(`${edge.from}\u0000${edge.to}\u0000${edge.type}`, edge.weight)
    pushGroupedItem(outEdges, edge.from, edge)
    pushGroupedItem(inEdges, edge.to, edge)
    pushGroupedItem(bothEdges, edge.from, edge)
    pushGroupedItem(bothEdges, edge.to, edge)
    addNeighbor(edge.from, edge.to)
    addNeighbor(edge.to, edge.from)
  }

  for (const [id, set] of neighborSets) bothNeighbors.set(id, [...set])

  const blockLinkJsonByKey = new Map<string, string>()
  const blockLinksByBlock = new Map<CanvasNodeId, CanvasBlockLink[]>()
  for (const link of blockLinksInput) {
    blockLinkJsonByKey.set(`${link.from}\u0000${link.to}`, JSON.stringify(link))
    pushGroupedItem(blockLinksByBlock, link.from, link)
    pushGroupedItem(blockLinksByBlock, link.to, link)
  }

  const hyperedgeJsonById = new Map<string, string>()
  const hyperedgesByNode = new Map<CanvasNodeId, CanvasHyperedge[]>()
  for (const he of hyperedgesInput) {
    hyperedgeJsonById.set(he.id, JSON.stringify(he))
    for (const member of he.members) pushGroupedItem(hyperedgesByNode, member.node, he)
  }

  return {
    version, digest, all: [...allInput], byId, blocks, staleIds,
    counts: {
      nodes: allInput.length, edges: edgesInput.length, blocks: blocks.length,
      modules, symbols, segments, hyperedges: hyperedgesInput.length, staleSummaries: staleIds.length,
    },
    edges: edgesInput, edgeWeightByKey, outEdges, inEdges, bothEdges, bothNeighbors,
    blockLinks: blockLinksInput, blockLinkJsonByKey, blockLinksByBlock,
    hyperedges: hyperedgesInput, hyperedgeJsonById, hyperedgesByNode, searchable, searchableById, pprCsr: null,
  }
}

function sortNodesById(nodes: CanvasNode[]): CanvasNode[] {
  return nodes.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Persistent SQLite-backed multi-resolution graph store for one workspace root.
 */
export class SqliteCanvasStore implements SearchableGraphView {
  /** Resolved SQLite database path or `':memory:'`. */
  readonly dbPath: string
  /** Canonical workspace root directory indexed by this store. */
  readonly workspaceRoot: string
  private readonly db: DatabaseSync
  private closed = false
  private stmts!: CompiledStatements
  private cachedVersion = 0
  private cachedDigest = ''
  private storedFilesCache: Map<string, StoredFileEntry> | null = null
  private workspaceMetaCache: { manifests: Map<string, string>; packageRoots: string[] } | null = null
  private moduleBlocksCache: Map<string, string> | null = null
  private summariesCache: Map<string, { summary: string; summaryBasis: string }> | null = null
  private graphIndex: MaterializedGraphIndex | null = null

  /**
   * Open and validate the derived SQLite database at `dbPath`.
   * @param workspaceRoot - canonical workspace directory path.
   * @param dbPath - filesystem SQLite path or `':memory:'`.
   */
  constructor(workspaceRoot: string, dbPath: string) {
    this.workspaceRoot = workspaceRoot
    this.dbPath = dbPath === ':memory:' ? ':memory:' : resolve(dbPath)
    if (this.dbPath !== ':memory:') {
      ensureOwnerOnlyDbFile(this.dbPath)
    }
    this.db = new DatabaseSync(this.dbPath)
    try {
      this.initializeSchema()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private initializeSchema(): void {
    const { application_id: appId } = this.db.prepare('PRAGMA application_id').get() as { application_id: number }
    const { user_version: userVersion } = this.db.prepare('PRAGMA user_version').get() as { user_version: number }
    const tables = (this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    ).all() as Array<{ name: string }>).map(r => r.name)

    if (appId !== 0 && appId !== CANVAS_SQLITE_APPLICATION_ID) {
      throw new CanvasError(
        `canvas database at "${this.dbPath}" belongs to another application`,
        'CANVAS_STORAGE_CORRUPT',
      )
    }
    if (appId === 0 && tables.length > 0) {
      throw new CanvasError(
        `canvas database at "${this.dbPath}" is not an empty or recognized canvas index`,
        'CANVAS_STORAGE_CORRUPT',
      )
    }
    if (appId === CANVAS_SQLITE_APPLICATION_ID) {
      const unknown = tables.filter(name => !RECOGNIZED_TABLES.has(name))
      if (unknown.length > 0) {
        throw new CanvasError(
          `canvas database at "${this.dbPath}" has unrecognized tables: ${unknown.join(', ')}`,
          'CANVAS_STORAGE_CORRUPT',
        )
      }
      if (userVersion !== CANVAS_SQLITE_SCHEMA_VERSION) {
        for (const table of tables) {
          this.db.exec(`DROP TABLE IF EXISTS "${table.replaceAll('"', '""')}"`)
        }
      }
    }

    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL')
    }
    this.db.exec(`PRAGMA application_id = ${String(CANVAS_SQLITE_APPLICATION_ID)}`)
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS canvas_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, graph_digest TEXT NOT NULL) STRICT;',
      "INSERT OR IGNORE INTO canvas_meta (singleton, version, graph_digest) VALUES (1, 0, '');",
      'CREATE TABLE IF NOT EXISTS indexed_files (path TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size_bytes INTEGER NOT NULL, content_hash TEXT NOT NULL, facts_json TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS workspace_manifests (path TEXT PRIMARY KEY, content TEXT NOT NULL, pkg_root TEXT) STRICT;',
      'CREATE TABLE IF NOT EXISTS module_blocks (path TEXT PRIMARY KEY, block_id TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS node_summaries (node_id TEXT PRIMARY KEY, summary TEXT NOT NULL, summary_basis TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, level INTEGER NOT NULL, name TEXT NOT NULL, parent TEXT, file_path TEXT, start_line INTEGER, end_line INTEGER, subtree_hash TEXT NOT NULL, stale INTEGER NOT NULL, node_json TEXT NOT NULL) STRICT;',
      'CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);',
      'CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);',
      'CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent);',
      'CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);',
      'CREATE TABLE IF NOT EXISTS edges (from_id TEXT NOT NULL, to_id TEXT NOT NULL, type TEXT NOT NULL, weight INTEGER NOT NULL, PRIMARY KEY (from_id, to_id, type)) STRICT;',
      'CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);',
      'CREATE TABLE IF NOT EXISTS block_links (from_id TEXT NOT NULL, to_id TEXT NOT NULL, link_json TEXT NOT NULL, PRIMARY KEY (from_id, to_id)) STRICT;',
      'CREATE TABLE IF NOT EXISTS hyperedges (id TEXT PRIMARY KEY, hyperedge_json TEXT NOT NULL) STRICT;',
      "CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(node_id UNINDEXED, name, path, body, tokenize = 'unicode61');",
    ].join('\n'))
    this.db.exec(`PRAGMA user_version = ${String(CANVAS_SQLITE_SCHEMA_VERSION)}`)

    const meta = this.db.prepare('SELECT version, graph_digest FROM canvas_meta WHERE singleton = 1').get() as {
      version: number
      graph_digest: string
    }
    this.cachedVersion = meta.version
    this.cachedDigest = meta.graph_digest

    this.stmts = {
      upsertWorkspaceManifest: this.db.prepare('INSERT INTO workspace_manifests (path, content, pkg_root) VALUES (?, ?, ?)'),
      upsertIndexedFile: this.db.prepare(
        'INSERT INTO indexed_files (path, mtime_ms, size_bytes, content_hash, facts_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size_bytes = excluded.size_bytes, content_hash = excluded.content_hash, facts_json = excluded.facts_json',
      ),
      refreshIndexedFileMeta: this.db.prepare('UPDATE indexed_files SET mtime_ms = ?, size_bytes = ? WHERE path = ?'),
      deleteIndexedFile: this.db.prepare('DELETE FROM indexed_files WHERE path = ?'),
      upsertModuleBlock: this.db.prepare('INSERT INTO module_blocks (path, block_id) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET block_id = excluded.block_id'),
      deleteModuleBlock: this.db.prepare('DELETE FROM module_blocks WHERE path = ?'),
      upsertNode: this.db.prepare(
        'INSERT INTO nodes (id, kind, level, name, parent, file_path, start_line, end_line, subtree_hash, stale, node_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, level = excluded.level, name = excluded.name, parent = excluded.parent, file_path = excluded.file_path, start_line = excluded.start_line, end_line = excluded.end_line, subtree_hash = excluded.subtree_hash, stale = excluded.stale, node_json = excluded.node_json',
      ),
      deleteNode: this.db.prepare('DELETE FROM nodes WHERE id = ?'),
      insertFts: this.db.prepare('INSERT INTO nodes_fts (node_id, name, path, body) VALUES (?, ?, ?, ?)'),
      deleteFtsByNode: this.db.prepare('DELETE FROM nodes_fts WHERE node_id = ?'),
      upsertEdge: this.db.prepare('INSERT INTO edges (from_id, to_id, type, weight) VALUES (?, ?, ?, ?) ON CONFLICT(from_id, to_id, type) DO UPDATE SET weight = excluded.weight'),
      deleteEdge: this.db.prepare('DELETE FROM edges WHERE from_id = ? AND to_id = ? AND type = ?'),
      upsertBlockLink: this.db.prepare('INSERT INTO block_links (from_id, to_id, link_json) VALUES (?, ?, ?) ON CONFLICT(from_id, to_id) DO UPDATE SET link_json = excluded.link_json'),
      deleteBlockLink: this.db.prepare('DELETE FROM block_links WHERE from_id = ? AND to_id = ?'),
      upsertHyperedge: this.db.prepare('INSERT INTO hyperedges (id, hyperedge_json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET hyperedge_json = excluded.hyperedge_json'),
      deleteHyperedge: this.db.prepare('DELETE FROM hyperedges WHERE id = ?'),
      updateMeta: this.db.prepare('UPDATE canvas_meta SET version = ?, graph_digest = ? WHERE singleton = 1'),
      upsertSummary: this.db.prepare('INSERT INTO node_summaries (node_id, summary, summary_basis) VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET summary = excluded.summary, summary_basis = excluded.summary_basis'),
      updateNodeJson: this.db.prepare('UPDATE nodes SET stale = 0, node_json = ? WHERE id = ?'),
      ftsSearch: this.db.prepare('SELECT node_id, bm25(nodes_fts, 4.0, 2.0, 1.0) AS rank FROM nodes_fts WHERE nodes_fts MATCH ? ORDER BY rank LIMIT 200'),
    }
  }

  /** Current monotonic index version (`0` before first build). */
  get version(): number {
    return this.cachedVersion
  }

  /** Close the underlying SQLite handle idempotently and release cached in-memory structures. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.graphIndex = null
    this.storedFilesCache = null
    this.workspaceMetaCache = null
    this.moduleBlocksCache = null
    this.summariesCache = null
    this.db.close()
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Persist workspace manifest texts and explicit subpackage root prefixes for incremental updates.
   * @param manifests - discovered manifest files (`relPosixPath -> utf8Content`).
   * @param packageRoots - explicit subpackage directory prefixes.
   */
  saveWorkspaceMetadata(manifests: ReadonlyMap<string, string>, packageRoots: readonly string[]): void {
    const pkgSet = new Set(packageRoots)
    this.inTransaction(() => {
      this.db.exec('DELETE FROM workspace_manifests')
      for (const [path, content] of manifests) {
        this.stmts.upsertWorkspaceManifest.run(path, content, null)
      }
      for (const pkgRoot of pkgSet) {
        this.stmts.upsertWorkspaceManifest.run(`__pkgroot__:${pkgRoot}`, '', pkgRoot)
      }
    })
    this.workspaceMetaCache = {
      manifests: new Map(manifests),
      packageRoots: [...pkgSet].sort(),
    }
  }

  /**
   * Read persisted workspace manifest texts and explicit subpackage root prefixes.
   * @returns stored manifests and sorted package roots.
   */
  loadWorkspaceMetadata(): { manifests: Map<string, string>; packageRoots: string[] } {
    if (this.workspaceMetaCache !== null) {
      return {
        manifests: new Map(this.workspaceMetaCache.manifests),
        packageRoots: [...this.workspaceMetaCache.packageRoots],
      }
    }
    const rows = this.db.prepare(
      'SELECT path, content, pkg_root FROM workspace_manifests ORDER BY path',
    ).all() as Array<{ path: string; content: string; pkg_root: string | null }>
    const manifests = new Map<string, string>()
    const packageRoots: string[] = []
    for (const row of rows) {
      if (row.pkg_root !== null) {
        packageRoots.push(row.pkg_root)
      } else {
        manifests.set(row.path, row.content)
      }
    }
    this.workspaceMetaCache = {
      manifests: new Map(manifests),
      packageRoots: [...packageRoots],
    }
    return { manifests, packageRoots }
  }

  /**
   * Read all cached file entries from `indexed_files` (cached after first cold load).
   * @returns shallow clone of cached entries keyed by workspace-relative path.
   */
  loadStoredFiles(): Map<string, StoredFileEntry> {
    if (this.storedFilesCache !== null) {
      return new Map(this.storedFilesCache)
    }
    const rows = this.db.prepare(
      'SELECT path, mtime_ms, size_bytes, content_hash, facts_json FROM indexed_files',
    ).all() as Array<{
      path: string
      mtime_ms: number
      size_bytes: number
      content_hash: string
      facts_json: string
    }>
    const map = new Map<string, StoredFileEntry>()
    for (const row of rows) {
      map.set(row.path, {
        path: row.path,
        mtimeMs: row.mtime_ms,
        sizeBytes: row.size_bytes,
        contentHash: row.content_hash,
        facts: JSON.parse(row.facts_json) as FileFacts,
      })
    }
    this.storedFilesCache = map
    return new Map(map)
  }

  /**
   * Read persisted `modulePath -> blockId` assignments for stable incremental partitioning.
   * @returns stored block identifiers keyed by module path.
   */
  loadModuleBlocks(): Map<string, string> {
    if (this.moduleBlocksCache !== null) {
      return new Map(this.moduleBlocksCache)
    }
    const rows = this.db.prepare('SELECT path, block_id FROM module_blocks').all() as Array<{
      path: string
      block_id: string
    }>
    const map = new Map(rows.map(r => [r.path, r.block_id]))
    this.moduleBlocksCache = map
    return new Map(map)
  }

  /**
   * Read persisted L0/L1 summaries and their `summaryBasis` subtree hashes.
   * @returns stored summary records keyed by node id.
   */
  loadSummaries(): Map<string, { summary: string; summaryBasis: string }> {
    if (this.summariesCache !== null) {
      return new Map(this.summariesCache)
    }
    const rows = this.db.prepare('SELECT node_id, summary, summary_basis FROM node_summaries').all() as Array<{
      node_id: string
      summary: string
      summary_basis: string
    }>
    const map = new Map(rows.map(r => [r.node_id, { summary: r.summary, summaryBasis: r.summary_basis }]))
    this.summariesCache = map
    return new Map(map)
  }

  /**
   * Atomically commit file-fact diffs and compiled graph tables inside one SQLite transaction,
   * using differential in-memory graph state to write only changed rows and updating the live
   * materialized index in place without re-reading SQLite.
   * @param upsertedFiles - newly parsed or modified file entries.
   * @param deletedPaths - removed workspace-relative file paths.
   * @param compiled - compiled multi-resolution graph.
   * @returns committed index version.
   */
  commitGraph(
    upsertedFiles: readonly StoredFileEntry[],
    deletedPaths: readonly string[],
    compiled: CompiledCanvasGraph,
  ): number {
    const sysNode = defined(compiled.nodes.get('sys:' as CanvasNodeId))
    const nextDigest = shortHash(
      `${sysNode.subtreeHash}:${String(compiled.nodes.size)}:${String(compiled.edges.length)}`,
    )
    const graphChanged = this.cachedVersion === 0 || this.cachedDigest !== nextDigest
    const nextVersion = graphChanged ? this.cachedVersion + 1 : this.cachedVersion
    const prevGraph = graphChanged && this.cachedVersion > 0 ? this.ensureGraphIndex() : null
    const nextModBlocks = new Map(compiled.moduleBlocks)

    this.inTransaction(() => {
      for (const path of deletedPaths) this.stmts.deleteIndexedFile.run(path)
      for (const entry of upsertedFiles) {
        this.stmts.upsertIndexedFile.run(entry.path, entry.mtimeMs, entry.sizeBytes, entry.contentHash, JSON.stringify(entry.facts))
      }

      if (graphChanged) {
        const syncKeyed = <T>(
          prevMap: ReadonlyMap<string, T> | null,
          nextItems: Iterable<readonly [string, T]>,
          same: (a: T, b: T) => boolean,
          upsert: (key: string, val: T) => void,
          del: (key: string, prevVal: T) => void,
        ): void => {
          const nextKeys = new Set<string>()
          for (const [key, val] of nextItems) {
            nextKeys.add(key)
            const prev = prevMap?.get(key)
            if (prev === undefined || !same(prev, val)) upsert(key, val)
          }
          if (prevMap !== null) {
            for (const [key, prevVal] of prevMap) {
              if (!nextKeys.has(key)) del(key, prevVal)
            }
          }
        }

        syncKeyed(
          this.loadModuleBlocks(),
          nextModBlocks,
          (a, b) => a === b,
          (modPath, blkId) => { this.stmts.upsertModuleBlock.run(modPath, blkId) },
          (modPath) => { this.stmts.deleteModuleBlock.run(modPath) },
        )

        if (prevGraph !== null) {
          for (const oldId of prevGraph.byId.keys()) {
            if (!compiled.nodes.has(oldId)) {
              this.stmts.deleteNode.run(oldId)
              this.stmts.deleteFtsByNode.run(oldId)
            }
          }
        }

        for (const [id, node] of compiled.nodes) {
          const prev = prevGraph?.byId.get(id)
          if (
            prev !== undefined && prev.subtreeHash === node.subtreeHash
            && prev.stale === node.stale && prev.repr.summary === node.repr.summary
          ) {
            continue
          }
          this.stmts.upsertNode.run(
            id, node.kind, node.level, node.name, node.parent, node.span?.path ?? null,
            node.span?.startLine ?? null, node.span?.endLine ?? null, node.subtreeHash, node.stale ? 1 : 0, JSON.stringify(node),
          )
          if (prev !== undefined) this.stmts.deleteFtsByNode.run(id)
          this.stmts.insertFts.run(id, node.name, node.span?.path ?? '', buildFtsBody(node))
        }

        syncKeyed(
          prevGraph?.edgeWeightByKey ?? null,
          compiled.edges.map(e => [`${e.from}\u0000${e.to}\u0000${e.type}`, e.weight] as const),
          (a, b) => a === b,
          (key, weight) => {
            const [from, to, type] = key.split('\u0000')
            this.stmts.upsertEdge.run(defined(from), defined(to), defined(type), weight)
          },
          (key) => {
            const [from, to, type] = key.split('\u0000')
            this.stmts.deleteEdge.run(defined(from), defined(to), defined(type))
          },
        )
        syncKeyed(
          prevGraph?.blockLinkJsonByKey ?? null,
          compiled.blockLinks.map(l => [`${l.from}\u0000${l.to}`, JSON.stringify(l)] as const),
          (a, b) => a === b,
          (key, json) => {
            const [from, to] = key.split('\u0000')
            this.stmts.upsertBlockLink.run(defined(from), defined(to), json)
          },
          (key) => {
            const [from, to] = key.split('\u0000')
            this.stmts.deleteBlockLink.run(defined(from), defined(to))
          },
        )
        syncKeyed(
          prevGraph?.hyperedgeJsonById ?? null,
          compiled.hyperedges.map(he => [he.id, JSON.stringify(he)] as const),
          (a, b) => a === b,
          (id, json) => { this.stmts.upsertHyperedge.run(id, json) },
          (id) => { this.stmts.deleteHyperedge.run(id) },
        )

        this.stmts.updateMeta.run(nextVersion, nextDigest)
      }
    })

    const baseFiles = this.storedFilesCache ?? this.loadStoredFiles()
    for (const deleted of deletedPaths) baseFiles.delete(deleted)
    for (const entry of upsertedFiles) baseFiles.set(entry.path, entry)
    this.storedFilesCache = baseFiles

    if (graphChanged) {
      this.cachedVersion = nextVersion
      this.cachedDigest = nextDigest
      this.moduleBlocksCache = nextModBlocks
      const sortedNodes = sortNodesById([...compiled.nodes.values()])
      this.graphIndex = buildMaterializedGraphIndex(
        nextVersion,
        nextDigest,
        sortedNodes,
        compiled.edges,
        compiled.blockLinks,
        compiled.hyperedges,
      )
    }
    return nextVersion
  }

  /**
   * Update cached `mtime_ms` and `size_bytes` for files whose content hash did not change.
   * @param entries - refreshed file metadata entries.
   */
  refreshFileMetadata(entries: readonly StoredFileEntry[]): void {
    const baseFiles = this.storedFilesCache
    this.inTransaction(() => {
      for (const entry of entries) {
        this.stmts.refreshIndexedFileMeta.run(entry.mtimeMs, entry.sizeBytes, entry.path)
      }
    })
    if (baseFiles !== null) {
      for (const entry of entries) baseFiles.set(entry.path, entry)
    }
  }

  private ensureGraphIndex(): MaterializedGraphIndex {
    if (this.graphIndex !== null && this.graphIndex.version === this.cachedVersion) {
      return this.graphIndex
    }
    const nodeRows = this.db.prepare('SELECT node_json FROM nodes ORDER BY id').all() as Array<{ node_json: string }>
    const allNodes = nodeRows.map(r => JSON.parse(r.node_json) as CanvasNode)
    const edgeRows = this.db.prepare(
      'SELECT from_id, to_id, type, weight FROM edges ORDER BY from_id, to_id, type',
    ).all() as Array<{ from_id: string; to_id: string; type: CanvasEdgeType; weight: number }>
    const edges: CanvasEdge[] = edgeRows.map(r => ({
      from: brandString<CanvasNodeId>(r.from_id),
      to: brandString<CanvasNodeId>(r.to_id),
      type: r.type,
      weight: r.weight,
    }))
    const linkRows = this.db.prepare('SELECT link_json FROM block_links ORDER BY from_id, to_id').all() as Array<{
      link_json: string
    }>
    const blockLinks = linkRows.map(r => JSON.parse(r.link_json) as CanvasBlockLink)
    const hyperRows = this.db.prepare('SELECT hyperedge_json FROM hyperedges ORDER BY id').all() as Array<{
      hyperedge_json: string
    }>
    const hyperedges = hyperRows.map((r) => {
      const parsed = JSON.parse(r.hyperedge_json) as CanvasHyperedge
      return {
        ...parsed,
        id: brandString<CanvasHyperedgeId>(parsed.id),
      }
    })
    this.graphIndex = buildMaterializedGraphIndex(
      this.cachedVersion,
      this.cachedDigest,
      allNodes,
      edges,
      blockLinks,
      hyperedges,
    )
    return this.graphIndex
  }

  /** Return prebuilt (or lazily compiled) CSR graph for allocation-free PPR traversal. */
  getPprCsr(): PprCsrGraph {
    const idx = this.ensureGraphIndex()
    if (idx.pprCsr === null) {
      idx.pprCsr = buildPprCsrGraph(idx.all, idx.edges, idx.hyperedges)
    }
    return idx.pprCsr
  }

  /** Retrieve one stored node by id. */
  getNode(id: CanvasNodeId): CanvasNode | undefined {
    return this.ensureGraphIndex().byId.get(id)
  }

  /** Retrieve all stored nodes ordered lexicographically by id. */
  allNodes(): readonly CanvasNode[] {
    return this.ensureGraphIndex().all
  }

  /** Retrieve all stored directed edges ordered by `(from, to, type)`. */
  allEdges(): readonly CanvasEdge[] {
    return this.ensureGraphIndex().edges
  }

  /** List all `block` nodes ordered by identifier. */
  getBlockNodes(): readonly CanvasNode[] {
    return this.ensureGraphIndex().blocks
  }

  /**
   * Extract a hierarchical compound subgraph (`sys:`, `blk:*`, `mod:*`, or `sym:*`) with ancestor
   * breadcrumbs and projected edges connecting its direct members in O(scope) time.
   * @param scope - container node identifier (defaults to `'sys:'`).
   * @returns scoped subgraph snapshot.
   */
  getSubgraph(scope?: CanvasNodeId): CanvasSubgraph {
    const idx = this.ensureGraphIndex()
    const targetId = scope ?? brandString<CanvasNodeId>('sys:')
    const rootNode = idx.byId.get(targetId)
    if (rootNode === undefined) {
      return {
        indexVersion: idx.version,
        scope: targetId,
        breadcrumbs: [],
        nodes: [],
        edges: [],
        blockLinks: [],
      }
    }

    const breadcrumbs: CanvasSubgraphCrumb[] = []
    let cursor: CanvasNode | undefined = rootNode
    const seenAncestors = new Set<CanvasNodeId>()
    while (cursor !== undefined && !seenAncestors.has(cursor.id)) {
      seenAncestors.add(cursor.id)
      breadcrumbs.unshift({
        id: cursor.id,
        name: cursor.kind === 'system' ? 'System' : cursor.name,
        kind: cursor.kind,
        level: cursor.level,
      })
      cursor = cursor.parent === null ? undefined : idx.byId.get(cursor.parent)
    }

    const memberNodes: CanvasNode[] = rootNode.members.map(memberId => defined(idx.byId.get(memberId)))

    if (rootNode.kind === 'system') {
      const blockLinks = idx.blockLinks
      const synthEdges: CanvasEdge[] = []
      for (const link of blockLinks) {
        for (const [edgeType, weight] of Object.entries(link.byType) as Array<[CanvasEdgeType, number]>) {
          synthEdges.push({ from: link.from, to: link.to, type: edgeType, weight })
        }
      }
      return {
        indexVersion: idx.version,
        scope: rootNode.id,
        breadcrumbs,
        nodes: memberNodes,
        edges: synthEdges,
        blockLinks,
      }
    }

    // Collect only descendants of `rootNode.members` in RAM so edge rollup runs in O(scope), never O(repo).
    const ownerMember = new Map<CanvasNodeId, CanvasNodeId>()
    const queue: CanvasNode[] = []
    for (const member of memberNodes) {
      ownerMember.set(member.id, member.id)
      queue.push(member)
    }
    for (const current of queue) {
      const rootOwner = defined(ownerMember.get(current.id))
      for (const childId of current.members) {
        ownerMember.set(childId, rootOwner)
        queue.push(defined(idx.byId.get(childId)))
      }
    }

    const aggEdges = new Map<string, CanvasEdge>()
    for (const uId of ownerMember.keys()) {
      const uOwner = defined(ownerMember.get(uId))
      for (const edge of idx.outEdges.get(uId) ?? []) {
        if (edge.type === 'contains') continue
        const vOwner = ownerMember.get(edge.to)
        if (vOwner === undefined || uOwner === vOwner) continue
        const key = `${uOwner}\0${vOwner}\0${edge.type}`
        const prev = aggEdges.get(key)
        if (prev === undefined) aggEdges.set(key, { from: uOwner, to: vOwner, type: edge.type, weight: edge.weight })
        else aggEdges.set(key, { ...prev, weight: prev.weight + edge.weight })
      }
    }

    const blockLinks = rootNode.kind === 'block' ? (idx.blockLinksByBlock.get(rootNode.id) ?? []) : []
    return {
      indexVersion: idx.version,
      scope: rootNode.id,
      breadcrumbs,
      nodes: memberNodes,
      edges: [...aggEdges.values()].sort(
        (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type),
      ),
      blockLinks,
    }
  }

  /**
   * List all stale node identifiers ordered lexicographically.
   * @returns stale node identifiers.
   */
  getStaleNodeIds(): readonly CanvasNodeId[] {
    return this.ensureGraphIndex().staleIds
  }

  /**
   * Read graph node/edge summary counts.
   * @returns per-kind node and edge counts across the index.
   */
  summaryCounts(): SummaryCountsSnapshot {
    return this.ensureGraphIndex().counts
  }

  /** Read high-level counts required by {@link SearchableGraphView}. */
  counts(): { blocks: number; modules: number; symbols: number } {
    const c = this.ensureGraphIndex().counts
    return { blocks: c.blocks, modules: c.modules, symbols: c.symbols }
  }

  /**
   * Query incident directed edges around `id`.
   * @param id - origin or target node identifier.
   * @param filter - optional edge type and direction filter.
   * @returns matching directed edges ordered by `(from, to, type)`.
   */
  getEdges(
    id: CanvasNodeId,
    filter?: { readonly type?: CanvasEdgeType; readonly dir?: CanvasEdgeDirection },
  ): readonly CanvasEdge[] {
    const idx = this.ensureGraphIndex()
    const dir = filter?.dir ?? 'both'
    const base = dir === 'out'
      ? (idx.outEdges.get(id) ?? [])
      : dir === 'in'
        ? (idx.inEdges.get(id) ?? [])
        : (idx.bothEdges.get(id) ?? [])
    return filter?.type === undefined ? base : base.filter(e => e.type === filter.type)
  }

  /** Query cross-block links, optionally restricted to one block's incoming and outgoing nets. */
  getBlockLinks(blockId?: CanvasNodeId): readonly CanvasBlockLink[] {
    const idx = this.ensureGraphIndex()
    return blockId === undefined ? idx.blockLinks : (idx.blockLinksByBlock.get(blockId) ?? [])
  }

  /** Query all hyperedges, or only those containing `nodeId`. */
  getHyperedges(nodeId?: CanvasNodeId): readonly CanvasHyperedge[] {
    const idx = this.ensureGraphIndex()
    return nodeId === undefined ? idx.hyperedges : (idx.hyperedgesByNode.get(nodeId) ?? [])
  }

  /**
   * Compute shortest undirected hop distance between `a` and `b` across all graph edges (`<= maxHops`).
   * @param a - starting node identifier.
   * @param b - destination node identifier.
   * @param maxHops - maximum breadth-first hop budget.
   * @returns shortest hop count, or `Infinity` when unreachable within `maxHops`.
   */
  distance(a: CanvasNodeId, b: CanvasNodeId, maxHops: number): number {
    const idx = this.ensureGraphIndex()
    if (a === b) return idx.byId.has(a) ? 0 : Infinity
    if (maxHops <= 0 || !idx.byId.has(a) || !idx.byId.has(b)) return Infinity

    const visited = new Map<CanvasNodeId, number>([[a, 0]])
    const queue: CanvasNodeId[] = [a]
    for (const current of queue) {
      const d = defined(visited.get(current))
      if (d >= maxHops) continue
      for (const next of defined(idx.bothNeighbors.get(current))) {
        if (next === b) return d + 1
        if (!visited.has(next)) {
          visited.set(next, d + 1)
          queue.push(next)
        }
      }
    }
    return Infinity
  }

  /**
   * Multi-source breadth-first search: minimum undirected hop distance from any of `roots` to each
   * target, bounded by `maxHops`, using one shared frontier and stopping once every target is reached.
   * @param roots - source node identifiers; unknown roots are ignored.
   * @param targets - node identifiers whose distance is requested.
   * @param maxHops - maximum breadth-first hop budget.
   * @returns distance per target, `Infinity` when unreachable within `maxHops`.
   */
  distancesFrom(
    roots: readonly CanvasNodeId[],
    targets: readonly CanvasNodeId[],
    maxHops: number,
  ): Map<CanvasNodeId, number> {
    const idx = this.ensureGraphIndex()
    const pending = new Set(targets)
    const visited = new Map<CanvasNodeId, number>()
    const frontier: CanvasNodeId[] = []
    for (const root of roots) {
      if (visited.has(root) || !idx.byId.has(root)) continue
      visited.set(root, 0)
      frontier.push(root)
      pending.delete(root)
    }
    for (let i = 0; i < frontier.length && pending.size > 0; i += 1) {
      const current = frontier[i] as CanvasNodeId
      const d = defined(visited.get(current))
      if (d >= maxHops) continue
      for (const next of defined(idx.bothNeighbors.get(current))) {
        if (visited.has(next)) continue
        visited.set(next, d + 1)
        pending.delete(next)
        frontier.push(next)
      }
    }
    return new Map(targets.map(t => [t, visited.get(t) ?? Infinity]))
  }

  /**
   * Persist an L0/L1 summary on `nodeId` anchored to its current `subtreeHash`, clearing `stale`,
   * updating `nodes_fts` so lexical search immediately indexes the summary, and patching the live cache.
   * @param nodeId - target node identifier.
   * @param summary - summary text to persist.
   * @returns updated node snapshot.
   */
  setSummary(nodeId: CanvasNodeId, summary: string): CanvasNode {
    const idx = this.ensureGraphIndex()
    const existing = idx.byId.get(nodeId)
    if (existing === undefined) {
      throw new CanvasError(`canvas node "${nodeId}" does not exist in the workspace index`, 'CANVAS_NODE_NOT_FOUND')
    }
    const trimmed = summary.trim()
    const updated: CanvasNode = {
      ...existing,
      repr: {
        ...existing.repr,
        summary: trimmed,
        ...(existing.repr.contract === undefined
          ? {}
          : { contract: { ...existing.repr.contract, responsibility: trimmed } }),
      },
      summaryBasis: existing.subtreeHash,
      stale: false,
    }
    const nextVersion = this.cachedVersion + 1

    this.inTransaction(() => {
      this.stmts.upsertSummary.run(nodeId, trimmed, existing.subtreeHash)
      this.stmts.updateNodeJson.run(JSON.stringify(updated), nodeId)
      this.stmts.deleteFtsByNode.run(nodeId)
      this.stmts.insertFts.run(nodeId, updated.name, updated.span?.path ?? '', buildFtsBody(updated))
      this.stmts.updateMeta.run(nextVersion, idx.digest)
    })

    this.cachedVersion = nextVersion
    if (this.summariesCache !== null) {
      this.summariesCache.set(nodeId, { summary: trimmed, summaryBasis: existing.subtreeHash })
    }
    // Patch the live materialized graph index in place without rebuilding edges or CSR.
    idx.version = nextVersion
    idx.byId.set(nodeId, updated)
    idx.all[idx.all.findIndex(n => n.id === nodeId)] = updated
    if (updated.kind === 'block') {
      idx.blocks[idx.blocks.findIndex(n => n.id === nodeId)] = updated
    }
    if (existing.stale) {
      const nextStale = idx.staleIds.filter(id => id !== nodeId)
      idx.staleIds = nextStale
      idx.counts = { ...idx.counts, staleSummaries: nextStale.length }
    }
    if (updated.kind !== 'system') {
      const nextSearchable = buildSearchableEntry(updated)
      idx.searchableById.set(nodeId, nextSearchable)
      idx.searchable[idx.searchable.findIndex(e => e.node.id === nodeId)] = nextSearchable
    }
    return updated
  }

  private collectSubtreeIds(rootId: CanvasNodeId, idx: MaterializedGraphIndex): Set<string> {
    const allowed = new Set<string>([rootId])
    const rootNode = idx.byId.get(rootId)
    if (rootNode === undefined) return allowed
    const queue: CanvasNode[] = [rootNode]
    for (const current of queue) {
      for (const childId of current.members) {
        allowed.add(childId)
        queue.push(defined(idx.byId.get(childId)))
      }
    }
    return allowed
  }

  /**
   * Execute hybrid symbol, path, and FTS5 lexical search against stored and pre-indexed nodes.
   * @param spec - resolved search specification.
   * @returns ranked search hits and index version.
   */
  search(spec: CanvasSearchSpec): CanvasSearchResult {
    const idx = this.ensureGraphIndex()
    const subtreeFilter = spec.within === undefined ? null : this.collectSubtreeIds(spec.within, idx)
    const kindFilter = spec.kinds.length === 0 ? null : new Set<CanvasNodeKind>(spec.kinds)
    const tokens = sanitizeFtsTokens(spec.query)
    const lowerQuery = spec.query.toLowerCase()
    const lowerTokens = tokens.map(t => t.toLowerCase())

    const scored = new Map<string, { score: number; reasons: Set<string>; entry: SearchableNodeEntry }>()
    const addCandidate = (entry: SearchableNodeEntry, delta: number, reason: string): void => {
      const { node } = entry
      if (subtreeFilter !== null && !subtreeFilter.has(node.id)) return
      if (kindFilter !== null && !kindFilter.has(node.kind)) return
      const existing = scored.get(node.id)
      if (existing === undefined) {
        scored.set(node.id, { score: delta, reasons: new Set([reason]), entry })
      } else {
        existing.score += delta
        existing.reasons.add(reason)
      }
    }

    if (spec.mode === 'symbol' || spec.mode === 'hybrid') {
      for (const entry of idx.searchable) {
        const { node, lowerName, shortName, lowerPath } = entry
        if (subtreeFilter !== null && !subtreeFilter.has(node.id)) continue
        if (kindFilter !== null && !kindFilter.has(node.kind)) continue
        if (shortName === lowerQuery || lowerName === lowerQuery) {
          addCandidate(entry, 100, `exact symbol ${node.name}`)
        } else if (lowerName.includes(lowerQuery)) {
          addCandidate(entry, 65, `qualified name matches "${spec.query}"`)
        } else if (lowerTokens.length > 0 && lowerTokens.every(tok => lowerName.includes(tok))) {
          addCandidate(entry, 55, `qualified name contains ${lowerTokens.join(', ')}`)
        } else if (lowerTokens.some(tok => tok.length >= 3 && shortName.includes(tok))) {
          addCandidate(entry, 28, 'symbol token match')
        }

        if (lowerPath.length > 0 && lowerPath.includes(lowerQuery)) {
          addCandidate(entry, 40, `path matches "${spec.query}"`)
        } else if (lowerPath.length > 0 && lowerTokens.length > 0 && lowerTokens.every(tok => lowerPath.includes(tok))) {
          addCandidate(entry, 25, `path contains ${lowerTokens.join(', ')}`)
        }
      }
    }

    if ((spec.mode === 'lexical' || spec.mode === 'hybrid') && tokens.length > 0) {
      const ftsExpr = tokens.map(tok => `"${tok.replaceAll('"', '""')}"*`).join(' OR ')
      const ftsRows = this.stmts.ftsSearch.all(ftsExpr) as Array<{ node_id: string; rank: number }>
      for (const ftsRow of ftsRows) {
        const entry = idx.searchableById.get(ftsRow.node_id as CanvasNodeId)
        if (entry === undefined) continue
        const boost = Math.max(5, Math.round(30 / (1 + Math.abs(ftsRow.rank))))
        addCandidate(entry, boost, 'lexical match')
      }
    }

    const ranked = [...scored.values()].sort(
      (a, b) => b.score - a.score || a.entry.node.level - b.entry.node.level || a.entry.node.id.localeCompare(b.entry.node.id),
    )
    const total = ranked.length
    const truncated = total > spec.limit
    const hits: CanvasSearchHit[] = ranked.slice(0, spec.limit).map(({ score, reasons, entry }) => {
      const { node, preview } = entry
      return {
        id: node.id,
        kind: node.kind,
        score: Math.round(score * 100) / 100,
        why: [...reasons].join('; '),
        preview,
        ...(node.span === undefined
          ? {}
          : {
            path: node.span.path,
            lines: [node.span.startLine, node.span.endLine],
          }),
      }
    })

    return {
      indexVersion: idx.version,
      hits,
      truncated,
      total,
    }
  }
}
