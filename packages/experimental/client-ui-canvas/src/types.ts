/**
 * Shared Host/Client wire types for `@deepseek-ai/dsh-client-ui-canvas`.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/types
 */

import type {
  CanvasNodeId,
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
  /** L1 block summaries for the SVG block graph and tree view. */
  readonly blocks: readonly CanvasPanelBlockSummary[]
  /** Current projected `canvasView` working set, focus, and notes. */
  readonly view: CanvasViewState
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
}
