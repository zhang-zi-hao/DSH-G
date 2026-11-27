/**
 * Per-workspace `node:sqlite` graph store with WAL durability, `application_id` safety verification,
 * incremental per-file fact caching, FTS5 lexical indexing, and BFS hop-distance queries.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/sqlite-store
 */

import { mkdirSync, openSync, closeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
} from '@deepseek-ai/dsh-canvas'
import { compactSingleLine, defined, shortHash, type FileFacts } from './facts.ts'
import type { CompiledCanvasGraph } from './graph-builder.ts'
import type { GraphReadView } from './render.ts'

/** Dedicated SQLite `application_id` (`"DSHC"`) protecting non-canvas databases from derived resets. */
export const CANVAS_SQLITE_APPLICATION_ID = 0x44534843

/** Schema generation for derived canvas databases; mismatched derived versions reset cleanly in place. */
export const CANVAS_SQLITE_SCHEMA_VERSION = 1

const RECOGNIZED_TABLES = new Set([
  'canvas_meta',
  'indexed_files',
  'module_blocks',
  'node_summaries',
  'nodes',
  'edges',
  'block_links',
  'hyperedges',
  'nodes_fts',
  'nodes_fts_data',
  'nodes_fts_idx',
  'nodes_fts_content',
  'nodes_fts_docsize',
  'nodes_fts_config',
])

/** Cached file metadata stored in `indexed_files` for fast incremental change detection. */
export interface StoredFileEntry {
  readonly path: string
  readonly mtimeMs: number
  readonly sizeBytes: number
  readonly contentHash: string
  readonly facts: FileFacts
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

/**
 * Persistent SQLite-backed multi-resolution graph store for one workspace root.
 */
export class SqliteCanvasStore implements GraphReadView {
  /** Resolved SQLite database path or `':memory:'`. */
  readonly dbPath: string
  /** Canonical workspace root directory indexed by this store. */
  readonly workspaceRoot: string
  private readonly db: DatabaseSync
  private closed = false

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
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS canvas_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL,
        graph_digest TEXT NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO canvas_meta (singleton, version, graph_digest) VALUES (1, 0, '');

      CREATE TABLE IF NOT EXISTS indexed_files (
        path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        facts_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS module_blocks (
        path TEXT PRIMARY KEY,
        block_id TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS node_summaries (
        node_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        summary_basis TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        level INTEGER NOT NULL,
        name TEXT NOT NULL,
        parent TEXT,
        file_path TEXT,
        start_line INTEGER,
        end_line INTEGER,
        subtree_hash TEXT NOT NULL,
        stale INTEGER NOT NULL,
        node_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_nodes_kind ON nodes(kind);
      CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent);
      CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);

      CREATE TABLE IF NOT EXISTS edges (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        type TEXT NOT NULL,
        weight INTEGER NOT NULL,
        PRIMARY KEY (from_id, to_id, type)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_id);

      CREATE TABLE IF NOT EXISTS block_links (
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        link_json TEXT NOT NULL,
        PRIMARY KEY (from_id, to_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hyperedges (
        id TEXT PRIMARY KEY,
        hyperedge_json TEXT NOT NULL
      ) STRICT;

      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
        node_id UNINDEXED,
        name,
        path,
        body,
        tokenize = 'unicode61'
      );
    `)
    this.db.exec(`PRAGMA user_version = ${String(CANVAS_SQLITE_SCHEMA_VERSION)}`)
  }

  /** Current monotonic index version (`0` before first build). */
  get version(): number {
    const row = this.db.prepare('SELECT version FROM canvas_meta WHERE singleton = 1').get() as { version: number }
    return row.version
  }

  /** Close the underlying SQLite handle idempotently. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /**
   * Read all cached file entries from `indexed_files`.
   * @returns cached entries keyed by workspace-relative path.
   */
  loadStoredFiles(): Map<string, StoredFileEntry> {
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
    return map
  }

  /**
   * Read persisted `modulePath -> blockId` assignments for stable incremental partitioning.
   * @returns stored block identifiers keyed by module path.
   */
  loadModuleBlocks(): Map<string, string> {
    const rows = this.db.prepare('SELECT path, block_id FROM module_blocks').all() as Array<{
      path: string
      block_id: string
    }>
    return new Map(rows.map(r => [r.path, r.block_id]))
  }

  /**
   * Read persisted L0/L1 summaries and their `summaryBasis` subtree hashes.
   * @returns stored summary records keyed by node id.
   */
  loadSummaries(): Map<string, { summary: string; summaryBasis: string }> {
    const rows = this.db.prepare('SELECT node_id, summary, summary_basis FROM node_summaries').all() as Array<{
      node_id: string
      summary: string
      summary_basis: string
    }>
    return new Map(rows.map(r => [r.node_id, { summary: r.summary, summaryBasis: r.summary_basis }]))
  }

  /**
   * Atomically commit file-fact diffs and compiled graph tables inside one SQLite transaction.
   * Increments `version` when `version === 0` or the root `sys:` `subtreeHash` / graph digest changed.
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
    const currentMeta = this.db.prepare(
      'SELECT version, graph_digest FROM canvas_meta WHERE singleton = 1',
    ).get() as { version: number; graph_digest: string }

    const graphChanged = currentMeta.version === 0 || currentMeta.graph_digest !== nextDigest
    const nextVersion = graphChanged ? currentMeta.version + 1 : currentMeta.version

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const deleteFileStmt = this.db.prepare('DELETE FROM indexed_files WHERE path = ?')
      for (const path of deletedPaths) deleteFileStmt.run(path)

      const upsertFileStmt = this.db.prepare(`
        INSERT INTO indexed_files (path, mtime_ms, size_bytes, content_hash, facts_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          size_bytes = excluded.size_bytes,
          content_hash = excluded.content_hash,
          facts_json = excluded.facts_json
      `)
      for (const entry of upsertedFiles) {
        upsertFileStmt.run(
          entry.path,
          entry.mtimeMs,
          entry.sizeBytes,
          entry.contentHash,
          JSON.stringify(entry.facts),
        )
      }

      if (graphChanged) {
        // Every derived table below is diffed against its stored rows, so an edit that only touches
        // one file rewrites only the rows that file changed instead of the whole graph.
        const priorBlocks = this.loadModuleBlocks()
        const deleteModBlk = this.db.prepare('DELETE FROM module_blocks WHERE path = ?')
        const upsertModBlk = this.db.prepare(
          'INSERT INTO module_blocks (path, block_id) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET block_id = excluded.block_id',
        )
        for (const modPath of priorBlocks.keys()) {
          if (!compiled.moduleBlocks.has(modPath)) deleteModBlk.run(modPath)
        }
        for (const [modPath, blkId] of compiled.moduleBlocks) {
          if (priorBlocks.get(modPath) !== blkId) upsertModBlk.run(modPath, blkId)
        }

        // Diff `nodes` & `nodes_fts` against existing stored subtree hashes so unchanged nodes stay untouched.
        const existingRows = this.db.prepare('SELECT id, subtree_hash, stale FROM nodes').all() as Array<{
          id: string
          subtree_hash: string
          stale: number
        }>
        const existingMap = new Map(existingRows.map(r => [r.id, r]))

        const deleteNodeStmt = this.db.prepare('DELETE FROM nodes WHERE id = ?')
        const deleteFtsStmt = this.db.prepare('DELETE FROM nodes_fts WHERE node_id = ?')
        for (const oldId of existingMap.keys()) {
          if (!compiled.nodes.has(oldId as CanvasNodeId)) {
            deleteNodeStmt.run(oldId)
            deleteFtsStmt.run(oldId)
          }
        }

        const upsertNodeStmt = this.db.prepare(`
          INSERT INTO nodes (id, kind, level, name, parent, file_path, start_line, end_line, subtree_hash, stale, node_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            level = excluded.level,
            name = excluded.name,
            parent = excluded.parent,
            file_path = excluded.file_path,
            start_line = excluded.start_line,
            end_line = excluded.end_line,
            subtree_hash = excluded.subtree_hash,
            stale = excluded.stale,
            node_json = excluded.node_json
        `)
        const insertFtsStmt = this.db.prepare(
          'INSERT INTO nodes_fts (node_id, name, path, body) VALUES (?, ?, ?, ?)',
        )

        for (const [id, node] of compiled.nodes) {
          const prev = existingMap.get(id)
          const staleInt = node.stale ? 1 : 0
          if (prev !== undefined && prev.subtree_hash === node.subtreeHash && prev.stale === staleInt) {
            continue
          }
          upsertNodeStmt.run(
            id,
            node.kind,
            node.level,
            node.name,
            node.parent,
            node.span?.path ?? null,
            node.span?.startLine ?? null,
            node.span?.endLine ?? null,
            node.subtreeHash,
            staleInt,
            JSON.stringify(node),
          )
          deleteFtsStmt.run(id)
          const bodyText = [
            node.repr.summary ?? '',
            node.repr.contract?.responsibility ?? '',
            defined(node.repr.skeleton),
            node.repr.outline ?? '',
          ].filter(s => s.length > 0).join('\n')
          insertFtsStmt.run(id, node.name, node.span?.path ?? '', bodyText)
        }

        const edgeKey = (from: string, to: string, type: string): string => `${from}\u0000${to}\u0000${type}`
        const priorEdges = new Map(
          (this.db.prepare('SELECT from_id, to_id, type, weight FROM edges').all() as Array<{
            from_id: string
            to_id: string
            type: string
            weight: number
          }>).map(r => [edgeKey(r.from_id, r.to_id, r.type), r]),
        )
        const nextEdgeKeys = new Set<string>()
        const upsertEdge = this.db.prepare(`
          INSERT INTO edges (from_id, to_id, type, weight) VALUES (?, ?, ?, ?)
          ON CONFLICT(from_id, to_id, type) DO UPDATE SET weight = excluded.weight
        `)
        for (const edge of compiled.edges) {
          const key = edgeKey(edge.from, edge.to, edge.type)
          nextEdgeKeys.add(key)
          if (priorEdges.get(key)?.weight !== edge.weight) upsertEdge.run(edge.from, edge.to, edge.type, edge.weight)
        }
        const deleteEdge = this.db.prepare('DELETE FROM edges WHERE from_id = ? AND to_id = ? AND type = ?')
        for (const [key, row] of priorEdges) {
          if (!nextEdgeKeys.has(key)) deleteEdge.run(row.from_id, row.to_id, row.type)
        }

        const linkKey = (from: string, to: string): string => `${from}\u0000${to}`
        const priorLinks = new Map(
          (this.db.prepare('SELECT from_id, to_id, link_json FROM block_links').all() as Array<{
            from_id: string
            to_id: string
            link_json: string
          }>).map(r => [linkKey(r.from_id, r.to_id), r]),
        )
        const nextLinkKeys = new Set<string>()
        const upsertLink = this.db.prepare(`
          INSERT INTO block_links (from_id, to_id, link_json) VALUES (?, ?, ?)
          ON CONFLICT(from_id, to_id) DO UPDATE SET link_json = excluded.link_json
        `)
        for (const link of compiled.blockLinks) {
          const key = linkKey(link.from, link.to)
          const json = JSON.stringify(link)
          nextLinkKeys.add(key)
          if (priorLinks.get(key)?.link_json !== json) upsertLink.run(link.from, link.to, json)
        }
        const deleteLink = this.db.prepare('DELETE FROM block_links WHERE from_id = ? AND to_id = ?')
        for (const [key, row] of priorLinks) {
          if (!nextLinkKeys.has(key)) deleteLink.run(row.from_id, row.to_id)
        }

        const priorHyper = new Map(
          (this.db.prepare('SELECT id, hyperedge_json FROM hyperedges').all() as Array<{
            id: string
            hyperedge_json: string
          }>).map(r => [r.id, r.hyperedge_json]),
        )
        const nextHyperIds = new Set<string>()
        const upsertHe = this.db.prepare(`
          INSERT INTO hyperedges (id, hyperedge_json) VALUES (?, ?)
          ON CONFLICT(id) DO UPDATE SET hyperedge_json = excluded.hyperedge_json
        `)
        for (const he of compiled.hyperedges) {
          const json = JSON.stringify(he)
          nextHyperIds.add(he.id)
          if (priorHyper.get(he.id) !== json) upsertHe.run(he.id, json)
        }
        const deleteHe = this.db.prepare('DELETE FROM hyperedges WHERE id = ?')
        for (const id of priorHyper.keys()) {
          if (!nextHyperIds.has(id)) deleteHe.run(id)
        }

        this.db.prepare(
          'UPDATE canvas_meta SET version = ?, graph_digest = ? WHERE singleton = 1',
        ).run(nextVersion, nextDigest)
      }

      this.db.exec('COMMIT')
      return nextVersion
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Update cached `mtime_ms` and `size_bytes` for files whose content hash did not change.
   * @param entries - refreshed file metadata entries.
   */
  refreshFileMetadata(entries: readonly StoredFileEntry[]): void {
    const stmt = this.db.prepare('UPDATE indexed_files SET mtime_ms = ?, size_bytes = ? WHERE path = ?')
    for (const entry of entries) {
      stmt.run(entry.mtimeMs, entry.sizeBytes, entry.path)
    }
  }

  /** Retrieve one stored node by id. */
  getNode(id: CanvasNodeId): CanvasNode | undefined {
    const row = this.db.prepare('SELECT node_json FROM nodes WHERE id = ?').get(id) as { node_json: string } | undefined
    return row === undefined ? undefined : (JSON.parse(row.node_json) as CanvasNode)
  }

  /** List all `block` nodes ordered by identifier. */
  getBlockNodes(): readonly CanvasNode[] {
    const rows = this.db.prepare(
      "SELECT node_json FROM nodes WHERE kind = 'block' ORDER BY id",
    ).all() as Array<{ node_json: string }>
    return rows.map(r => JSON.parse(r.node_json) as CanvasNode)
  }

  /**
   * List all stale node identifiers ordered lexicographically.
   * @returns stale node identifiers.
   */
  getStaleNodeIds(): readonly CanvasNodeId[] {
    const rows = this.db.prepare(
      'SELECT id FROM nodes WHERE stale = 1 ORDER BY id',
    ).all() as Array<{ id: string }>
    return rows.map(r => brandString<CanvasNodeId>(r.id))
  }

  /**
   * Read graph node/edge summary counts.
   * @returns per-kind node and edge counts across the index.
   */
  summaryCounts(): {
    nodes: number
    edges: number
    blocks: number
    modules: number
    symbols: number
    segments: number
    hyperedges: number
    staleSummaries: number
  } {
    const kindRows = this.db.prepare(
      'SELECT kind, COUNT(*) AS cnt FROM nodes GROUP BY kind',
    ).all() as Array<{ kind: string; cnt: number }>
    const byKind = new Map(kindRows.map(r => [r.kind, r.cnt]))
    const totalNodes = kindRows.reduce((s, r) => s + r.cnt, 0)
    const { cnt: edges } = this.db.prepare('SELECT COUNT(*) AS cnt FROM edges').get() as { cnt: number }
    const { cnt: hyperedges } = this.db.prepare('SELECT COUNT(*) AS cnt FROM hyperedges').get() as { cnt: number }
    const { cnt: staleSummaries } = this.db.prepare('SELECT COUNT(*) AS cnt FROM nodes WHERE stale = 1').get() as { cnt: number }
    return {
      nodes: totalNodes,
      edges,
      blocks: byKind.get('block') ?? 0,
      modules: byKind.get('module') ?? 0,
      symbols: (byKind.get('class') ?? 0) + (byKind.get('function') ?? 0),
      segments: byKind.get('segment') ?? 0,
      hyperedges,
      staleSummaries,
    }
  }

  /** Read high-level counts required by {@link GraphReadView}. */
  counts(): { blocks: number; modules: number; symbols: number } {
    const c = this.summaryCounts()
    return { blocks: c.blocks, modules: c.modules, symbols: c.symbols }
  }

  /**
   * Query incident directed edges around `id`.
   * @param id - origin or target node identifier.
   * @param filter - optional edge type and direction filter.
   * @returns matching directed edges.
   */
  getEdges(
    id: CanvasNodeId,
    filter?: { readonly type?: CanvasEdgeType; readonly dir?: CanvasEdgeDirection },
  ): readonly CanvasEdge[] {
    const dir = filter?.dir ?? 'both'
    const rows = dir === 'out'
      ? this.db.prepare('SELECT from_id, to_id, type, weight FROM edges WHERE from_id = ? ORDER BY from_id, to_id, type').all(id)
      : dir === 'in'
        ? this.db.prepare('SELECT from_id, to_id, type, weight FROM edges WHERE to_id = ? ORDER BY from_id, to_id, type').all(id)
        : this.db.prepare('SELECT from_id, to_id, type, weight FROM edges WHERE from_id = ? OR to_id = ? ORDER BY from_id, to_id, type').all(id, id)

    return (rows as Array<{ from_id: string; to_id: string; type: CanvasEdgeType; weight: number }>)
      .filter(r => filter?.type === undefined || r.type === filter.type)
      .map(r => ({
        from: brandString<CanvasNodeId>(r.from_id),
        to: brandString<CanvasNodeId>(r.to_id),
        type: r.type,
        weight: r.weight,
      }))
  }

  /** Query cross-block links, optionally restricted to one block's incoming and outgoing nets. */
  getBlockLinks(blockId?: CanvasNodeId): readonly CanvasBlockLink[] {
    const rows = blockId === undefined
      ? this.db.prepare('SELECT link_json FROM block_links ORDER BY from_id, to_id').all()
      : this.db.prepare('SELECT link_json FROM block_links WHERE from_id = ? OR to_id = ? ORDER BY from_id, to_id').all(blockId, blockId)
    return (rows as Array<{ link_json: string }>).map(r => JSON.parse(r.link_json) as CanvasBlockLink)
  }

  /** Query all hyperedges, or only those containing `nodeId`. */
  getHyperedges(nodeId?: CanvasNodeId): readonly CanvasHyperedge[] {
    const rows = this.db.prepare('SELECT hyperedge_json FROM hyperedges ORDER BY id').all() as Array<{ hyperedge_json: string }>
    const all = rows.map((r) => {
      const parsed = JSON.parse(r.hyperedge_json) as CanvasHyperedge
      return {
        ...parsed,
        id: brandString<CanvasHyperedgeId>(parsed.id),
      }
    })
    return nodeId === undefined
      ? all
      : all.filter(he => he.members.some(m => m.node === nodeId))
  }

  /**
   * Compute shortest undirected hop distance between `a` and `b` across all graph edges (`<= maxHops`).
   * @param a - starting node identifier.
   * @param b - destination node identifier.
   * @param maxHops - maximum breadth-first hop budget.
   * @returns shortest hop count, or `Infinity` when unreachable within `maxHops`.
   */
  distance(a: CanvasNodeId, b: CanvasNodeId, maxHops: number): number {
    if (a === b) return this.getNode(a) !== undefined ? 0 : Infinity
    if (this.getNode(a) === undefined || this.getNode(b) === undefined) return Infinity

    const visited = new Map<CanvasNodeId, number>([[a, 0]])
    const queue: CanvasNodeId[] = [a]
    for (const current of queue) {
      const d = defined(visited.get(current))
      if (d >= maxHops) continue
      for (const edge of this.getEdges(current)) {
        const next = edge.from === current ? edge.to : edge.from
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
    const pending = new Set(targets)
    const visited = new Map<CanvasNodeId, number>()
    const frontier: CanvasNodeId[] = []
    for (const root of roots) {
      if (visited.has(root) || this.getNode(root) === undefined) continue
      visited.set(root, 0)
      frontier.push(root)
      pending.delete(root)
    }
    const neighbors = this.db.prepare('SELECT from_id, to_id FROM edges WHERE from_id = ? OR to_id = ?')
    for (let i = 0; i < frontier.length && pending.size > 0; i += 1) {
      const current = frontier[i] as CanvasNodeId
      const d = defined(visited.get(current))
      if (d >= maxHops) continue
      for (const row of neighbors.all(current, current) as Array<{ from_id: string; to_id: string }>) {
        const next = brandString<CanvasNodeId>(row.from_id === current ? row.to_id : row.from_id)
        if (visited.has(next)) continue
        visited.set(next, d + 1)
        pending.delete(next)
        frontier.push(next)
      }
    }
    return new Map(targets.map(t => [t, visited.get(t) ?? Infinity]))
  }

  /**
   * Persist an L0/L1 summary on `nodeId` anchored to its current `subtreeHash`, clearing `stale`.
   * @param nodeId - target node identifier.
   * @param summary - summary text to persist.
   * @returns updated node snapshot.
   */
  setSummary(nodeId: CanvasNodeId, summary: string): CanvasNode {
    const existing = this.getNode(nodeId)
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

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(`
        INSERT INTO node_summaries (node_id, summary, summary_basis)
        VALUES (?, ?, ?)
        ON CONFLICT(node_id) DO UPDATE SET
          summary = excluded.summary,
          summary_basis = excluded.summary_basis
      `).run(nodeId, trimmed, existing.subtreeHash)

      this.db.prepare('UPDATE nodes SET stale = 0, node_json = ? WHERE id = ?').run(
        JSON.stringify(updated),
        nodeId,
      )
      this.db.prepare('UPDATE canvas_meta SET version = version + 1 WHERE singleton = 1').run()
      this.db.exec('COMMIT')
      return updated
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private collectSubtreeIds(rootId: CanvasNodeId): Set<string> {
    const allowed = new Set<string>([rootId])
    const queue: string[] = [rootId]
    const childStmt = this.db.prepare('SELECT id FROM nodes WHERE parent = ?')
    for (const current of queue) {
      const children = childStmt.all(current) as Array<{ id: string }>
      for (const child of children) {
        allowed.add(child.id)
        queue.push(child.id)
      }
    }
    return allowed
  }

  /**
   * Execute hybrid symbol, path, and FTS5 lexical search against stored nodes.
   * @param spec - resolved search specification.
   * @returns ranked search hits and index version.
   */
  search(spec: CanvasSearchSpec): CanvasSearchResult {
    const subtreeFilter = spec.within === undefined ? null : this.collectSubtreeIds(spec.within)
    const kindFilter = spec.kinds.length === 0 ? null : new Set<CanvasNodeKind>(spec.kinds)
    const tokens = sanitizeFtsTokens(spec.query)
    const lowerQuery = spec.query.toLowerCase()
    const lowerTokens = tokens.map(t => t.toLowerCase())

    const scored = new Map<string, { score: number; reasons: Set<string>; node: CanvasNode }>()
    const addCandidate = (node: CanvasNode, delta: number, reason: string): void => {
      if (node.kind === 'system') return
      if (subtreeFilter !== null && !subtreeFilter.has(node.id)) return
      if (kindFilter !== null && !kindFilter.has(node.kind)) return
      const existing = scored.get(node.id)
      if (existing === undefined) {
        scored.set(node.id, { score: delta, reasons: new Set([reason]), node })
      } else {
        existing.score += delta
        existing.reasons.add(reason)
      }
    }

    // 1) Symbol & path matching (`symbol` and `hybrid` modes).
    if (spec.mode === 'symbol' || spec.mode === 'hybrid') {
      const rows = this.db.prepare('SELECT node_json FROM nodes WHERE kind != \'system\'').all() as Array<{ node_json: string }>
      for (const row of rows) {
        const node = JSON.parse(row.node_json) as CanvasNode
        const lowerName = node.name.toLowerCase()
        const shortName = defined(node.name.split(/[#.]/u).at(-1)).toLowerCase()
        const lowerPath = (node.span?.path ?? '').toLowerCase()

        if (shortName === lowerQuery || lowerName === lowerQuery) {
          addCandidate(node, 100, `exact symbol ${node.name}`)
        } else if (lowerName.includes(lowerQuery)) {
          addCandidate(node, 65, `qualified name matches "${spec.query}"`)
        } else if (lowerTokens.length > 0 && lowerTokens.every(tok => lowerName.includes(tok))) {
          addCandidate(node, 55, `qualified name contains ${lowerTokens.join(', ')}`)
        } else if (lowerTokens.some(tok => tok.length >= 3 && shortName.includes(tok))) {
          addCandidate(node, 28, 'symbol token match')
        }

        if (lowerPath.length > 0 && lowerPath.includes(lowerQuery)) {
          addCandidate(node, 40, `path matches "${spec.query}"`)
        } else if (lowerPath.length > 0 && lowerTokens.length > 0 && lowerTokens.every(tok => lowerPath.includes(tok))) {
          addCandidate(node, 25, `path contains ${lowerTokens.join(', ')}`)
        }
      }
    }

    // 2) FTS5 BM25 lexical matching (`lexical` and `hybrid` modes).
    if ((spec.mode === 'lexical' || spec.mode === 'hybrid') && tokens.length > 0) {
      const ftsExpr = tokens.map(tok => `"${tok.replaceAll('"', '""')}"*`).join(' OR ')
      const ftsRows = this.db.prepare(`
        SELECT node_id, bm25(nodes_fts, 4.0, 2.0, 1.0) AS rank
        FROM nodes_fts
        WHERE nodes_fts MATCH ?
        ORDER BY rank
        LIMIT 200
      `).all(ftsExpr) as Array<{ node_id: string; rank: number }>
      for (const ftsRow of ftsRows) {
        const node = defined(this.getNode(ftsRow.node_id as CanvasNodeId))
        const boost = Math.max(5, Math.round(30 / (1 + Math.abs(ftsRow.rank))))
        addCandidate(node, boost, 'lexical match')
      }
    }

    const ranked = [...scored.values()].sort(
      (a, b) => b.score - a.score || a.node.level - b.node.level || a.node.id.localeCompare(b.node.id),
    )
    const total = ranked.length
    const truncated = total > spec.limit
    const hits: CanvasSearchHit[] = ranked.slice(0, spec.limit).map(({ score, reasons, node }) => {
      const firstSkelLine = defined(defined(node.repr.skeleton).split('\n')[0])
      const previewSource = node.kind === 'block' && node.repr.contract !== undefined
        ? node.repr.contract.responsibility
        : firstSkelLine
      return {
        id: node.id,
        kind: node.kind,
        score: Math.round(score * 100) / 100,
        why: [...reasons].join('; '),
        preview: compactSingleLine(previewSource, 160),
        ...(node.span === undefined
          ? {}
          : {
            path: node.span.path,
            lines: [node.span.startLine, node.span.endLine],
          }),
      }
    })

    return {
      indexVersion: this.version,
      hits,
      truncated,
      total,
    }
  }
}
