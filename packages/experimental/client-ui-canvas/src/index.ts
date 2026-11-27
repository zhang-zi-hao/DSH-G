/**
 * Host Typert Remote (`ctx.canvasPanel`) serving the interactive multi-resolution code canvas
 * panel and bridging human unfold/fold/pin/note actions into `ctx.canvas` and `ctx.canvasContext`.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas
 */

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNodeId, CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas'
import type { Session } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {
  CanvasPanelBlockSummary,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from './types.ts'

export type {
  CanvasPanelBlockSummary,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Typert Remote serving the interactive multi-resolution code canvas panel. */
    canvasPanel: CanvasPanelController
  }
}

/**
 * Host Typert Remote for the multi-resolution code canvas panel.
 * Exposes read-only graph snapshots and human interactive unfold/fold/pin/note operations
 * scoped to each Session's active working directory.
 */
export class CanvasPanelController extends TypertRemoteService {
  static inject = ['canvas', 'canvasContext', 'workingDirectory', 'sessions']

  constructor(ctx: Context) {
    super(ctx, 'canvasPanel')
  }

  private async buildSnapshot(session: Session, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    const snap = await this.ctx.canvas.getSnapshot(workspaceRoot, signal)
    const view = this.ctx.canvasContext.getView(session)
    const trajectory = this.ctx.canvasContext.exportTrajectory(session)
    const sysNode = await this.ctx.canvas.getNode(workspaceRoot, brandString<CanvasNodeId>('sys:'), signal)
    const focusSet = new Set(view.focus)
    const blocks: CanvasPanelBlockSummary[] = []

    if (sysNode !== undefined) {
      for (const memberId of sysNode.members) {
        const block = await this.ctx.canvas.getNode(workspaceRoot, memberId, signal)
        if (block === undefined || block.kind !== 'block') continue
        const entry = view.entries[block.id]
        const contract = block.repr.contract
        blocks.push({
          id: block.id,
          name: block.name,
          responsibility: contract === undefined ? block.name : contract.responsibility,
          memberCount: block.members.length,
          dependsOn: contract === undefined ? [] : contract.dependsOn,
          stale: block.stale,
          pinned: entry?.pinned ?? false,
          focused: focusSet.has(block.id),
          ...(entry === undefined ? {} : { openLevel: entry.level }),
        })
      }
    }

    return {
      workspaceRoot: snap.workspaceRoot,
      indexVersion: snap.version,
      mapText: snap.mapText,
      mapTokens: snap.mapTokens,
      blocks,
      view,
      trajectory,
    }
  }

  /**
   * Read the current multi-resolution canvas snapshot, block graph, working set, and trajectory for `session`.
   * @param session - active Session.
   * @param signal - optional cancellation signal.
   * @returns complete panel snapshot.
   */
  @Remote
  async getSnapshot(session: Session, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    return this.buildSnapshot(session, signal)
  }

  /**
   * Preview one canvas node at the requested detail level without mutating the Session working set.
   * @param session - active Session.
   * @param nodeId - target `CanvasNodeId` string.
   * @param level - optional detail level override.
   * @param signal - optional cancellation signal.
   * @returns rendered node representation and pin status.
   */
  @Remote
  async inspectNode(
    session: Session,
    nodeId: string,
    level?: CanvasUnfoldLevel,
    signal?: AbortSignal,
  ): Promise<CanvasPanelNodeDetail> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    const id = brandString<CanvasNodeId>(nodeId)
    const spec = this.ctx.canvas.resolveUnfold({
      workspaceRoot,
      node: id,
      reason: 'panel inspect',
      ...(level === undefined ? {} : { to: level }),
    })
    const result = await this.ctx.canvas.unfold(spec, signal)
    const view = this.ctx.canvasContext.getView(session)
    return {
      node: result.node,
      resolvedLevel: result.resolvedLevel,
      text: result.text,
      estimatedTokens: result.estimatedTokens,
      pinned: view.entries[result.node]?.pinned ?? false,
    }
  }

  /**
   * Unfold a node into the Session's shared working set on behalf of the human user.
   * @param session - active Session.
   * @param nodeId - target `CanvasNodeId` string.
   * @param level - optional detail level override.
   * @param reason - optional human rationale.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async unfoldNode(
    session: Session,
    nodeId: string,
    level?: CanvasUnfoldLevel,
    reason?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    const effectiveReason = reason ?? 'user panel unfold'
    const spec = this.ctx.canvas.resolveUnfold({
      workspaceRoot,
      node: brandString<CanvasNodeId>(nodeId),
      reason: effectiveReason,
      ...(level === undefined ? {} : { to: level }),
    })
    const result = await this.ctx.canvas.unfold(spec, signal)
    this.ctx.canvasContext.recordUnfold(session, { workspaceRoot, result, reason: effectiveReason })
    return this.buildSnapshot(session, signal)
  }

  /**
   * Fold an opened node back to a coarser level or the system map on behalf of the human user.
   * @param session - active Session.
   * @param nodeId - target `CanvasNodeId` string.
   * @param to - optional coarser detail level; omit to fold back to the system map.
   * @param note - optional human investigation note persisted alongside the fold.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async foldNode(
    session: Session,
    nodeId: string,
    to?: CanvasUnfoldLevel,
    note?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    await this.ctx.canvasContext.fold(session, {
      workspaceRoot,
      node: brandString<CanvasNodeId>(nodeId),
      author: 'user',
      ...(to === undefined ? {} : { to }),
      ...(note === undefined ? {} : { note }),
    })
    return this.buildSnapshot(session, signal)
  }

  /**
   * Pin or unpin an opened node to protect it from soft budget eviction.
   * @param session - active Session.
   * @param nodeId - target `CanvasNodeId` string.
   * @param pinned - desired pinned state.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async setPinned(
    session: Session,
    nodeId: string,
    pinned: boolean,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    this.ctx.canvasContext.setPinned(session, brandString<CanvasNodeId>(nodeId), pinned)
    return this.buildSnapshot(session, signal)
  }

  /**
   * Record a durable human-authored note into `session`'s canvas log.
   * @param session - active Session.
   * @param text - non-empty note text.
   * @param nodeId - optional anchor `CanvasNodeId` string.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async addNote(
    session: Session,
    text: string,
    nodeId?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    this.ctx.canvasContext.addNote(session, {
      text,
      author: 'user',
      ...(nodeId === undefined || nodeId.trim().length === 0 ? {} : { node: brandString<CanvasNodeId>(nodeId.trim()) }),
    })
    return this.buildSnapshot(session, signal)
  }

  /**
   * Re-index `session`'s active workspace and return the refreshed panel snapshot.
   * @param session - active Session.
   * @param forceRebuild - whether to discard cached per-file facts and rebuild from scratch.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async refreshIndex(
    session: Session,
    forceRebuild?: boolean,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    await this.ctx.canvas.ensureIndexed(workspaceRoot, {
      forceRebuild: forceRebuild ?? false,
      ...(signal === undefined ? {} : { signal }),
    })
    return this.buildSnapshot(session, signal)
  }
}

export default CanvasPanelController
