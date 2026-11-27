/**
 * Service Definition for the `ctx.canvas` multi-resolution code canvas capability seam.
 *
 * Declares the workspace-isolated multi-resolution graph indexing, retrieval, reversible unfold,
 * and multi-hop trace interface implemented by `@deepseek-ai/dsh-canvas-indexer` and consumed by
 * `@deepseek-ai/dsh-tool-canvas`, `@deepseek-ai/dsh-canvas-context`, and `@deepseek-ai/dsh-client-ui-canvas`.
 *
 * @module @deepseek-ai/dsh-canvas
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  CanvasEdge,
  CanvasEdgeDirection,
  CanvasEdgeType,
  CanvasEvictionResult,
  CanvasFoldResult,
  CanvasIndexReport,
  CanvasNode,
  CanvasNodeId,
  CanvasSearchRequest,
  CanvasSearchResult,
  CanvasSearchSpec,
  CanvasSummaryRefreshReport,
  CanvasTraceRequest,
  CanvasTraceResult,
  CanvasTraceSpec,
  CanvasTrajectory,
  CanvasUnfoldLevel,
  CanvasUnfoldRequest,
  CanvasUnfoldResult,
  CanvasUnfoldSpec,
  CanvasViewState,
  CanvasWorkspaceSnapshot,
} from './types.ts'

export { CanvasError, type CanvasErrorCode } from './error.ts'
export type {
  CanvasBlockContract,
  CanvasBlockLink,
  CanvasEdge,
  CanvasEdgeDirection,
  CanvasEdgeType,
  CanvasEvictionEntry,
  CanvasEvictionResult,
  CanvasFoldResult,
  CanvasHyperedge,
  CanvasHyperedgeId,
  CanvasHyperedgeMember,
  CanvasHyperedgeResource,
  CanvasHyperedgeRole,
  CanvasIndexReport,
  CanvasLod,
  CanvasNode,
  CanvasNodeId,
  CanvasNodeKind,
  CanvasNodeRepr,
  CanvasNote,
  CanvasNoteEntry,
  CanvasNoteEvent,
  CanvasSearchHit,
  CanvasSearchMode,
  CanvasSearchRequest,
  CanvasSearchResult,
  CanvasSearchSpec,
  CanvasSnapshotEvent,
  CanvasSourceSpan,
  CanvasSummaryRefreshReport,
  CanvasTokenEstimates,
  CanvasTraceLevel,
  CanvasTraceNeighbor,
  CanvasTraceRequest,
  CanvasTraceResult,
  CanvasTraceSpec,
  CanvasTrajectory,
  CanvasTrajectoryStep,
  CanvasUnfoldLevel,
  CanvasUnfoldRequest,
  CanvasUnfoldResult,
  CanvasUnfoldSpec,
  CanvasViewAction,
  CanvasViewEntry,
  CanvasViewState,
  CanvasWorkspaceSnapshot,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    canvas: CanvasService
    canvasContext: CanvasContextService
  }
}

/**
 * Session-level multi-resolution canvas context controller (`ctx.canvasContext`), implemented by
 * `@deepseek-ai/dsh-canvas-context` and consumed by `@deepseek-ai/dsh-tool-canvas` and M3 UI remotes.
 */
export interface CanvasContextService {
  /**
   * Read the current projected {@link CanvasViewState} synchronously for `session`.
   * @param session - active Session whose committed canvas events are folded.
   * @returns current whole-value canvas view state.
   */
  getView(session: Session): CanvasViewState
  /**
   * Record an executed unfold into `session`'s durable canvas log and compact any superseded unfold
   * of the same node.
   * @param session - active Session receiving the view transition.
   * @param input - workspace root, unfold result, reason, and the payload carrier: either the
   *   committed `tool/result` surface seq, or the model `callId` of the still-executing tool whose
   *   result will carry the payload (resolved against the surface when compaction is needed).
   * @returns updated whole-value canvas view state.
   */
  recordUnfold(
    session: Session,
    input: {
      readonly workspaceRoot: string
      readonly result: CanvasUnfoldResult
      readonly reason: string
      readonly surfaceSeq?: SessionSeq
      readonly callId?: string
    },
  ): CanvasViewState
  /**
   * Fold `node` back to a coarser level or the system map, replacing shadowed `tool/result` surface
   * nodes with compact placeholders and optionally persisting a durable investigation note.
   * @param session - active Session whose canvas view is mutated.
   * @param input - workspace root, target node, optional target level, and optional note.
   * @returns fold outcome including updated state, replaced surface seqs, and reclaimed tokens.
   */
  fold(
    session: Session,
    input: {
      readonly workspaceRoot: string
      readonly node: CanvasNodeId
      readonly to?: CanvasUnfoldLevel
      readonly note?: string
      readonly author?: 'agent' | 'user'
    },
  ): Promise<CanvasFoldResult>
  /**
   * Pin or unpin `node` in `session`'s canvas view; pinned nodes are exempt from budget eviction.
   * @param session - active Session whose canvas view is mutated.
   * @param node - target node identifier.
   * @param pinned - desired pinned state.
   * @returns updated whole-value canvas view state.
   */
  setPinned(session: Session, node: CanvasNodeId, pinned: boolean): CanvasViewState
  /**
   * Append a durable investigation note to `session` and reflect it in the projected canvas view.
   * @param session - active Session receiving the note.
   * @param input - note text, author, and optional target node identifier.
   * @returns updated whole-value canvas view state.
   */
  addNote(
    session: Session,
    input: {
      readonly node?: CanvasNodeId
      readonly text: string
      readonly author: 'agent' | 'user'
    },
  ): CanvasViewState
  /**
   * Render a compact `<canvas-view ...>` overview of `session`'s current working set, focus, notes,
   * and budget utilization.
   * @param session - active Session to inspect.
   * @returns formatted plain-text canvas view report.
   */
  formatView(session: Session): string
  /**
   * Enforce the configured working-set token budget on `session`, demoting cold unpinned entries
   * by LRU recency, graph distance from focus, and active todo/goal relevance.
   * @param session - active Session whose working set is checked.
   * @param workspaceRoot - canonical workspace directory for graph distance queries.
   * @returns eviction report with updated state, demoted entries, and optional notice text.
   */
  enforceBudget(session: Session, workspaceRoot: string): Promise<CanvasEvictionResult>
  /**
   * Losslessly extract the chronological canvas navigation trajectory and edited-file context hit rate
   * from `session`'s committed `canvas/snapshot` and `canvas/note` events.
   * @param session - Session whose committed canvas log is inspected.
   * @param editedFiles - optional workspace-relative paths modified during the task.
   * @returns structured {@link CanvasTrajectory} report.
   */
  exportTrajectory(session: Session, editedFiles?: readonly string[]): CanvasTrajectory
}

/**
 * Abstract multi-resolution code canvas service (`ctx.canvas`).
 *
 * Implementations maintain per-workspace L0–L3 code graphs in persistent cache storage while reading
 * L4 source spans directly from the workspace filesystem on demand. Request parameters are normalized
 * through explicit `resolve*` methods before execution so provider-owned defaults and caps remain
 * inspectable and deterministic.
 */
export abstract class CanvasService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'canvas')
  }

  /**
   * Build or refresh the multi-resolution code index for `workspaceRoot`.
   * When `forceRebuild` is false and an index already exists, implementations perform an incremental
   * scan and re-parse only added, modified, or deleted files.
   * @param workspaceRoot - absolute path to the target workspace directory.
   * @param options - optional rebuild and repartition flags plus cooperative cancellation.
   * @returns summary metrics for the resulting workspace index version.
   * @throws {CanvasError} `CANVAS_WORKSPACE_NOT_FOUND` when `workspaceRoot` is not an existing directory,
   *   `CANVAS_STORAGE_CORRUPT` when the index database belongs to another application, or `CANVAS_UNAVAILABLE`
   *   after service disposal.
   */
  abstract ensureIndexed(
    workspaceRoot: string,
    options?: {
      readonly forceRebuild?: boolean
      readonly repartition?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<CanvasIndexReport>

  /**
   * Incrementally update an existing workspace index for a known list of changed relative or absolute file paths,
   * marking affected ancestor block summaries `~stale` when their `subtreeHash` changes.
   * @param workspaceRoot - absolute path to the indexed workspace directory.
   * @param changedPaths - workspace-relative or absolute paths that were added, modified, or deleted.
   * @param signal - optional cancellation signal.
   * @returns summary metrics for the updated workspace index version.
   * @throws {CanvasError} `CANVAS_WORKSPACE_NOT_FOUND` when `workspaceRoot` does not exist or `CANVAS_UNAVAILABLE`
   *   after service disposal.
   */
  abstract updatePaths(
    workspaceRoot: string,
    changedPaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<CanvasIndexReport>

  /**
   * Read the L0/L1 system map and staleness snapshot for `workspaceRoot`, indexing lazily on first access.
   * Identical index versions produce byte-identical `mapText` to preserve prompt prefix caching.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param signal - optional cancellation signal.
   * @returns current index version, deterministic L0/L1 map text, token estimate, and stale node list.
   */
  abstract getSnapshot(workspaceRoot: string, signal?: AbortSignal): Promise<CanvasWorkspaceSnapshot>

  /**
   * Look up a single graph node by its stable identifier in an indexed workspace.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param id - stable `CanvasNodeId` (`sys:`, `blk:*`, `mod:*`, `sym:*`, `seg:*`).
   * @param signal - optional cancellation signal.
   * @returns the stored node, or `undefined` when absent from the current index.
   */
  abstract getNode(
    workspaceRoot: string,
    id: CanvasNodeId,
    signal?: AbortSignal,
  ): Promise<CanvasNode | undefined>

  /**
   * Read incident directed edges for `id` in an indexed workspace.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param id - node identifier whose edges are queried.
   * @param options - optional edge-type and direction filter plus cancellation signal.
   * @returns matching edges ordered deterministically by `(from, to, type)`.
   */
  abstract getEdges(
    workspaceRoot: string,
    id: CanvasNodeId,
    options?: {
      readonly type?: CanvasEdgeType
      readonly dir?: CanvasEdgeDirection
      readonly signal?: AbortSignal
    },
  ): Promise<readonly CanvasEdge[]>

  /**
   * Compute shortest undirected hop distance between two nodes in the workspace graph, bounded by `maxHops`.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param a - first node identifier.
   * @param b - second node identifier.
   * @param maxHops - maximum BFS hops before returning `Infinity`; defaults to provider cap.
   * @param signal - optional cancellation signal.
   * @returns non-negative integer hop count, or `Infinity` when unreachable within `maxHops`.
   */
  abstract distance(
    workspaceRoot: string,
    a: CanvasNodeId,
    b: CanvasNodeId,
    maxHops?: number,
    signal?: AbortSignal,
  ): Promise<number>

  /**
   * Compute, for each target, the minimum undirected hop distance from any of `roots`, bounded by `maxHops`.
   * The default implementation calls {@link distance} once per root/target pair; providers backed by a
   * graph store should override it with one multi-source breadth-first search.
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
   * @throws {CanvasError} `CANVAS_INVALID_ARGUMENT` when `query` or `workspaceRoot` is blank.
   */
  abstract resolveSearch(request: CanvasSearchRequest): CanvasSearchSpec

  /**
   * Execute a hybrid symbol, path, and FTS5 lexical search against the workspace code graph.
   * Returns node identifiers and single-line previews without dumping raw file bodies.
   * @param spec - resolved search specification from {@link resolveSearch}.
   * @param signal - optional cancellation signal.
   * @returns ranked search hits and truncation metadata.
   */
  abstract search(spec: CanvasSearchSpec, signal?: AbortSignal): Promise<CanvasSearchResult>

  /**
   * Apply provider-owned defaults and single-unfold token caps to a raw unfold request.
   * @param request - caller-supplied unfold parameters.
   * @returns validated unfold specification for {@link unfold}.
   * @throws {CanvasError} `CANVAS_INVALID_ARGUMENT` for an empty node id, blank reason, or invalid line window.
   */
  abstract resolveUnfold(request: CanvasUnfoldRequest): CanvasUnfoldSpec

  /**
   * Render a canvas node at the requested LOD (`block`, `boundary`, `module`, `symbol`, or fresh disk `source`).
   * Oversized function `source` unfolds without an explicit `lines` window return `budgetExceeded: true`
   * with `suggestedSegments` rather than flooding model context.
   * @param spec - resolved unfold specification from {@link resolveUnfold}.
   * @param signal - optional cancellation signal.
   * @returns rendered representation, token estimate, span metadata, and segment guidance when budget-capped.
   * @throws {CanvasError} `CANVAS_NODE_NOT_FOUND` when `spec.node` does not exist, or `CANVAS_SOURCE_OUT_OF_WORKSPACE`
   *   when a source path escapes `workspaceRoot`.
   */
  abstract unfold(spec: CanvasUnfoldSpec, signal?: AbortSignal): Promise<CanvasUnfoldResult>

  /**
   * Apply provider-owned defaults, hop bounds, and neighbor caps to a raw trace request.
   * @param request - caller-supplied trace parameters.
   * @returns validated trace specification for {@link trace}.
   * @throws {CanvasError} `CANVAS_INVALID_ARGUMENT` for an empty node id or out-of-range hop count.
   */
  abstract resolveTrace(request: CanvasTraceRequest): CanvasTraceSpec

  /**
   * Traverse multi-hop call, import, inheritance, dataflow, or shared-resource hyperedges around `spec.node`
   * without mutating session view state.
   * @param spec - resolved trace specification from {@link resolveTrace}.
   * @param signal - optional cancellation signal.
   * @returns reached neighbors, traversed edges, incident hyperedges, and rendered summary text.
   * @throws {CanvasError} `CANVAS_NODE_NOT_FOUND` when `spec.node` does not exist in the workspace index.
   */
  abstract trace(spec: CanvasTraceSpec, signal?: AbortSignal): Promise<CanvasTraceResult>

  /**
   * Persist an LLM- or human-authored L1/L0 summary on `node`, recording the node's current `subtreeHash`
   * as `summaryBasis` so future descendant edits automatically mark the summary `~stale`.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param node - target `sys:` or `blk:*` node identifier.
   * @param summary - concise interface summary text.
   * @param signal - optional cancellation signal.
   * @returns updated node snapshot.
   * @throws {CanvasError} `CANVAS_NODE_NOT_FOUND` when `node` does not exist in the workspace index.
   */
  abstract setSummary(
    workspaceRoot: string,
    node: CanvasNodeId,
    summary: string,
    signal?: AbortSignal,
  ): Promise<CanvasNode>

  /**
   * Generate and persist bottom-up LLM summaries for stale or unsummarized `blk:*` and `sys:` nodes
   * when an LLM provider and summary route are configured. Returns `{ updated: 0, skipped }` when
   * no summary model route is available.
   * @param workspaceRoot - absolute path to the workspace directory.
   * @param options - optional node budget and cancellation signal.
   * @returns counts and identifiers of refreshed nodes.
   */
  abstract refreshSummaries(
    workspaceRoot: string,
    options?: {
      readonly nodeIds?: readonly CanvasNodeId[]
      readonly force?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<CanvasSummaryRefreshReport>
}

export default CanvasService
