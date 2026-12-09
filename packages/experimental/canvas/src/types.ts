/**
 * Multi-resolution code canvas data structures, branded identifiers, plugin record declarations,
 * and request/spec contracts.
 *
 * All types in this module are pure JSON-serializable data structures with no Host runtime dependencies,
 * allowing both Host providers/consumers and Client UI panels to import `@deepseek-ai/dsh-canvas/types`.
 *
 * @module @deepseek-ai/dsh-canvas/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-projection/types'

/** Plugin record name carrying a complete post-change {@link CanvasViewState}. */
export const CANVAS_SNAPSHOT_RECORD = 'plugin:canvas/snapshot' as const

/** Plugin record name carrying a durable investigation note. */
export const CANVAS_NOTE_RECORD = 'plugin:canvas/note' as const

/**
 * Stable SCIP-inspired node identifier (`sys:`, `blk:<name>`, `mod:<path>`, `sym:<path>#<qualname>`,
 * or `seg:<path>#<qualname>@<index>`).
 */
export type CanvasNodeId = Branded<'CanvasNodeId'>

/** Stable identifier for a shared-resource hyperedge (`he:<resource>:<name>`). */
export type CanvasHyperedgeId = Branded<'CanvasHyperedgeId'>

/**
 * Numeric level of detail on the five-level multi-resolution code canvas:
 * `0` (System), `1` (Block), `2` (Module), `3` (Symbol/Segment), `4` (Source).
 */
export type CanvasLod = 0 | 1 | 2 | 3 | 4

/** Structural kind of a node in the multi-resolution code graph. */
export type CanvasNodeKind = 'system' | 'block' | 'module' | 'class' | 'function' | 'segment'

/** Named resolution target accepted by model-facing unfold, focus, and trace operations. */
export type CanvasUnfoldLevel = 'block' | 'boundary' | 'module' | 'symbol' | 'source'

/** Resolution level accepted by read-only multi-hop neighbor traces. */
export type CanvasTraceLevel = 'block' | 'module' | 'symbol'

/** Directed relationship kind between two canvas nodes. */
export type CanvasEdgeType = 'calls' | 'imports' | 'inherits' | 'dataflow' | 'tests' | 'contains'

/** Edge traversal direction for graph queries and multi-hop traces. */
export type CanvasEdgeDirection = 'in' | 'out' | 'both'

/** Shared resource category represented by a hyperedge. */
export type CanvasHyperedgeResource = 'type' | 'config' | 'event' | 'table' | 'env' | 'global' | 'other'

/** Access role of one node participating in a shared-resource hyperedge. */
export type CanvasHyperedgeRole = 'read' | 'write' | 'define' | 'emit' | 'listen'

/** Search mode accepted by canvas retrieval queries. */
export type CanvasSearchMode = 'symbol' | 'lexical' | 'hybrid'

/** Inclusive 1-based source line span within a workspace-relative POSIX file path. */
export interface CanvasSourceSpan {
  /** Workspace-relative POSIX file path (`src/foo/bar.ts`). */
  readonly path: string
  /** 1-based inclusive start line. */
  readonly startLine: number
  /** 1-based inclusive end line (`>= startLine`). */
  readonly endLine: number
}

/** Static build, lint, typecheck, or test entry point discovered from workspace manifests without spawning subprocesses. */
export interface CanvasProjectCheck {
  /** Command argument vector (for example `['pnpm', 'run', 'test']` or `['cargo', 'test']`). */
  readonly argv: readonly string[]
  /** Workspace-relative POSIX working directory (`'.'` for workspace root, or `'packages/foo'`). */
  readonly cwd: string
  /** Workspace-relative POSIX path to the manifest declaring this check (`'package.json'`, `'Cargo.toml'`). */
  readonly source: string
  /** Optional workspace-relative POSIX path to the manifest or lockfile that determined the package manager. */
  readonly managerSource?: string
}

/**
 * Extracted interface contract for an L1 block (ETM analogue): describes external responsibilities,
 * public entry points, side effects, cross-block dependencies, invariants, boundary symbols,
 * and statically discovered verification commands.
 */
export interface CanvasBlockContract {
  /** Concise statement of what the block owns. */
  readonly responsibility: string
  /** Public symbols referenced across block boundaries or exported at the block root. */
  readonly publicApi: readonly CanvasNodeId[]
  /** Detected side-effect categories (`fs`, `network`, `process`, `db`, `env`, `random`, `logging`). */
  readonly sideEffects: readonly string[]
  /** Target `blk:*` identifiers that this block calls, imports, or inherits from. */
  readonly dependsOn: readonly CanvasNodeId[]
  /** Source `blk:*` identifiers that depend on this block. */
  readonly dependedBy: readonly CanvasNodeId[]
  /** External package or module specifiers imported by modules in this block. */
  readonly externalPackages: readonly string[]
  /** Documented invariants or preconditions attached to the block. */
  readonly invariants: readonly string[]
  /** Symbols inside this block with incoming or outgoing cross-block edges (used for ILM `boundary` unfold). */
  readonly boundarySymbols: readonly CanvasNodeId[]
  /** Static verification commands (test, check, build, lint, typecheck) discovered for this block's manifest hierarchy. */
  readonly checks?: readonly CanvasProjectCheck[]
  /** Static manifest or lockfile diagnostics preventing unambiguous check discovery. */
  readonly checkIssues?: readonly string[]
}

/** Durable working note attached to a canvas node by an agent or human operator. */
export interface CanvasNote {
  /** ISO-8601 timestamp when the note was recorded. */
  readonly at: string
  /** Origin of the note. */
  readonly author: 'agent' | 'human'
  /** Concise factual finding preserved across folds and context compaction. */
  readonly text: string
  /** Optional turn identifier associated with the note. */
  readonly turnId?: string
}

/** Multi-resolution text and contract representations precomputed for levels L0–L3. */
export interface CanvasNodeRepr {
  /** Structured L1 block interface contract, present on `block` nodes. */
  readonly contract?: CanvasBlockContract
  /** Optional natural-language L0/L1 summary; when generated by an LLM, paired with `summaryBasis`. */
  readonly summary?: string
  /** L2 module signature skeleton or one-line symbol signature. */
  readonly skeleton?: string
  /** L3 signature plus control-flow outline or segment summary with 1-based line numbers. */
  readonly outline?: string
}

/** Estimated token counts per discrete LOD (`0` through `4`), keyed by LOD index. */
export interface CanvasTokenEstimates {
  /** L0 system entry token estimate. */
  readonly l0?: number
  /** L1 block contract token estimate. */
  readonly l1?: number
  /** L2 module skeleton token estimate. */
  readonly l2?: number
  /** L3 symbol/segment outline token estimate. */
  readonly l3?: number
  /** L4 full source span token estimate. */
  readonly l4?: number
}

/** One node in the multi-resolution code graph. */
export interface CanvasNode {
  /** Stable node identifier. */
  readonly id: CanvasNodeId
  /** Structural node kind. */
  readonly kind: CanvasNodeKind
  /** Native LOD where this node is defined (`0` system, `1` block, `2` module, `3` class/function/segment). */
  readonly level: CanvasLod
  /** Qualified human-readable display name. */
  readonly name: string
  /** Immediate enclosing node identifier, or `null` for `sys:`. */
  readonly parent: CanvasNodeId | null
  /** Ordered direct child node identifiers (reversible assignment mapping `S`). */
  readonly members: readonly CanvasNodeId[]
  /** Source location for `module`, `class`, `function`, and `segment` nodes. */
  readonly span?: CanvasSourceSpan
  /** Precomputed representations for L0–L3; L4 source is read fresh from disk on unfold. */
  readonly repr: CanvasNodeRepr
  /** Estimated token cost at each resolution level. */
  readonly tokens: CanvasTokenEstimates
  /** Content digest of this node's own source or static structure. */
  readonly contentHash: string
  /** Merkle digest combining `contentHash` and sorted `members` subtree digests. */
  readonly subtreeHash: string
  /** Subtree digest when `repr.summary` was last generated; mismatch marks the summary `~stale`. */
  readonly summaryBasis?: string
  /** Whether an existing summary is stale relative to `subtreeHash`. */
  readonly stale: boolean
  /** Canonical programming language identifier (`typescript`, `javascript`, `python`, `go`, `rust`, `c`, `cpp`, `cmake`). */
  readonly language?: string
  /** Working notes attached to this node. */
  readonly notes: readonly CanvasNote[]
}

/** Directed weighted edge between two canvas nodes. */
export interface CanvasEdge {
  /** Source node identifier. */
  readonly from: CanvasNodeId
  /** Target node identifier. */
  readonly to: CanvasNodeId
  /** Relationship kind. */
  readonly type: CanvasEdgeType
  /** Occurrence count of this edge between `from` and `to`. */
  readonly weight: number
}

/** Member participation entry inside a {@link CanvasHyperedge}. */
export interface CanvasHyperedgeMember {
  /** Participating symbol or module node identifier. */
  readonly node: CanvasNodeId
  /** Access role on the shared resource. */
  readonly role: CanvasHyperedgeRole
}

/** Hyperedge connecting multiple symbols/modules that read, write, or define a shared resource. */
export interface CanvasHyperedge {
  /** Stable hyperedge identifier. */
  readonly id: CanvasHyperedgeId
  /** Human-readable shared resource name. */
  readonly label: string
  /** Shared resource category. */
  readonly resource: CanvasHyperedgeResource
  /** Participating nodes and their access roles. */
  readonly members: readonly CanvasHyperedgeMember[]
}

/** Aggregated cross-block net summarizing all symbol/module edges from one `blk:*` to another. */
export interface CanvasBlockLink {
  /** Source block identifier (`blk:*`). */
  readonly from: CanvasNodeId
  /** Target block identifier (`blk:*`). */
  readonly to: CanvasNodeId
  /** Aggregated edge weights keyed by {@link CanvasEdgeType}. */
  readonly byType: Readonly<Partial<Record<CanvasEdgeType, number>>>
  /** Representative `[fromSymbolOrMod, toSymbolOrMod]` witness pairs across the two blocks. */
  readonly witnesses: readonly (readonly [CanvasNodeId, CanvasNodeId])[]
}

/** Summary statistics returned after a full build or incremental workspace index update. */
export interface CanvasIndexReport {
  /** Canonical workspace root path that was indexed. */
  readonly workspaceRoot: string
  /** Monotonically increasing workspace index version (`>= 1`). */
  readonly version: number
  /** Total nodes stored in the graph. */
  readonly nodes: number
  /** Total directed edges stored in the graph. */
  readonly edges: number
  /** Total L1 `block` nodes. */
  readonly blocks: number
  /** Total L2 `module` nodes. */
  readonly modules: number
  /** Total L3 `class` and `function` symbol nodes. */
  readonly symbols: number
  /** Total L3 `segment` nodes split from oversized functions. */
  readonly segments: number
  /** Total shared-resource hyperedges. */
  readonly hyperedges: number
  /** Number of files parsed or re-parsed during this operation. */
  readonly parsedFiles: number
  /** Number of removed or modified files whose prior facts were invalidated. */
  readonly invalidatedFiles: number
  /** Number of block nodes whose `summaryBasis` differs from `subtreeHash`. */
  readonly staleSummaries: number
  /** Wall-clock indexing duration in milliseconds. */
  readonly durationMs: number
}

/** Read-only graph summary for a workspace's current index version. */
export interface CanvasWorkspaceSnapshot {
  /** Canonical workspace root path. */
  readonly workspaceRoot: string
  /** Current monotonic index version. */
  readonly version: number
  /** Rendered L0/L1 system map text, ranked by attention and topological centrality. */
  readonly mapText: string
  /** Estimated token count of `mapText`. */
  readonly mapTokens: number
  /** Node identifiers whose summaries are currently marked `~stale`. */
  readonly staleNodes: readonly CanvasNodeId[]
}

/** Ancestor breadcrumb step inside a {@link CanvasSubgraph}. */
export interface CanvasSubgraphCrumb {
  /** Ancestor or active scope node identifier. */
  readonly id: CanvasNodeId
  /** Short human-readable label. */
  readonly name: string
  /** Structural kind of the ancestor node. */
  readonly kind: CanvasNodeKind
  /** Numeric LOD level of the ancestor node. */
  readonly level: CanvasLod
}

/** Hierarchical compound subgraph for semantic zoom drill-down (`sys:` -> `blk:*` -> `mod:*` -> `sym:*`). */
export interface CanvasSubgraph {
  /** Workspace index version observed by the query. */
  readonly indexVersion: number
  /** Active container node identifier (`sys:`, `blk:*`, `mod:*`, or `sym:*`). */
  readonly scope: CanvasNodeId
  /** Ordered ancestor chain from `sys:` down to `scope`. */
  readonly breadcrumbs: readonly CanvasSubgraphCrumb[]
  /** Direct child nodes inside `scope` (plus any external boundary peers when applicable). */
  readonly nodes: readonly CanvasNode[]
  /** Directed edges connecting `nodes`. */
  readonly edges: readonly CanvasEdge[]
  /** Aggregated cross-block links when `scope === 'sys:'` or `scope` is a `blk:*`. */
  readonly blockLinks: readonly CanvasBlockLink[]
}

/** Weighted query seed fed into Personalized PageRank (PPR) spreading activation. */
export interface CanvasFocusSeed {
  /** Explicit canvas node identifier when known (`sym:*`, `mod:*`, `blk:*`). */
  readonly node?: CanvasNodeId
  /** Free-text symbol, file path, or error query matched into graph nodes when `node` is omitted. */
  readonly query?: string
  /** Positive relative seed weight (`> 0`, defaults to `1`). */
  readonly weight?: number
}

/** Caller-supplied multi-resolution focus slice request before provider defaults and caps are applied. */
export interface CanvasFocusRequest {
  /** Workspace directory whose index is queried. */
  readonly workspaceRoot: string
  /** Primary task, symbol, path, or diagnostic query driving spreading activation. */
  readonly query: string
  /** Optional additional explicit node or lexical seeds. */
  readonly seeds?: readonly CanvasFocusSeed[]
  /** Optional token budget for the assembled multi-resolution slice. */
  readonly budgetTokens?: number
  /** Optional neighborhood expansion radius (`1` to `3`, defaults to `2`). */
  readonly hops?: number
  /** Optional finest detail ceiling (defaults to `'source'`; set `'symbol'` to forbid L4 source expansion). */
  readonly maxLevel?: CanvasUnfoldLevel
  /** Optional explicit 1-based `[startLine, endLine]` window when `query` names a single module/symbol. */
  readonly lines?: readonly [number, number]
}

/** Validated multi-resolution focus slice specification with provider defaults and caps applied. */
export interface CanvasFocusSpec {
  /** Canonical or trimmed workspace root path. */
  readonly workspaceRoot: string
  /** Trimmed non-empty query string. */
  readonly query: string
  /** Normalized focus seeds. */
  readonly seeds: readonly CanvasFocusSeed[]
  /** Clamped positive token budget for the rendered slice. */
  readonly budgetTokens: number
  /** Clamped hop count (`1 <= hops <= maxHops`). */
  readonly hops: number
  /** Maximum permitted detail level for focal nodes. */
  readonly maxLevel: CanvasUnfoldLevel
  /** Single-node L4 source token cap inherited from the provider. */
  readonly maxSourceTokens: number
  /** Validated inclusive `[startLine, endLine]` window when supplied. */
  readonly lines?: readonly [number, number]
}

/** One node entry rendered inside a {@link CanvasFocusResult} multi-resolution frustum slice. */
export interface CanvasFocusSliceItem {
  /** Node identifier included in the slice. */
  readonly node: CanvasNodeId
  /** Structural kind of the node. */
  readonly kind: CanvasNodeKind
  /** Resolution level rendered for this node (`source`, `symbol`, `boundary`, `module`, or `block`). */
  readonly level: CanvasUnfoldLevel
  /** Hop distance from the primary seed set (`0` for focal seeds). */
  readonly hop: number
  /** Normalized Personalized PageRank attention score in `[0, 1]`. */
  readonly attention: number
  /** Estimated token footprint of `text`. */
  readonly estimatedTokens: number
  /** Rendered representation text at `level`. */
  readonly text: string
  /** Backing file span when applicable. */
  readonly span?: CanvasSourceSpan
}

/** Canonical output of a 1-step query-conditioned multi-resolution focus operation (`canvas_focus`). */
export interface CanvasFocusResult {
  /** Workspace index version observed by the focus query. */
  readonly indexVersion: number
  /** Normalized query string. */
  readonly query: string
  /** Top focal node identifiers ordered by descending attention score. */
  readonly focusNodes: readonly CanvasNodeId[]
  /** Normalized Personalized PageRank attention distribution (`nodeId -> score in [0, 1]`). */
  readonly attention: Readonly<Record<string, number>>
  /** Multi-resolution slice items ordered from focal L4/L3 nodes outward to L2/L1 context. */
  readonly items: readonly CanvasFocusSliceItem[]
  /** Formatted multi-resolution frustum text ready for model consumption. */
  readonly text: string
  /** Total estimated token count of `text`. */
  readonly estimatedTokens: number
  /** Whether additional candidate neighborhood nodes were omitted to stay within `budgetTokens`. */
  readonly truncated: boolean
}

/** Caller-supplied search request before provider defaults and caps are applied. */
export interface CanvasSearchRequest {
  /** Workspace directory whose index is queried. */
  readonly workspaceRoot: string
  /** Non-empty search query text (symbol name, file path fragment, or lexical terms). */
  readonly query: string
  /** Optional structural node-kind filter. */
  readonly kinds?: readonly CanvasNodeKind[]
  /** Optional ancestor `CanvasNodeId` restricting hits to its subtree. */
  readonly within?: CanvasNodeId
  /** Requested maximum hit count before provider clamping. */
  readonly limit?: number
  /** Retrieval strategy; defaults to `'hybrid'`. */
  readonly mode?: CanvasSearchMode
}

/** Fully-resolved search specification with provider defaults and caps applied. */
export interface CanvasSearchSpec {
  /** Canonical workspace root path. */
  readonly workspaceRoot: string
  /** Trimmed non-empty query string. */
  readonly query: string
  /** Deduplicated node-kind filter, or empty for all kinds. */
  readonly kinds: readonly CanvasNodeKind[]
  /** Optional subtree root filter. */
  readonly within?: CanvasNodeId
  /** Clamped positive integer hit limit. */
  readonly limit: number
  /** Effective search mode. */
  readonly mode: CanvasSearchMode
}

/** One ranked node hit returned by {@link CanvasSearchResult}. */
export interface CanvasSearchHit {
  /** Matched node identifier. */
  readonly id: CanvasNodeId
  /** Matched node structural kind. */
  readonly kind: CanvasNodeKind
  /** Relevance score (`> 0`, sorted descending). */
  readonly score: number
  /** Concise explanation of why the node matched (`symbol match`, `path match`, `fts match`). */
  readonly why: string
  /** One-line signature or contract summary for navigation without dumping full source. */
  readonly preview: string
  /** Workspace-relative file path when the node has a source span. */
  readonly path?: string
  /** 1-based line numbers matched inside the node, when applicable. */
  readonly lines?: readonly number[]
}

/** Canonical output of a canvas search operation. */
export interface CanvasSearchResult {
  /** Workspace index version observed by the search. */
  readonly indexVersion: number
  /** Ranked hits up to `spec.limit`. */
  readonly hits: readonly CanvasSearchHit[]
  /** Whether additional matches existed beyond `hits.length`. */
  readonly truncated: boolean
  /** Total matching nodes before applying `spec.limit`. */
  readonly total: number
}

/** Caller-supplied unfold request before provider defaults and caps are applied. */
export interface CanvasUnfoldRequest {
  /** Workspace directory whose index owns `node`. */
  readonly workspaceRoot: string
  /** Target node identifier to unfold. */
  readonly node: CanvasNodeId
  /**
   * Target detail level; omitted defaults to the node's natural detail level (`boundary` for blocks,
   * `module` for modules, `symbol` for symbols, `source` when `lines` is given or for segments).
   */
  readonly to?: CanvasUnfoldLevel
  /** Optional inclusive 1-based `[startLine, endLine]` window when unfolding to `'source'`. */
  readonly lines?: readonly [number, number]
  /** Concise reason for unfolding this node, recorded for trajectory analysis. */
  readonly reason: string
}

/** Fully-resolved unfold specification with defaults and single-unfold token budget applied. */
export interface CanvasUnfoldSpec {
  /** Canonical workspace root path. */
  readonly workspaceRoot: string
  /** Target node identifier. */
  readonly node: CanvasNodeId
  /** Effective unfold target level (`undefined` resolves against the stored node kind during execution). */
  readonly to?: CanvasUnfoldLevel
  /** Validated inclusive 1-based `[startLine, endLine]` window, when supplied. */
  readonly lines?: readonly [number, number]
  /** Trimmed non-empty unfold reason. */
  readonly reason: string
  /** Maximum estimated tokens permitted for one `source` unfold before requiring segment/line narrowing. */
  readonly maxSourceTokens: number
}

/** Canonical output of unfolding a canvas node at a requested resolution. */
export interface CanvasUnfoldResult {
  /** Workspace index version observed by the unfold. */
  readonly indexVersion: number
  /** Unfolded node identifier. */
  readonly node: CanvasNodeId
  /** Structural kind of the unfolded node. */
  readonly kind: CanvasNodeKind
  /** Effective resolution rendered in `text`. */
  readonly resolvedLevel: CanvasUnfoldLevel
  /** Rendered multi-resolution view or numbered L4 source lines. */
  readonly text: string
  /** Estimated token cost of `text`. */
  readonly estimatedTokens: number
  /** Whether the node's summary is marked `~stale`. */
  readonly stale: boolean
  /** Source span covered when unfolding a file-backed node or line window. */
  readonly span?: CanvasSourceSpan
  /** Total line count of the backing file when `resolvedLevel === 'source'`. */
  readonly totalFileLines?: number
  /** Child segment identifiers suggested when a large function exceeds `maxSourceTokens`. */
  readonly suggestedSegments?: readonly CanvasNodeId[]
  /** Whether the request was refused softly because `source` exceeded `maxSourceTokens` and segments exist. */
  readonly budgetExceeded: boolean
}

/** Caller-supplied multi-hop graph trace request before defaults and hop caps are applied. */
export interface CanvasTraceRequest {
  /** Workspace directory whose index owns `node`. */
  readonly workspaceRoot: string
  /** Starting node identifier. */
  readonly node: CanvasNodeId
  /** Edge type filter, `'hyper'` for shared-resource hyperedges, or omitted for all call/import/inherit/dataflow edges. */
  readonly edge?: CanvasEdgeType | 'hyper'
  /** Traversal direction; defaults to `'both'`. */
  readonly dir?: CanvasEdgeDirection
  /** Maximum hop distance (`1` to `3`, defaults to `1`). */
  readonly hops?: number
  /** Resolution at which reached neighbor nodes are summarized; defaults to `'symbol'`. */
  readonly at?: CanvasTraceLevel
}

/** Fully-resolved multi-hop trace specification. */
export interface CanvasTraceSpec {
  /** Canonical workspace root path. */
  readonly workspaceRoot: string
  /** Starting node identifier. */
  readonly node: CanvasNodeId
  /** Edge filter or `'hyper'`, when supplied. */
  readonly edge?: CanvasEdgeType | 'hyper'
  /** Effective traversal direction. */
  readonly dir: CanvasEdgeDirection
  /** Clamped hop count (`1 <= hops <= maxHops`). */
  readonly hops: number
  /** Effective neighbor summary resolution. */
  readonly at: CanvasTraceLevel
  /** Maximum neighbor nodes rendered in one trace response. */
  readonly maxNeighbors: number
}

/** Neighbor summary entry returned by {@link CanvasTraceResult}. */
export interface CanvasTraceNeighbor {
  /** Reached neighbor node identifier. */
  readonly id: CanvasNodeId
  /** Structural kind of the neighbor node. */
  readonly kind: CanvasNodeKind
  /** Shortest hop distance from the trace origin (`>= 1`). */
  readonly hop: number
  /** Compact representation of the neighbor at `spec.at`. */
  readonly summary: string
  /** Workspace-relative file path when available. */
  readonly path?: string
  /** 1-based start line when available. */
  readonly startLine?: number
}

/** Canonical output of a read-only multi-hop graph trace. */
export interface CanvasTraceResult {
  /** Workspace index version observed by the trace. */
  readonly indexVersion: number
  /** Origin node identifier. */
  readonly root: CanvasNodeId
  /** Reached neighbors ordered by hop distance then identifier. */
  readonly neighbors: readonly CanvasTraceNeighbor[]
  /** Traversed directed edges connecting the origin and reached neighbors. */
  readonly edges: readonly CanvasEdge[]
  /** Incident shared-resource hyperedges when tracing hyperedges or `'both'`. */
  readonly hyperedges: readonly CanvasHyperedge[]
  /** Formatted multi-hop trace text for model consumption. */
  readonly text: string
  /** Whether neighbor count was capped by `spec.maxNeighbors`. */
  readonly truncated: boolean
}

/** Summary refresh report returned by {@link CanvasService.refreshSummaries}. */
export interface CanvasSummaryRefreshReport {
  /** Canonical workspace root refreshed. */
  readonly workspaceRoot: string
  /** Workspace index version after refresh. */
  readonly version: number
  /** Number of `blk:*` and `sys:` nodes whose LLM summary was updated. */
  readonly updated: number
  /** Number of stale/unsummarized nodes skipped (route unavailable, budget cap, or empty model response). */
  readonly skipped: number
  /** Identifiers of nodes updated in this pass. */
  readonly updatedNodes: readonly CanvasNodeId[]
}

/** One expanded node tracked in a Session's multi-resolution canvas working view. */
export interface CanvasViewEntry {
  /** Expanded node identifier (`blk:*`, `mod:*`, `sym:*`, or `seg:*`). */
  readonly node: CanvasNodeId
  /** Active detail level in model context (`block`, `boundary`, `module`, `symbol`, or `source`). */
  readonly level: CanvasUnfoldLevel
  /** Estimated token footprint currently occupied by this entry in model context. */
  readonly tokens: number
  /** Whether this node is pinned (exempt from automatic Epoch coarsening). */
  readonly pinned: boolean
  /** Monotonic logical step counter when this node was most recently touched or focused. */
  readonly lastAccessStep: number
  /** Concise reason recorded when unfolding, focusing, or demoting this node. */
  readonly reason: string
  /** Optional source span covering this entry when backed by a workspace file. */
  readonly span?: CanvasSourceSpan | undefined
  /** Surface `tool/result` sequence number holding this entry's rendered payload for later replacement. */
  readonly surfaceSeq?: SessionSeq | undefined
  /**
   * Model tool-call identifier whose `tool/result` carries this entry's rendered payload.
   * Recorded while the tool is executing, then resolved against the live surface by `toolCallId`
   * whenever an Epoch compaction sweep coarsens cold payloads.
   */
  readonly callId?: string | undefined
}

/** Durable investigation note persisted as a `plugin:canvas/note` record and projected into {@link CanvasViewState}. */
export interface CanvasNoteEntry {
  /** Session sequence number of the `plugin:canvas/note` record. */
  readonly seq: SessionSeq
  /** Target node identifier, or omitted for a session-wide architectural note. */
  readonly node?: CanvasNodeId | undefined
  /** Concise note text retained across folds and context compaction. */
  readonly text: string
  /** Whether the note was authored by the agent or a human collaborator. */
  readonly author: 'agent' | 'user'
  /** Optional `subtreeHash` of `node` captured when the note was anchored, enabling drift detection. */
  readonly contentHash?: string | undefined
}

/** Causal action label attached to each `plugin:canvas/snapshot` record. */
export type CanvasViewAction =
  | 'init'
  | 'focus'
  | 'unfold'
  | 'fold'
  | 'pin'
  | 'unpin'
  | 'evict'
  | 'epoch'
  | 'note'
  | 'reindex'

/**
 * Complete JSON-serializable Session projection state for the multi-resolution code canvas.
 * Satisfies the whole-value record rule: every `plugin:canvas/snapshot` record carries the full post-change state.
 */
export interface CanvasViewState {
  /** Workspace index version observed when this snapshot was produced. */
  readonly indexVersion: number
  /** Configured soft Epoch token watermark or working-set reference budget. */
  readonly budgetTokens: number
  /** Total estimated tokens currently tracked in `entries`. */
  readonly usedTokens: number
  /** Active tracked entries keyed by `CanvasNodeId` string. */
  readonly entries: Readonly<Record<string, CanvasViewEntry>>
  /** Most recently focused node identifiers (most recent first, capped). */
  readonly focus: readonly CanvasNodeId[]
  /** Durable investigation notes preserved across folds and Epoch compactions. */
  readonly notes: readonly CanvasNoteEntry[]
  /** Normalized Personalized PageRank attention scores (`nodeId -> [0, 1]`) for active nodes and blocks. */
  readonly attention?: Readonly<Record<string, number>> | undefined
}

/** Payload of a `plugin:canvas/snapshot` record carrying the complete post-change {@link CanvasViewState}. */
export interface CanvasSnapshotEvent {
  /** Action that produced this snapshot. */
  readonly action: CanvasViewAction
  /** Primary node affected by the transition, when applicable. */
  readonly target?: CanvasNodeId
  /** Complete post-change view state. */
  readonly state: CanvasViewState
}

/** Payload of a `plugin:canvas/note` record storing one hash-anchored durable investigation note. */
export interface CanvasNoteEvent {
  /** Target node identifier, or omitted for a session-wide note. */
  readonly node?: CanvasNodeId
  /** Concise note text retained across folds and context compaction. */
  readonly text: string
  /** Whether the note was authored by the agent or a human collaborator. */
  readonly author: 'agent' | 'user'
  /** Optional `subtreeHash` of `node` captured when the note was anchored. */
  readonly contentHash?: string
}

/** One entry coarsened or folded during an Epoch compaction pass or explicit fold. */
export interface CanvasEvictionEntry {
  /** Coarsened node identifier or synthetic tool-output key. */
  readonly node: CanvasNodeId
  /** Detail level before coarsening. */
  readonly fromLevel: CanvasUnfoldLevel
  /** Detail level after coarsening (`'map'` means coarsened to a minimal stub). */
  readonly toLevel: CanvasUnfoldLevel | 'map'
  /** Estimated tokens reclaimed from model context. */
  readonly freedTokens: number
  /** Human-readable scheduling rationale (PPR attention score and LRU step). */
  readonly reason: string
}

/** Outcome of explicitly folding a canvas node via `ctx.canvasContext.fold`. */
export interface CanvasFoldResult {
  /** Updated whole-value canvas view state. */
  readonly state: CanvasViewState
  /** Surface `tool/result` sequence numbers replaced with compact placeholders. */
  readonly replacedSeqs: readonly SessionSeq[]
  /** Estimated tokens reclaimed by folding. */
  readonly reclaimedTokens: number
}

/** Outcome of running an Epoch multi-resolution compaction sweep. */
export interface CanvasEvictionResult {
  /** Updated whole-value canvas view state. */
  readonly state: CanvasViewState
  /** Entries coarsened or pruned in this Epoch sweep. */
  readonly evicted: readonly CanvasEvictionEntry[]
  /** Number of non-code oversized shell/search `tool/result` nodes coarsened in the same sweep. */
  readonly prunedToolResults?: number
  /** Total estimated tokens reclaimed across code and tool-output coarsening. */
  readonly reclaimedTokens?: number
  /** Compact notice summarizing the Epoch coarsening when at least one entry changed. */
  readonly notice?: string
}

/** One chronological canvas record extracted from a Session log for replay and benchmark analysis. */
export interface CanvasTrajectoryStep {
  /** Session sequence number of the source record. */
  readonly seq: SessionSeq
  /** Logical canvas action recorded at this step. */
  readonly action: CanvasViewAction
  /** Primary target node identifier, when applicable. */
  readonly target?: CanvasNodeId
  /** Working-set token footprint immediately after this step. */
  readonly usedTokens: number
  /** Working-set token budget active at this step. */
  readonly budgetTokens: number
  /** Number of open working-set entries immediately after this step. */
  readonly openEntries: number
  /** Note text recorded on `plugin:canvas/note` steps. */
  readonly noteText?: string
}

/** Lossless navigation and context-efficiency trajectory extracted from a Session's canvas records. */
export interface CanvasTrajectory {
  /** Owning Session identifier. */
  readonly sessionId: string
  /** Latest workspace index version observed in the trajectory. */
  readonly indexVersion: number
  /** Total number of `plugin:canvas/snapshot` and `plugin:canvas/note` steps. */
  readonly totalSteps: number
  /** Count of `unfold` and `focus` transitions. */
  readonly unfoldCount: number
  /** Count of `fold` transitions. */
  readonly foldCount: number
  /** Count of automatic `evict` and `epoch` transitions. */
  readonly evictCount: number
  /** Count of `pin` and `unpin` transitions. */
  readonly pinCount: number
  /** Count of `plugin:canvas/note` records. */
  readonly noteCount: number
  /** Maximum working-set token usage reached across the trajectory. */
  readonly peakUsedTokens: number
  /** Final working-set token usage at the end of the trajectory. */
  readonly finalUsedTokens: number
  /** Final working-set token budget ceiling. */
  readonly budgetTokens: number
  /** Workspace-relative file paths edited during the task (caller-supplied or inferred). */
  readonly editedFiles: readonly string[]
  /** Subset of `editedFiles` that were inspected at `source` resolution prior to or during the session. */
  readonly editedFilesHitInView: readonly string[]
  /** Ratio `editedFilesHitInView.length / editedFiles.length`, or `1` when `editedFiles` is empty. */
  readonly contextHitRate: number
  /** Chronological list of canvas view transitions and notes. */
  readonly steps: readonly CanvasTrajectoryStep[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Complete post-change multi-resolution code canvas view snapshot. */
    'plugin:canvas/snapshot': CanvasSnapshotEvent
    /** Hash-anchored durable investigation note attached to a canvas node or the session. */
    'plugin:canvas/note': CanvasNoteEvent
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Active multi-resolution code canvas view state for a Session. */
    canvasView: CanvasViewState
  }
}
