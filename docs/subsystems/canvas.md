# Code Canvas

English | [中文](canvas.zh.md)

The experimental [`@deepseek-ai/dsh-canvas`](../../packages/experimental/canvas/README.md) package declares the `ctx.canvas` and `ctx.canvasContext` capability seams for hierarchical, multi-resolution code navigation. [`@deepseek-ai/dsh-canvas-indexer`](../../packages/experimental/canvas-indexer/README.md) implements `ctx.canvas` over `node:sqlite` FTS5, Personalized PageRank (`computeAttention` / `focus`), and static analyzers for TypeScript/JavaScript, Python, Go, Rust, C/C++, and CMake, [`@deepseek-ai/dsh-canvas-context`](../../packages/experimental/canvas-context/README.md) implements `ctx.canvasContext` with the `canvasView` session projection over `plugin:canvas/*` records, `'system-prompt/assemble'` `<canvas-map>` context injection, automatic PPR seed harvesting, real-time `pwsh`/disk sync, Epoch multi-resolution compaction, and `CanvasTrajectory` export, [`@deepseek-ai/dsh-tool-canvas`](../../packages/experimental/tool-canvas/README.md) exposes `canvas_focus` and `canvas_note` to the model, [`@deepseek-ai/dsh-client-ui-canvas`](../../packages/experimental/client-ui-canvas/README.md) adds the semantic-zoom Sugiyama DAG right-sidebar panel (`ctx.canvasPanel`), and [`@deepseek-ai/dsh-canvas-bundle`](../../packages/experimental/canvas-bundle/README.md) composes the stack into one opt-in bundle.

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

```ts cordis-catalog
/**
 * Build or incrementally refresh the multi-resolution code index for `workspaceRoot`.
 * @param workspaceRoot - absolute path to the target workspace directory.
 * @param options - optional rebuild and repartition flags plus cooperative cancellation.
 * @returns summary metrics for the resulting workspace index version.
 */
abstract ensureIndexed(workspaceRoot: string, options?: { readonly forceRebuild?: boolean readonly repartition?: boolean readonly signal?: AbortSignal }): Promise<CanvasIndexReport>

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
abstract getSnapshot(workspaceRoot: string, signal?: AbortSignal, options?: { readonly attention?: Readonly<Record<string, number>> }): Promise<CanvasWorkspaceSnapshot>

/**
 * Read a hierarchical compound subgraph (`sys:`, `blk:*`, `mod:*`, or `sym:*`) with ancestor
 * breadcrumbs, direct member nodes, and directed edges for semantic-zoom UI inspection.
 * @param workspaceRoot - absolute path to the workspace directory.
 * @param scope - container node identifier (defaults to `'sys:'`).
 * @param signal - optional cancellation signal.
 * @returns scoped subgraph nodes, edges, block links, and ancestor breadcrumbs.
 */
async getSubgraph( workspaceRoot: string, scope?: CanvasNodeId, signal?: AbortSignal, ): Promise<CanvasSubgraph>

/**
 * Compute Personalized PageRank (PPR) spreading-activation scores $a_t(v) \in [0, 1]$ across the
 * workspace graph from weighted node or lexical seeds.
 * @param workspaceRoot - absolute path to the workspace directory.
 * @param seeds - weighted node or query seeds.
 * @param options - optional damping factor, max output count, and cancellation signal.
 * @returns normalized attention score map (`nodeId -> [0, 1]`).
 */
async computeAttention( workspaceRoot: string, seeds: readonly CanvasFocusSeed[], options?: { readonly damping?: number readonly limit?: number readonly signal?: AbortSignal }, ): Promise<Readonly<Record<string, number>>>

/**
 * Apply provider-owned defaults and budgets to a raw multi-resolution focus request.
 * @param request - caller-supplied focus parameters.
 * @returns validated focus specification for {@link focus}.
 */
resolveFocus(request: CanvasFocusRequest): CanvasFocusSpec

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
retainConsumer(): () => void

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
abstract getEdges(workspaceRoot: string, id: CanvasNodeId, options?: { readonly type?: CanvasEdgeType readonly dir?: CanvasEdgeDirection readonly signal?: AbortSignal }): Promise<readonly CanvasEdge[]>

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
async distancesFrom( workspaceRoot: string, roots: readonly CanvasNodeId[], targets: readonly CanvasNodeId[], maxHops: number = 6, signal?: AbortSignal, ): Promise<ReadonlyMap<CanvasNodeId, number>>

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
abstract refreshSummaries(workspaceRoot: string, options?: { readonly nodeIds?: readonly CanvasNodeId[] readonly force?: boolean readonly fallbackRoute?: { readonly provider: string; readonly model: string } readonly signal?: AbortSignal }): Promise<CanvasSummaryRefreshReport>
```

Source: [`packages/experimental/canvas/src/index.ts`](../../packages/experimental/canvas/src/index.ts)

<a id="ctxcanvascontext--canvascontextservice"></a>

### `ctx.canvasContext` — `CanvasContextService`

Session-level multi-resolution canvas context controller (`ctx.canvasContext`).

```ts cordis-catalog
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
recordUnfold(session: Session, input: { readonly workspaceRoot: string readonly result: CanvasUnfoldResult readonly reason: string readonly surfaceSeq?: SessionSeq readonly callId?: string }): CanvasViewState

/**
 * Record a 1-step multi-resolution focus slice (`canvas_focus`) into `session`'s durable canvas log.
 * @param session - active Session receiving the focus slice.
 * @param input - workspace root, focus result, and optional `callId` carrying the rendered slice.
 * @returns updated whole-value canvas view state.
 */
recordFocus(session: Session, input: { readonly workspaceRoot: string readonly result: CanvasFocusResult readonly callId?: string }): CanvasViewState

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
fold(session: Session, input: { readonly workspaceRoot: string readonly node: CanvasNodeId readonly to?: CanvasUnfoldLevel readonly note?: string readonly author?: 'agent' | 'user' readonly logicalOnly?: boolean }, signal?: AbortSignal): Promise<CanvasFoldResult>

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
addNote(session: Session, input: { readonly node?: CanvasNodeId readonly text: string readonly author: 'agent' | 'user' readonly contentHash?: string }): CanvasViewState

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
```

Types: [Session](session.md) · [SessionSeq](session.md)

Source: [`packages/experimental/canvas/src/index.ts`](../../packages/experimental/canvas/src/index.ts)

<a id="ctxcanvaspanel--canvaspanelcontroller"></a>

### `ctx.canvasPanel` — `CanvasPanelController`

Host Typert Remote for the semantic-zoom multi-resolution code canvas panel. Exposes hierarchical subgraph snapshots, real-time PPR attention heatmaps, and race-free bidirectional human co-pilot steering (`agent.inject` + `agent.runMaintenance`).

```ts cordis-catalog
/**
 * Read the current multi-resolution canvas snapshot, scoped subgraph, attention, working set, and trajectory.
 * @param session - active Session.
 * @param scopeNodeId - optional container node ID.
 * @param signal - optional cancellation signal.
 * @returns complete panel snapshot.
 */
@Remote async getSnapshot(session: Session, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot>

/**
 * Preview one canvas node at the requested detail level without mutating the Session working set.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param level - optional detail level override.
 * @param signal - optional cancellation signal.
 * @returns rendered node representation and pin status.
 */
@Remote async inspectNode(session: Session, nodeId: string, level?: CanvasUnfoldLevel, signal?: AbortSignal): Promise<CanvasPanelNodeDetail>

/**
 * Shift query-conditioned PPR focus on behalf of the human co-pilot and notify any live Agent.
 * @param session - active Session.
 * @param query - non-empty symbol, path, node ID, or concept query.
 * @param scopeNodeId - optional active container scope to preserve.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot with refreshed PPR attention.
 */
@Remote async focusNode(session: Session, query: string, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot>

/**
 * Unfold a node into the Session's shared working set on behalf of the human user and notify any live Agent.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param level - optional detail level override.
 * @param reason - optional human rationale.
 * @param scopeNodeId - optional active container scope.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async unfoldNode( session: Session, nodeId: string, level?: CanvasUnfoldLevel, reason?: string, scopeNodeId?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Fold an opened node back to a coarser level or the system map safely.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param to - optional coarser detail level; omit to fold back to the system map.
 * @param note - optional human investigation note persisted alongside the fold.
 * @param scopeNodeId - optional active container scope.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async foldNode( session: Session, nodeId: string, to?: CanvasUnfoldLevel, note?: string, scopeNodeId?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Pin or unpin a node against Epoch coarsening and notify any live Agent.
 * @param session - active Session.
 * @param nodeId - target `CanvasNodeId` string.
 * @param pinned - desired pinned state.
 * @param scopeNodeId - optional active container scope.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async setPinned( session: Session, nodeId: string, pinned: boolean, scopeNodeId?: string, signal?: AbortSignal, ): Promise<CanvasPanelSnapshot>

/**
 * Record a durable hash-anchored human note into `session`'s canvas log and notify any live Agent.
 * @param session - active Session.
 * @param text - non-empty note text.
 * @param nodeId - optional anchor `CanvasNodeId` string.
 * @param scopeNodeId - optional active container scope.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async addNote(session: Session, text: string, nodeId?: string, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot>

/**
 * Re-index `session`'s active workspace and return the refreshed panel snapshot.
 * @param session - active Session.
 * @param forceRebuild - whether to discard cached per-file facts and rebuild from scratch.
 * @param scopeNodeId - optional active container scope.
 * @param signal - optional cancellation signal.
 * @returns updated panel snapshot.
 */
@Remote async refreshIndex(session: Session, forceRebuild?: boolean, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot>
```

Types: [Session](session.md)

Source: [`packages/experimental/client-ui-canvas/src/index.ts`](../../packages/experimental/client-ui-canvas/src/index.ts)
<!-- END GENERATED cordis-surface -->
