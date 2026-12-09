/**
 * Browser entry of `@deepseek-ai/dsh-client-ui-canvas`: mounts the `canvasPanel` Typert Remote
 * contribution and registers the interactive `code-canvas` right-sidebar tab.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client
 */

import type { Context } from '@deepseek-ai/cordis'
import remote from '@deepseek-ai/dsh-client-ui-canvas/remote'
import { mountCanvasPanel } from './mount.tsx'

export { inject } from './mount.tsx'
export type { CanvasPanelRemoteProxy } from './mount.tsx'
export { CANVAS_TAB_ID, CANVAS_TAB_KIND, canvasAddress, canvasTabDefinition, parseCanvasAddress } from './address.ts'
export type { CanvasTabParams } from './address.ts'
export { CanvasTab } from './CanvasTab.tsx'
export type { CanvasTabActions, CanvasTabProps } from './CanvasTab.tsx'
export { layoutCanvasGraph } from './layout.ts'
export type { CanvasDagLayout, PositionedCanvasEdge, PositionedCanvasNode } from './layout.ts'
export type { CanvasPanelKey } from './locales.ts'
export type {
  CanvasPanelBlockSummary,
  CanvasPanelBreadcrumb,
  CanvasPanelGraphEdge,
  CanvasPanelGraphNode,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from '../types.ts'

/**
 * Mount the code canvas panel Remote and its right-sidebar tab UI.
 * @param ctx - browser Cordis context.
 * @returns async disposer tearing down the UI and Remote contribution.
 */
export async function apply(ctx: Context): Promise<() => Promise<void>> {
  return mountCanvasPanel(ctx, remote)
}
