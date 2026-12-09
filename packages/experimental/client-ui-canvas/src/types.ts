/**
 * Shared Host/Client wire types for `@deepseek-ai/dsh-client-ui-canvas`.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/types
 */

import type {
  CanvasEdgeType,
  CanvasLod,
  CanvasNodeId,
  CanvasNodeKind,
  CanvasProjectCheck,
  CanvasTrajectory,
  CanvasUnfoldLevel,
  CanvasViewState,
} from '@deepseek-ai/dsh-canvas/types'

/** Summary of one L1 block rendered in the interactive canvas overview graph. */
export interface CanvasPanelBlockSummary {
  /** Block node identifier (`blk:*`). */
  readonly id: CanvasNodeId
  /** Short display name of the block. */
  readonly name: string
  /** Block responsibility sentence (LLM or static contract). */
  readonly responsibility: string
  /** Number of child modules/symbols directly contained in the block. */
  readonly memberCount: number
  /** Target `blk:*` dependencies referenced by this block. */
  readonly dependsOn: readonly CanvasNodeId[]
  /** Whether the block's summary is marked `~stale` after descendant edits. */
  readonly stale: boolean
  /** Active detail level if currently opened in `canvasView`. */
  readonly openLevel?: CanvasUnfoldLevel
  /** Whether this block is pinned in `canvasView`. */
  readonly pinned: boolean
  /** Whether this block is currently in the agent's focus list. */
  readonly focused: boolean
  /** Static verification commands discovered from this block's manifest hierarchy. */
  readonly checks?: readonly CanvasProjectCheck[]
  /** Static manifest or lockfile issues preventing unambiguous check discovery. */
  readonly checkIssues?: readonly string[]
}

/** Ancestor breadcrumb step along the active semantic-zoom drill-down chain. */
export interface CanvasPanelBreadcrumb {
  /** Container node identifier (`sys:`, `blk:*`, `mod:*`, or `sym:*`). */
  readonly id: CanvasNodeId
  /** Human-readable container label. */
  readonly name: string
  /** Structural kind of the container. */
  readonly kind: CanvasNodeKind
  /** Numeric level of detail (`0`..`3`). */
  readonly level: CanvasLod
}

/** Enriched node card inside the active semantic-zoom compound subgraph. */
export interface CanvasPanelGraphNode {
  /** Node identifier (`blk:*`, `mod:*`, `sym:*`, or `seg:*`). */
  readonly id: CanvasNodeId
  /** Short display label. */
  readonly name: string
  /** Structural node kind. */
  readonly kind: CanvasNodeKind
  /** Numeric level of detail (`0`..`3`). */
  readonly level: CanvasLod
  /** Concise one-line responsibility, signature, or summary. */
  readonly summary: string
  /** Number of direct child members (`> 0` enables semantic-zoom drill-down). */
  readonly memberCount: number
  /** Normalized Personalized PageRank soft attention score in `[0, 1]`. */
  readonly attention: number
  /** Whether the node's summary is marked `~stale` after descendant edits. */
  readonly stale: boolean
  /** Active detail level if currently opened in `canvasView`. */
  readonly openLevel?: CanvasUnfoldLevel
  /** Whether this node is pinned in `canvasView`. */
  readonly pinned: boolean
  /** Whether this node is in the active focus list. */
  readonly focused: boolean
  /** Static verification commands discovered from this node's block contract. */
  readonly checks?: readonly CanvasProjectCheck[]
  /** Static manifest or lockfile issues attached to this node's block contract. */
  readonly checkIssues?: readonly string[]
}

/** Directed weighted relationship edge inside the active semantic-zoom subgraph. */
export interface CanvasPanelGraphEdge {
  /** Source node identifier inside `nodes`. */
  readonly from: CanvasNodeId
  /** Target node identifier inside `nodes`. */
  readonly to: CanvasNodeId
  /** Relationship type (`imports`, `calls`, `inherits`, `dataflow`, `tests`, `contains`). */
  readonly type: CanvasEdgeType
  /** Aggregated edge multiplicity (`>= 1`). */
  readonly weight: number
}

/** Complete panel snapshot returned by `ctx.canvasPanel` Remote methods. */
export interface CanvasPanelSnapshot {
  /** Canonical workspace root of the Session. */
  readonly workspaceRoot: string
  /** Monotonic workspace index version. */
  readonly indexVersion: number
  /** Deterministic L0/L1 system map text. */
  readonly mapText: string
  /** Estimated token count of `mapText`. */
  readonly mapTokens: number
  /** Active container scope (`sys:`, `blk:*`, `mod:*`, or `sym:*`). */
  readonly scope: CanvasNodeId
  /** Ancestor breadcrumbs from `sys:` down to `scope`. */
  readonly breadcrumbs: readonly CanvasPanelBreadcrumb[]
  /** Scoped subgraph nodes enriched with PPR attention, pin, focus, and child counts. */
  readonly nodes: readonly CanvasPanelGraphNode[]
  /** Directed weighted edges connecting `nodes`. */
  readonly edges: readonly CanvasPanelGraphEdge[]
  /** L1 block summaries for top-level compatibility and overview badges. */
  readonly blocks: readonly CanvasPanelBlockSummary[]
  /** Current projected `canvasView` working set, focus, attention, and notes. */
  readonly view: CanvasViewState
  /** Sequence numbers of hash-anchored notes whose target node AST hash has drifted (`~stale`). */
  readonly staleNoteSeqs?: readonly number[]
  /** Lossless navigation trajectory extracted from the Session log. */
  readonly trajectory: CanvasTrajectory
}

/** Detailed node representation returned when inspecting a single node in the panel. */
export interface CanvasPanelNodeDetail {
  /** Inspected node identifier. */
  readonly node: CanvasNodeId
  /** Resolved detail level rendered in `text`. */
  readonly resolvedLevel: CanvasUnfoldLevel
  /** Rendered representation text. */
  readonly text: string
  /** Estimated token count of `text`. */
  readonly estimatedTokens: number
  /** Whether the node is pinned in `canvasView`. */
  readonly pinned: boolean
  /** Direct child count (`> 0` enables container drill-down). */
  readonly memberCount: number
  /** Static verification commands discovered from the inspected block's contract. */
  readonly checks?: readonly CanvasProjectCheck[]
  /** Static manifest or lockfile issues attached to the inspected block's contract. */
  readonly checkIssues?: readonly string[]
}
