/**
 * Right-sidebar tab address helpers and `SidebarRightTabDefinition` for the code canvas panel.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/address
 */

import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { NS } from './locales.ts'

/** Tab kind registered on `ctx.sidebarRightTabs`. */
export const CANVAS_TAB_KIND = 'code-canvas'

/** Registry id of the code canvas tab type and its keyed `sidebar.right.pane.tab` seat. */
export const CANVAS_TAB_ID = '@deepseek-ai/dsh-client-ui-canvas/canvas'

const PREFIX = 'dsh-resource://code-canvas/'

/** Navigation parameters accepted when opening a code canvas tab. */
export interface CanvasTabParams {
  /** Optional node identifier to focus or inspect immediately upon opening. */
  readonly nodeId?: string
}

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightResourceParamsMap {
    /** Optional initial node focus for a code canvas tab. */
    'code-canvas': CanvasTabParams
  }
}

/**
 * Mint the resource address of a Session's code canvas tab.
 * @param sessionId - target Session identifier.
 * @returns canonical `dsh-resource://code-canvas/<sessionId>` address.
 */
export function canvasAddress(sessionId: SessionId): string {
  return `${PREFIX}${encodeURIComponent(sessionId)}`
}

/**
 * Parse a resource address minted by {@link canvasAddress}.
 * @param address - candidate resource address.
 * @returns decoded `SessionId`, or `undefined` if `address` is not a code canvas address.
 */
export function parseCanvasAddress(address: string): SessionId | undefined {
  if (!address.startsWith(PREFIX)) return undefined
  const raw = address.slice(PREFIX.length)
  if (raw.length === 0 || raw.includes('/')) return undefined
  try {
    return decodeURIComponent(raw) as SessionId
  } catch (error) {
    void error // Malformed percent-encoding does not match any address minted by this package.
    return undefined
  }
}

/**
 * Build the `SidebarRightTabDefinition` registered on `ctx.sidebarRightTabs`.
 * @param t - bound translator for the `canvasPanel` locale namespace.
 * @returns tab type definition.
 */
export function canvasTabDefinition(t: TranslateNS<typeof NS>): SidebarRightTabDefinition {
  return {
    id: CANVAS_TAB_ID,
    kind: CANVAS_TAB_KIND,
    keepMounted: true,
    patterns: [`${PREFIX}**`],
    canOpen: address => parseCanvasAddress(address) !== undefined,
    title: () => t('tab.title'),
  }
}
