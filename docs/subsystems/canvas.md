# Code Canvas

English | [中文](canvas.zh.md)

The experimental [`@deepseek-ai/dsh-canvas`](../../packages/experimental/canvas/README.md) package declares the `ctx.canvas` and `ctx.canvasContext` capability seams for hierarchical, multi-resolution code navigation. [`@deepseek-ai/dsh-canvas-indexer`](../../packages/experimental/canvas-indexer/README.md) implements `ctx.canvas` over `node:sqlite` FTS5 and static analyzers for TypeScript/JavaScript, Python, Go, Rust, and C/C++, [`@deepseek-ai/dsh-canvas-context`](../../packages/experimental/canvas-context/README.md) implements `ctx.canvasContext` with the `canvasView` session projection, prefix-stable `canvas:map` injection, soft budget eviction, L4 edit guards, and `CanvasTrajectory` export, [`@deepseek-ai/dsh-tool-canvas`](../../packages/experimental/tool-canvas/README.md) exposes `canvas_search`, `canvas_unfold`, `canvas_trace`, `canvas_fold`, and `canvas_view` to the model, [`@deepseek-ai/dsh-client-ui-canvas`](../../packages/experimental/client-ui-canvas/README.md) adds the interactive right-sidebar panel (`ctx.canvasPanel`), and [`@deepseek-ai/dsh-canvas-bundle`](../../packages/experimental/canvas-bundle/README.md) composes the stack into one opt-in bundle.

## Resolution levels and graph identity

A workspace graph organizes source code across five levels of detail (`CanvasLod`):

- **`L0` (`sys:`)** — workspace-wide block inventory and shared-resource hyperedges.
- **`L1` (`blk:*`)** — deterministic package/directory blocks carrying `CanvasBlockContract` (`responsibility`, `publicApi`, `sideEffects`, `dependsOn`, `dependedBy`, `externalPackages`, `invariants`, and cross-block `boundarySymbols`).
- **`L2` (`mod:*`)** — per-file signature skeletons and imports.
- **`L3` (`sym:*` and `seg:*`)** — class member tables, function control-flow outlines, and ~80-line `seg:*@k` segments split from oversized functions.
- **`L4` (`source`)** — numbered UTF-8 lines read fresh from the workspace filesystem on demand, never stored inside SQLite.

Every node carries its own `contentHash` and bottom-up Merkle `subtreeHash`. When an authored or LLM-generated block summary records `summaryBasis`, any descendant change flips `stale: true` so stale summaries are explicitly flagged `~stale` rather than silently trusted.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxcanvas--canvasservice-abstract-seam"></a>

### `ctx.canvas` — `CanvasService` (abstract seam)

Abstract multi-resolution code canvas service (`ctx.canvas`).

Implementations maintain per-workspace L0–L3 code graphs in persistent cache storage while reading L4 source spans directly from the workspace filesystem on demand. Request parameters are normalized through explicit `resolve*` methods before execution so provider-owned defaults and caps remain inspectable and deterministic.

```ts cordis-catalog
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
abstract ensureIndexed( workspaceRoot: string, options?: { readonly forceRebuild?: boolean readonly repartition?: boolean readonly signal?: AbortSignal }, ): Promise<CanvasIndexReport>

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
abstract updatePaths( workspaceRoot: string, changedPaths: readonly string[], signal?: AbortSignal, ): Promise<CanvasIndexReport>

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
abstract getNode( workspaceRoot: string, id: CanvasNodeId, signal?: AbortSignal, ): Promise<CanvasNode | undefined>

/**
 * Read incident directed edges for `id` in an indexed workspace.
 * @param workspaceRoot - absolute path to the workspace directory.
 * @param id - node identifier whose edges are queried.
 * @param options - optional edge-type and direction filter plus cancellation signal.
 * @returns matching edges ordered deterministically by `(from, to, type)`.
 */
abstract getEdges( workspaceRoot: string, id: CanvasNodeId, options?: { readonly type?: CanvasEdgeType readonly dir?: CanvasEdgeDirection readonly signal?: AbortSignal }, ): Promise<readonly CanvasEdge[]>

/**
 * Compute shortest undirected hop distance between two nodes in the workspace graph, bounded by `maxHops`.
 * @param workspaceRoot - absolute path to the workspace directory.
 * @param a - first node identifier.
 * @param b - second node identifier.
 * @param maxHops - maximum BFS hops before returning `Infinity`; defaults to provider cap.
 * @param signal - optional cancellation signal.
 * @returns non-negative integer hop count, or `Infinity` when unreachable within `maxHops`.
 */
abstract distance( workspaceRoot: string, a: CanvasNodeId, b: CanvasNodeId, maxHops?: number, signal?: AbortSignal, ): Promise<number>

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
abstract setSummary( workspaceRoot: string, node: CanvasNodeId, summary: string, signal?: AbortSignal, ): Promise<CanvasNode>

/**
 * Generate and persist bottom-up LLM summaries for stale or unsummarized `blk:*` and `sys:` nodes
 * when an LLM provider and summary route are configured. Returns `{ updated: 0, skipped }` when
 * no summary model route is available.
 * @param workspaceRoot - absolute path to the workspace directory.
 * @param options - optional node budget and cancellation signal.
 * @returns counts and identifiers of refreshed nodes.
 */
abstract refreshSummaries( workspaceRoot: string, options?: { readonly nodeIds?: readonly CanvasNodeId[] readonly force?: boolean readonly signal?: AbortSignal }, ): Promise<CanvasSummaryRefreshReport>
```

Source: [`packages/experimental/canvas/src/index.ts`](../../packages/experimental/canvas/src/index.ts)

<a id="ctxcanvascontext--canvascontextservice"></a>

### `ctx.canvasContext` — `CanvasContextService`

Session-level multi-resolution canvas context controller (`ctx.canvasContext`), implemented by `@deepseek-ai/dsh-canvas-context` and consumed by `@deepseek-ai/dsh-tool-canvas` and M3 UI remotes.

```ts cordis-catalog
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
 * @param input - workspace root, unfold result, reason, and optional `tool/result` surface seq.
 * @returns updated whole-value canvas view state.
 */
recordUnfold( session: Session, input: { readonly workspaceRoot: string readonly result: CanvasUnfoldResult readonly reason: string readonly surfaceSeq?: SessionSeq }, ): CanvasViewState

/**
 * Fold `node` back to a coarser level or the system map, replacing shadowed `tool/result` surface
 * nodes with compact placeholders and optionally persisting a durable investigation note.
 * @param session - active Session whose canvas view is mutated.
 * @param input - workspace root, target node, optional target level, and optional note.
 * @returns fold outcome including updated state, replaced surface seqs, and reclaimed tokens.
 */
fold( session: Session, input: { readonly workspaceRoot: string readonly node: CanvasNodeId readonly to?: CanvasUnfoldLevel readonly note?: string readonly author?: 'agent' | 'user' }, ): Promise<CanvasFoldResult>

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
addNote( session: Session, input: { readonly node?: CanvasNodeId readonly text: string readonly author: 'agent' | 'user' }, ): CanvasViewState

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
```

Types: [Session](session.md) · [SessionSeq](session.md)

Source: [`packages/experimental/canvas/src/index.ts`](../../packages/experimental/canvas/src/index.ts)

<a id="ctxcanvaspanel--canvaspanelcontroller"></a>

### `ctx.canvasPanel` — `CanvasPanelController`

Host Typert Remote for the multi-resolution code canvas panel. Exposes read-only graph snapshots and human interactive unfold/fold/pin/note operations scoped to each Session's active working directory.

```ts cordis-catalog
/**
 * Read the current multi-resolution canvas snapshot, block graph, working set, and trajectory for `session`.
 * @param session - active Session.
 * @param signal - optional cancellation signal.
 * @returns complete panel snapshot.
 */
@Remote async getSnapshot(session: Session, signal?: AbortSignal): Promise<CanvasPanelSnapshot>

/**
 * Preview one canvas node at the requested detail level without mutating the Session working set.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param level - optional detail level override.
 * @param signal - optional cancellation signal.
 * @returns rendered node representation and pin status.
 */
@Remote async inspectNode( session: Session, nodeId: string, level?: CanvasUnfoldLevel, signal?: AbortSignal, ): Promise<CanvasPanelNodeDetail>

/**
 * Unfold a node into the Session's shared working set on behalf of the human user.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param level - optional detail level override.
 * @param reason - optional human rationale.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async unfoldNode( session: Session, nodeId: string, level?: CanvasUnfoldLevel, reason?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Fold an opened node back to a coarser level or the system map on behalf of the human user.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param to - optional coarser detail level; omit to fold back to the system map.
 * @param note - optional human investigation note persisted alongside the fold.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async foldNode( session: Session, nodeId: string, to?: CanvasUnfoldLevel, note?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Pin or unpin an opened node to protect it from soft budget eviction.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param pinned - desired pinned state.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async setPinned( session: Session, nodeId: string, pinned: boolean, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Record a durable human-authored note into `session`'s canvas log.
 * @param session - active Session.
 * @param text - non-empty note text.
 * @param nodeId - optional anchor `CanvasNodeId` string.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async addNote( session: Session, text: string, nodeId?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Re-index `session`'s active workspace and return the refreshed panel snapshot.
 * @param session - active Session.
 * @param forceRebuild - whether to discard cached per-file facts and rebuild from scratch.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async refreshIndex( session: Session, forceRebuild?: boolean, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>
```

Types: [Session](session.md)

Source: [`packages/experimental/client-ui-canvas/src/index.ts`](../../packages/experimental/client-ui-canvas/src/index.ts)
<!-- END GENERATED cordis-surface -->
