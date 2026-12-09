/**
 * Service Definition for the `ctx.canvas` multi-resolution code canvas capability seam.
 *
 * Declares the workspace-isolated multi-resolution graph indexing, Personalized PageRank (PPR)
 * spreading-activation attention, 1-step multi-resolution focus slicing, hierarchical subgraph
 * inspection, reversible unfold, and multi-hop trace interface implemented by
 * `@deepseek-ai/dsh-canvas-indexer` and consumed by `@deepseek-ai/dsh-tool-canvas`,
 * `@deepseek-ai/dsh-canvas-context`, and `@deepseek-ai/dsh-client-ui-canvas`.
 *
 * @module @deepseek-ai/dsh-canvas
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  CANVAS_NOTE_RECORD, CANVAS_SNAPSHOT_RECORD,
  type CanvasEdge, type CanvasEdgeDirection, type CanvasEdgeType, type CanvasEvictionResult,
  type CanvasFocusRequest, type CanvasFocusResult, type CanvasFocusSeed, type CanvasFocusSpec,
  type CanvasFoldResult, type CanvasIndexReport, type CanvasNode, type CanvasNodeId,
  type CanvasSearchRequest, type CanvasSearchResult, type CanvasSearchSpec, type CanvasSubgraph,
  type CanvasSummaryRefreshReport, type CanvasTraceRequest, type CanvasTraceResult, type CanvasTraceSpec,
  type CanvasTrajectory, type CanvasUnfoldLevel, type CanvasUnfoldRequest, type CanvasUnfoldResult,
  type CanvasUnfoldSpec, type CanvasViewState, type CanvasWorkspaceSnapshot,
} from './types.ts'

export { CanvasError, type CanvasErrorCode } from './error.ts'
export { CANVAS_NOTE_RECORD, CANVAS_SNAPSHOT_RECORD }
export type {
  CanvasBlockContract, CanvasBlockLink, CanvasEdge, CanvasEdgeDirection, CanvasEdgeType,
  CanvasEvictionEntry, CanvasEvictionResult, CanvasFocusRequest, CanvasFocusResult, CanvasFocusSeed,
  CanvasFocusSliceItem, CanvasFocusSpec, CanvasFoldResult, CanvasHyperedge, CanvasHyperedgeId,
  CanvasHyperedgeMember, CanvasHyperedgeResource, CanvasHyperedgeRole, CanvasIndexReport, CanvasLod,
  CanvasNode, CanvasNodeId, CanvasNodeKind, CanvasNodeRepr, CanvasNote, CanvasNoteEntry,
  CanvasNoteEvent, CanvasProjectCheck, CanvasSearchHit, CanvasSearchMode, CanvasSearchRequest, CanvasSearchResult,
  CanvasSearchSpec, CanvasSnapshotEvent, CanvasSourceSpan, CanvasSubgraph, CanvasSubgraphCrumb,
  CanvasSummaryRefreshReport, CanvasTokenEstimates, CanvasTraceLevel, CanvasTraceNeighbor,
  CanvasTraceRequest, CanvasTraceResult, CanvasTraceSpec, CanvasTrajectory, CanvasTrajectoryStep,
  CanvasUnfoldLevel, CanvasUnfoldRequest, CanvasUnfoldResult, CanvasUnfoldSpec, CanvasViewAction,
  CanvasViewEntry, CanvasViewState, CanvasWorkspaceSnapshot,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    canvas: CanvasService
    canvasContext: CanvasContextService
  }
}

/** Session-level multi-resolution canvas context controller (`ctx.canvasContext`). */
export interface CanvasContextService {
  /**
   * Read the current projected {@link CanvasViewState} synchronously for `session`.
   * @param session - active Session whose committed canvas plugin records are folded.
   * @returns current whole-value canvas view state.
   */
  getView(session: Session): CanvasViewState
  /**
   * Record an executed unfold into `session`'s durable canvas log.
   * @param session - active Session receiving the view transition.
   * @param input - workspace root, unfold result, reason, and optional carrier (`surfaceSeq` / `callId`).
   * @returns updated whole-value canvas view state.
   */
  recordUnfold(session: Session, input: {
    readonly workspaceRoot: string
    readonly result: CanvasUnfoldResult
    readonly reason: string
    readonly surfaceSeq?: SessionSeq
    readonly callId?: string
  }): CanvasViewState
  /**
   * Record a 1-step multi-resolution focus slice (`canvas_focus`) into `session`'s durable canvas log.
   * @param session - active Session receiving the focus slice.
   * @param input - workspace root, focus result, and optional `callId` carrying the rendered slice.
   * @returns updated whole-value canvas view state.
   */
  recordFocus(session: Session, input: {
    readonly workspaceRoot: string
    readonly result: CanvasFocusResult
    readonly callId?: string
  }): CanvasViewState
  /**
   * Recompute query-conditioned PPR attention from `session`'s active prompt, goals/todos, reads/edits, and pins.
   * @param session - active Session whose soft attention field is refreshed.
   * @param workspaceRoot - canonical workspace directory.
   * @param signal - optional cooperative cancellation signal.
   * @returns updated whole-value canvas view state.
   */
  refreshAttention(session: Session, workspaceRoot: string, signal?: AbortSignal): Promise<CanvasViewState>
  /**
   * Fold `node` back to a coarser level or the system map and optionally persist an investigation note.
   * @param session - active Session whose canvas view is mutated.
   * @param input - workspace root, target node, optional target level, note, and `logicalOnly` flag.
   * @param signal - optional cooperative cancellation signal.
   * @returns fold outcome including updated state, replaced surface seqs, and reclaimed tokens.
   */
  fold(session: Session, input: {
    readonly workspaceRoot: string
    readonly node: CanvasNodeId
    readonly to?: CanvasUnfoldLevel
    readonly note?: string
    readonly author?: 'agent' | 'user'
    readonly logicalOnly?: boolean
  }, signal?: AbortSignal): Promise<CanvasFoldResult>
  /**
   * Pin or unpin `node` in `session`'s canvas view.
   * @param session - active Session whose canvas view is mutated.
   * @param node - target node identifier.
   * @param pinned - desired pinned state.
   * @returns updated whole-value canvas view state.
   */
  setPinned(session: Session, node: CanvasNodeId, pinned: boolean): CanvasViewState
  /**
   * Append a hash-anchored durable investigation note to `session` and reflect it in `canvasView`.
   * @param session - active Session receiving the note.
   * @param input - note text, author, optional target node identifier, and optional `contentHash`.
   * @returns updated whole-value canvas view state.
   */
  addNote(session: Session, input: {
    readonly node?: CanvasNodeId
    readonly text: string
    readonly author: 'agent' | 'user'
    readonly contentHash?: string
  }): CanvasViewState
  /**
   * Render a compact `<canvas-view ...>` overview of `session`'s working set, attention, and notes.
   * @param session - active Session to inspect.
   * @returns formatted plain-text canvas view report.
   */
  formatView(session: Session): string
  /**
   * Run an Epoch-level KV-cache-preserving multi-resolution compaction sweep when Session context exceeds watermarks.
   * @param session - active Session whose context pressure is checked.
   * @param workspaceRoot - canonical workspace directory.
   * @param signal - optional cooperative cancellation signal.
   * @returns Epoch sweep report with updated state and coarsened entries.
   */
  enforceBudget(session: Session, workspaceRoot: string, signal?: AbortSignal): Promise<CanvasEvictionResult>
  /**
   * Extract the chronological canvas trajectory and edited-file context hit rate from `session`.
   * @param session - Session whose committed log is inspected.
   * @param editedFiles - optional workspace-relative paths modified during the task.
   * @returns structured {@link CanvasTrajectory} report.
   */
  exportTrajectory(session: Session, editedFiles?: readonly string[]): CanvasTrajectory
}

/** Abstract multi-resolution code canvas service (`ctx.canvas`). */
export abstract class CanvasService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'canvas')
  }

  /**
   * Build or incrementally refresh the multi-resolution code index for `workspaceRoot`.
   * @param workspaceRoot - absolute path to the target workspace directory.
   * @param options - optional rebuild and repartition flags plus cooperative cancellation.
   * @returns summary metrics for the resulting workspace index version.
   */
  abstract ensureIndexed(workspaceRoot: string, options?: {
    readonly forceRebuild?: boolean
    readonly repartition?: boolean
    readonly signal?: AbortSignal
  }): Promise<CanvasIndexReport>

  /**
   * Incrementally update an existing workspace index for changed relative or absolute file paths.
   * @param workspaceRoot - absolute path to the indexed workspace directory.
   * @param changedPaths - workspace-relative or absolute paths that were added, modified, or deleted.
   * @param signal - optional cancellation signal.
   * @returns summary metrics for the updated workspace index version.
   */
  abstract updatePaths(workspaceRoot: string, changedPaths: readonly string[], signal?: AbortSignal): Promise<CanvasIndexReport>

  /**
   * Read the L0/L1 system map and staleness snapshot for `workspaceRoot`, indexing lazily on first access.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param signal - optional cancellation signal.
   * @param options - optional attention distribution used to rank visible blocks.
   * @returns current index version, L0/L1 map text, token estimate, and stale node list.
   */
  abstract getSnapshot(workspaceRoot: string, signal?: AbortSignal, options?: {
    readonly attention?: Readonly<Record<string, number>>
  }): Promise<CanvasWorkspaceSnapshot>

  /**
   * Read a hierarchical compound subgraph (`sys:`, `blk:*`, `mod:*`, or `sym:*`) with ancestor
   * breadcrumbs, direct member nodes, and directed edges for semantic-zoom UI inspection.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param scope - container node identifier (defaults to `'sys:'`).
   * @param signal - optional cancellation signal.
   * @returns scoped subgraph nodes, edges, block links, and ancestor breadcrumbs.
   */
  async getSubgraph(
    workspaceRoot: string,
    scope?: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<CanvasSubgraph> {
    const snap = await this.getSnapshot(workspaceRoot, signal)
    const rootId = (scope ?? 'sys:') as CanvasNodeId
    const rootNode = await this.getNode(workspaceRoot, rootId, signal)
    if (rootNode === undefined) {
      return {
        indexVersion: snap.version,
        scope: rootId,
        breadcrumbs: [],
        nodes: [],
        edges: [],
        blockLinks: [],
      }
    }
    const nodes: CanvasNode[] = []
    for (const memberId of rootNode.members) {
      const child = await this.getNode(workspaceRoot, memberId, signal)
      if (child !== undefined) nodes.push(child)
    }
    return {
      indexVersion: snap.version,
      scope: rootNode.id,
      breadcrumbs: [{ id: rootNode.id, name: rootNode.name, kind: rootNode.kind, level: rootNode.level }],
      nodes,
      edges: [],
      blockLinks: [],
    }
  }

  /**
   * Compute Personalized PageRank (PPR) spreading-activation scores $a_t(v) \in [0, 1]$ across the
   * workspace graph from weighted node or lexical seeds.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param seeds - weighted node or query seeds.
   * @param options - optional damping factor, max output count, and cancellation signal.
   * @returns normalized attention score map (`nodeId -> [0, 1]`).
   */
  async computeAttention(
    workspaceRoot: string,
    seeds: readonly CanvasFocusSeed[],
    options?: {
      readonly damping?: number
      readonly limit?: number
      readonly signal?: AbortSignal
    },
  ): Promise<Readonly<Record<string, number>>> {
    options?.signal?.throwIfAborted()
    const out: Record<string, number> = {}
    let maxWeight = 0
    for (const seed of seeds) {
      if (seed.node !== undefined) {
        const w = seed.weight ?? 1
        const nextWeight = (out[seed.node] ?? 0) + w
        out[seed.node] = nextWeight
        if (nextWeight > maxWeight) maxWeight = nextWeight
      } else if (seed.query !== undefined && seed.query.trim().length > 0) {
        const spec = this.resolveSearch({ workspaceRoot, query: seed.query, limit: 5 })
        const res = await this.search(spec, options?.signal)
        for (const hit of res.hits) {
          const w = (seed.weight ?? 1) * hit.score
          const nextWeight = (out[hit.id] ?? 0) + w
          out[hit.id] = nextWeight
          if (nextWeight > maxWeight) maxWeight = nextWeight
        }
      }
    }
    if (maxWeight <= 0) return {}
    for (const [key, val] of Object.entries(out)) {
      out[key] = Math.round((val / maxWeight) * 10_000) / 10_000
    }
    return out
  }

  /**
   * Apply provider-owned defaults and budgets to a raw multi-resolution focus request.
   * @param request - caller-supplied focus parameters.
   * @returns validated focus specification for {@link focus}.
   */
  resolveFocus(request: CanvasFocusRequest): CanvasFocusSpec {
    return {
      workspaceRoot: request.workspaceRoot.trim(),
      query: request.query.trim(),
      seeds: request.seeds ?? [],
      budgetTokens: request.budgetTokens ?? 3_600,
      hops: Math.max(1, Math.min(3, request.hops ?? 2)),
      maxLevel: request.maxLevel ?? 'source',
      maxSourceTokens: 2_400,
      ...(request.lines === undefined ? {} : { lines: request.lines }),
    }
  }

  /**
   * Assemble a 1-step query-conditioned multi-resolution frustum slice (`L4` focal source + `L3`
   * 1-hop boundaries/outlines + `L2` 2-hop skeletons + `L1` block contracts) within `spec.budgetTokens`.
   * @param spec - resolved focus specification from {@link resolveFocus}.
   * @param signal - optional cancellation signal.
   * @returns multi-resolution focus slice and PPR attention map.
   */
  abstract focus(spec: CanvasFocusSpec, signal?: AbortSignal): Promise<CanvasFocusResult>

  /**
   * Acquire a cooperative consumer lease so providers defer closing underlying storage handles and
   * abort signals until the consumer finishes its own asynchronous teardown.
   * @returns idempotent lease-release callback.
   */
  retainConsumer(): () => void {
    return () => {}
  }

  /**
   * Look up a single graph node by its stable identifier in an indexed workspace.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param id - stable `CanvasNodeId` (`sys:`, `blk:*`, `mod:*`, `sym:*`, `seg:*`).
   * @param signal - optional cancellation signal.
   * @returns the stored node, or `undefined` when absent from the current index.
   */
  abstract getNode(workspaceRoot: string, id: CanvasNodeId, signal?: AbortSignal): Promise<CanvasNode | undefined>

  /**
   * Read incident directed edges for `id` in an indexed workspace.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param id - node identifier whose edges are queried.
   * @param options - optional edge-type and direction filter plus cancellation signal.
   * @returns matching edges ordered deterministically by `(from, to, type)`.
   */
  abstract getEdges(workspaceRoot: string, id: CanvasNodeId, options?: {
    readonly type?: CanvasEdgeType
    readonly dir?: CanvasEdgeDirection
    readonly signal?: AbortSignal
  }): Promise<readonly CanvasEdge[]>

  /**
   * Compute shortest undirected hop distance between two nodes in the workspace graph, bounded by `maxHops`.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param a - first node identifier.
   * @param b - second node identifier.
   * @param maxHops - maximum BFS hops before returning `Infinity`; defaults to provider cap.
   * @param signal - optional cancellation signal.
   * @returns non-negative integer hop count, or `Infinity` when unreachable within `maxHops`.
   */
  abstract distance(workspaceRoot: string, a: CanvasNodeId, b: CanvasNodeId, maxHops?: number, signal?: AbortSignal): Promise<number>

  /**
   * Compute minimum undirected hop distance from any of `roots` to each target, bounded by `maxHops`.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param roots - source node identifiers (for example the active focus).
   * @param targets - node identifiers whose distance is requested.
   * @param maxHops - maximum hops before a target counts as unreachable; defaults to `6`.
   * @param signal - optional cancellation signal.
   * @returns distance per target; `Infinity` when unreachable within `maxHops` or when `roots` is empty.
   */
  async distancesFrom(
    workspaceRoot: string,
    roots: readonly CanvasNodeId[],
    targets: readonly CanvasNodeId[],
    maxHops: number = 6,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<CanvasNodeId, number>> {
    const result = new Map<CanvasNodeId, number>()
    for (const target of targets) {
      let best = Number.POSITIVE_INFINITY
      for (const root of roots) {
        const d = await this.distance(workspaceRoot, root, target, maxHops, signal)
        if (d < best) best = d
      }
      result.set(target, best)
    }
    return result
  }

  /**
   * Apply provider-owned defaults and caps to a raw search request.
   * @param request - caller-supplied search parameters.
   * @returns validated, clamped search specification for {@link search}.
   */
  abstract resolveSearch(request: CanvasSearchRequest): CanvasSearchSpec

  /**
   * Execute a hybrid symbol, path, and FTS5 lexical search against the workspace code graph.
   * @param spec - resolved search specification from {@link resolveSearch}.
   * @param signal - optional cancellation signal.
   * @returns ranked search hits and truncation metadata.
   */
  abstract search(spec: CanvasSearchSpec, signal?: AbortSignal): Promise<CanvasSearchResult>

  /**
   * Apply provider-owned defaults and single-unfold token caps to a raw unfold request.
   * @param request - caller-supplied unfold parameters.
   * @returns validated unfold specification for {@link unfold}.
   */
  abstract resolveUnfold(request: CanvasUnfoldRequest): CanvasUnfoldSpec

  /**
   * Render a canvas node at the requested LOD (`block`, `boundary`, `module`, `symbol`, or fresh `source`).
   * @param spec - resolved unfold specification from {@link resolveUnfold}.
   * @param signal - optional cancellation signal.
   * @returns rendered representation, token estimate, span metadata, and segment guidance when capped.
   */
  abstract unfold(spec: CanvasUnfoldSpec, signal?: AbortSignal): Promise<CanvasUnfoldResult>

  /**
   * Apply provider-owned defaults, hop bounds, and neighbor caps to a raw trace request.
   * @param request - caller-supplied trace parameters.
   * @returns validated trace specification for {@link trace}.
   */
  abstract resolveTrace(request: CanvasTraceRequest): CanvasTraceSpec

  /**
   * Traverse multi-hop call, import, inheritance, dataflow, or hyperedges around `spec.node`.
   * @param spec - resolved trace specification from {@link resolveTrace}.
   * @param signal - optional cancellation signal.
   * @returns reached neighbors, traversed edges, incident hyperedges, and rendered summary text.
   */
  abstract trace(spec: CanvasTraceSpec, signal?: AbortSignal): Promise<CanvasTraceResult>

  /**
   * Persist an LLM- or human-authored L1/L0 summary anchored to `node`'s current `subtreeHash`.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param node - target `sys:` or `blk:*` node identifier.
   * @param summary - concise interface summary text.
   * @param signal - optional cancellation signal.
   * @returns updated node snapshot.
   */
  abstract setSummary(workspaceRoot: string, node: CanvasNodeId, summary: string, signal?: AbortSignal): Promise<CanvasNode>

  /**
   * Generate and persist bottom-up LLM summaries for stale or unsummarized `blk:*` and `sys:` nodes.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param options - optional node filter, Session fallback LLM route, and cancellation signal.
   * @returns counts and identifiers of refreshed nodes.
   */
  abstract refreshSummaries(workspaceRoot: string, options?: {
    readonly nodeIds?: readonly CanvasNodeId[]
    readonly force?: boolean
    readonly fallbackRoute?: { readonly provider: string; readonly model: string }
    readonly signal?: AbortSignal
  }): Promise<CanvasSummaryRefreshReport>
}

export default CanvasService
