/**
 * Browser mount helper registering locale dictionaries, the `code-canvas` right-sidebar tab
 * type, its keyed tab body, and the `canvasPanel` Typert Remote contribution.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/mount
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas/types'
import type { CanvasPanelNodeDetail, CanvasPanelSnapshot } from '../types.ts'
import { CANVAS_TAB_ID, canvasTabDefinition, parseCanvasAddress } from './address.ts'
import { CanvasTab, type CanvasTabActions } from './CanvasTab.tsx'
import { de, en, es, fr, ja, NS, pt, ru, zh } from './locales.ts'

/** Minimal client-side Remote proxy interface for `ctx.remote.canvasPanel`. */
export interface CanvasPanelRemoteProxy {
  getSnapshot(sessionId: SessionId, scopeNodeId?: string, signal?: AbortSignal): Promise<RemoteResult<CanvasPanelSnapshot>>
  inspectNode(
    sessionId: SessionId,
    nodeId: string,
    level?: CanvasUnfoldLevel,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelNodeDetail>>
  focusNode(
    sessionId: SessionId,
    query: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
  unfoldNode(
    sessionId: SessionId,
    nodeId: string,
    level?: CanvasUnfoldLevel,
    reason?: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
  foldNode(
    sessionId: SessionId,
    nodeId: string,
    to?: CanvasUnfoldLevel,
    note?: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
  setPinned(
    sessionId: SessionId,
    nodeId: string,
    pinned: boolean,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
  addNote(
    sessionId: SessionId,
    text: string,
    nodeId?: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
  refreshIndex(
    sessionId: SessionId,
    forceRebuild?: boolean,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<CanvasPanelSnapshot>>
}

/** Browser services required before mounting the canvas panel. */
export const inject = ['remote', 'slots', 'locale', 'sidebarRightTabs']

function unwrapRemote<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw new Error(result.error.message)
}

function createTabActions(remoteProxy: CanvasPanelRemoteProxy, sessionId: SessionId): CanvasTabActions {
  return {
    loadSnapshot: async scopeNodeId => unwrapRemote(await remoteProxy.getSnapshot(sessionId, scopeNodeId)),
    inspectNode: async (nodeId, level) => unwrapRemote(await remoteProxy.inspectNode(sessionId, nodeId, level)),
    focusNode: async (query, scopeNodeId) => unwrapRemote(await remoteProxy.focusNode(sessionId, query, scopeNodeId)),
    unfoldNode: async (nodeId, level, scopeNodeId) =>
      unwrapRemote(await remoteProxy.unfoldNode(sessionId, nodeId, level, undefined, scopeNodeId)),
    foldNode: async (nodeId, to, scopeNodeId) =>
      unwrapRemote(await remoteProxy.foldNode(sessionId, nodeId, to, undefined, scopeNodeId)),
    setPinned: async (nodeId, pinned, scopeNodeId) =>
      unwrapRemote(await remoteProxy.setPinned(sessionId, nodeId, pinned, scopeNodeId)),
    addNote: async (text, nodeId, scopeNodeId) =>
      unwrapRemote(await remoteProxy.addNote(sessionId, text, nodeId, scopeNodeId)),
    refreshIndex: async scopeNodeId =>
      unwrapRemote(await remoteProxy.refreshIndex(sessionId, false, scopeNodeId)),
  }
}

/**
 * Mount the `canvasPanel` Remote contribution and right-sidebar UI tab.
 * @param ctx - browser Cordis context.
 * @param contribution - generated Typert client Remote contribution for `canvasPanel`.
 * @returns async disposer tearing down the UI registrations and Remote contribution.
 */
export async function mountCanvasPanel(
  ctx: Context,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  const disposers: Array<() => void> = []
  const rollback = async (): Promise<void> => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    await disposeRemote()
  }

  try {
    disposers.push(ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }))
    const t = ctx.locale.bind(NS)
    disposers.push(ctx.sidebarRightTabs.register(canvasTabDefinition(t)))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: CANVAS_TAB_ID,
      locale: NS,
      inject: (_sessionId: string): { readonly actions: (address: string) => CanvasTabActions | undefined } => ({
        actions: (address: string) => {
          const targetSession = parseCanvasAddress(address)
          if (targetSession === undefined) return undefined
          const remoteWithCanvas: { readonly canvasPanel?: CanvasPanelRemoteProxy } = ctx.remote
          const proxy = remoteWithCanvas.canvasPanel
          if (proxy === undefined) return undefined
          return createTabActions(proxy, targetSession)
        },
      }),
    }, (props: PropsRuntime<'sidebar.right.pane.tab'> & { readonly actions: (address: string) => CanvasTabActions | undefined }) => {
      const { tab } = props.useTabInfo()
      const liveView = props.useProjection('canvasView')
      const actions = props.actions(tab.contentId)
      if (actions === undefined) return null
      const params = tab.navigation.params
      const initialNodeId = typeof params?.nodeId === 'string' ? params.nodeId : undefined
      return (
        <CanvasTab
          t={t}
          actions={actions}
          {...(liveView === undefined ? {} : { liveView })}
          {...(initialNodeId === undefined ? {} : { initialNodeId })}
        />
      )
    })))
  } catch (error: unknown) {
    await rollback()
    throw error
  }

  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    await rollback()
  }
}
