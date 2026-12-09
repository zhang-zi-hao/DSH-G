/**
 * Host Typert Remote (`ctx.canvasPanel`) serving the interactive semantic-zoom code canvas v2
 * panel and bridging human focus/unfold/fold/pin/note co-pilot actions into `ctx.canvas`,
 * `ctx.canvasContext`, and live `ctx.agents` instances safely.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNode, CanvasNodeId, CanvasProjectCheck, CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas'
import type {} from '@deepseek-ai/dsh-canvas-context'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {
  CanvasPanelBlockSummary,
  CanvasPanelGraphEdge,
  CanvasPanelGraphNode,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from './types.ts'

export type {
  CanvasPanelBlockSummary,
  CanvasPanelBreadcrumb,
  CanvasPanelGraphEdge,
  CanvasPanelGraphNode,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Typert Remote serving the interactive multi-resolution code canvas panel. */
    canvasPanel: CanvasPanelController
  }
}

function contractCheckFields(node: CanvasNode | undefined): {
  readonly checks?: readonly CanvasProjectCheck[]
  readonly checkIssues?: readonly string[]
} {
  const contract = node?.repr.contract
  if (contract === undefined) return {}
  return {
    ...(contract.checks !== undefined && contract.checks.length > 0 ? { checks: contract.checks } : {}),
    ...(contract.checkIssues !== undefined && contract.checkIssues.length > 0 ? { checkIssues: contract.checkIssues } : {}),
  }
}

function summarizeGraphNode(node: CanvasNode): string {
  if (node.repr.contract !== undefined) return node.repr.contract.responsibility
  if (node.repr.summary !== undefined) return node.repr.summary
  if (node.repr.skeleton !== undefined) {
    const firstLine = node.repr.skeleton.split('\n')[0]?.trim()
    if (firstLine !== undefined && firstLine.length > 0) return firstLine
  }
  return node.name
}

/**
 * Host Typert Remote for the semantic-zoom multi-resolution code canvas panel.
 * Exposes hierarchical subgraph snapshots, real-time PPR attention heatmaps, and race-free
 * bidirectional human co-pilot steering (`agent.inject` + `agent.runMaintenance`).
 */
export class CanvasPanelController extends TypertRemoteService {
  static inject = ['canvas', 'canvasContext', 'workingDirectory', 'sessions']

  private readonly inFlight = new Set<Promise<unknown>>()

  constructor(ctx: Context) {
    super(ctx, 'canvasPanel')
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise)
    return promise.finally(() => {
      this.inFlight.delete(promise)
    })
  }

  protected [Service.init](): void {
    this.ctx.effect(() => {
      const releaseCanvas = this.ctx.canvas.retainConsumer()
      return async () => {
        await Promise.allSettled(this.inFlight)
        releaseCanvas()
      }
    })
  }

  private notifyLiveAgent(session: Session, summary: string, text: string): void {
    const agent = this.ctx.get('agents')?.get(session.id)
    if (agent !== undefined) {
      agent.inject(
        createUserMessage({
          source: {
            kind: 'canvas-steering',
            form: 'notice',
            summary: summary.slice(0, 120),
          },
          content: [{ type: 'text', text }],
        }),
      )
    }
  }

  private async buildSnapshot(
    session: Session,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    const view = this.ctx.canvasContext.getView(session)
    const trimmedScope = scopeNodeId?.trim() ?? ''
    const normalizedScope = trimmedScope.length > 0 && trimmedScope !== 'sys:'
      ? brandString<CanvasNodeId>(trimmedScope)
      : undefined

    const [snap, rootSubgraph, scopedSubgraph] = await Promise.all([
      this.ctx.canvas.getSnapshot(workspaceRoot, signal, {
        ...(view.attention === undefined ? {} : { attention: view.attention }),
      }),
      this.ctx.canvas.getSubgraph(workspaceRoot, undefined, signal),
      normalizedScope === undefined
        ? Promise.resolve(undefined)
        : this.ctx.canvas.getSubgraph(workspaceRoot, normalizedScope, signal),
    ])
    const subgraph = scopedSubgraph ?? rootSubgraph
    const trajectory = this.ctx.canvasContext.exportTrajectory(session)
    const focusSet = new Set(view.focus)

    const blocks: CanvasPanelBlockSummary[] = []
    for (const block of rootSubgraph.nodes) {
      if (block.kind !== 'block') continue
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
        ...contractCheckFields(block),
      })
    }

    const nodes: CanvasPanelGraphNode[] = subgraph.nodes.map((node) => {
      const entry = view.entries[node.id]
      return {
        id: node.id,
        name: node.name,
        kind: node.kind,
        level: node.level,
        summary: summarizeGraphNode(node),
        memberCount: node.members.length,
        attention: view.attention?.[node.id] ?? 0,
        stale: node.stale,
        pinned: entry?.pinned ?? false,
        focused: focusSet.has(node.id),
        ...(entry === undefined ? {} : { openLevel: entry.level }),
        ...contractCheckFields(node),
      }
    })

    const edges: CanvasPanelGraphEdge[] = subgraph.edges.map(edge => ({
      from: edge.from,
      to: edge.to,
      type: edge.type,
      weight: edge.weight,
    }))

    const hashedNotes = view.notes.filter(
      (note): note is typeof note & { readonly node: CanvasNodeId; readonly contentHash: string } =>
        note.node !== undefined && note.contentHash !== undefined,
    )
    const anchoredNodesById = new Map<CanvasNodeId, CanvasNode | undefined>()
    if (hashedNotes.length > 0) {
      for (const n of rootSubgraph.nodes) anchoredNodesById.set(n.id, n)
      for (const n of subgraph.nodes) anchoredNodesById.set(n.id, n)
      const missingIds = [...new Set(hashedNotes.map(n => n.node))].filter(id => !anchoredNodesById.has(id))
      if (missingIds.length > 0) {
        const fetched = await Promise.all(
          missingIds.map(async id => [id, await this.ctx.canvas.getNode(workspaceRoot, id, signal)] as const),
        )
        for (const [id, node] of fetched) anchoredNodesById.set(id, node)
      }
    }
    const staleNoteSeqs: number[] = []
    for (const note of hashedNotes) {
      const anchored = anchoredNodesById.get(note.node)
      if (anchored === undefined || anchored.subtreeHash !== note.contentHash) {
        staleNoteSeqs.push(Number(note.seq))
      }
    }

    return {
      workspaceRoot: snap.workspaceRoot, indexVersion: snap.version, mapText: snap.mapText, mapTokens: snap.mapTokens,
      scope: subgraph.scope, breadcrumbs: subgraph.breadcrumbs, nodes, edges, blocks, view,
      ...(staleNoteSeqs.length === 0 ? {} : { staleNoteSeqs }), trajectory,
    }
  }

  /**
   * Read the current multi-resolution canvas snapshot, scoped subgraph, attention, working set, and trajectory.
   * @param session - active Session.
   * @param scopeNodeId - optional container node ID.
   * @param signal - optional cancellation signal.
   * @returns complete panel snapshot.
   */
  @Remote
  async getSnapshot(session: Session, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    return this.trackOp(this.buildSnapshot(session, scopeNodeId, signal))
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
  async inspectNode(session: Session, nodeId: string, level?: CanvasUnfoldLevel, signal?: AbortSignal): Promise<CanvasPanelNodeDetail> {
    return this.trackOp((async () => {
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      const id = brandString<CanvasNodeId>(nodeId)
      const spec = this.ctx.canvas.resolveUnfold({ workspaceRoot, node: id, reason: 'panel inspect', ...(level === undefined ? {} : { to: level }) })
      const [result, nodeSnap] = await Promise.all([
        this.ctx.canvas.unfold(spec, signal),
        this.ctx.canvas.getNode(workspaceRoot, id, signal),
      ])
      const view = this.ctx.canvasContext.getView(session)
      return {
        node: result.node, resolvedLevel: result.resolvedLevel, text: result.text, estimatedTokens: result.estimatedTokens,
        pinned: view.entries[result.node]?.pinned ?? false, memberCount: nodeSnap?.members.length ?? 0,
        ...contractCheckFields(nodeSnap),
      }
    })())
  }

  /**
   * Shift query-conditioned PPR focus on behalf of the human co-pilot and notify any live Agent.
   * @param session - active Session.
   * @param query - non-empty symbol, path, node ID, or concept query.
   * @param scopeNodeId - optional active container scope to preserve.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot with refreshed PPR attention.
   */
  @Remote
  async focusNode(session: Session, query: string, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      const result = await this.ctx.canvas.focus(this.ctx.canvas.resolveFocus({ workspaceRoot, query }), signal)
      this.ctx.canvasContext.recordFocus(session, { workspaceRoot, result })
      const topLabel = result.focusNodes.slice(0, 3).join(', ') || query.trim()
      this.notifyLiveAgent(session, `Canvas focus -> ${result.query}`, `[canvas-steering] User shifted code canvas focus to "${result.query}" (focal nodes: ${topLabel}).`)
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }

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
  @Remote
  async unfoldNode(
    session: Session,
    nodeId: string,
    level?: CanvasUnfoldLevel,
    reason?: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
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
      this.notifyLiveAgent(session, `Canvas unfolded ${nodeId}`, `[canvas-steering] User unfolded ${nodeId} (${result.resolvedLevel}) in the code canvas.`)
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }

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
  @Remote
  async foldNode(
    session: Session,
    nodeId: string,
    to?: CanvasUnfoldLevel,
    note?: string,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      const targetId = brandString<CanvasNodeId>(nodeId)
      const agent = this.ctx.get('agents')?.get(session.id)
      const baseFold = {
        workspaceRoot, node: targetId, author: 'user' as const,
        ...(to === undefined ? {} : { to }), ...(note === undefined ? {} : { note }),
      }

      if (agent === undefined) {
        await this.ctx.canvasContext.fold(session, baseFold, signal)
      } else if (agent.status === 'idle') {
        await agent.runMaintenance(maintSignal => this.ctx.canvasContext.fold(session, baseFold, maintSignal))
      } else {
        await this.ctx.canvasContext.fold(session, { ...baseFold, logicalOnly: true }, signal)
        this.notifyLiveAgent(
          session,
          `Canvas folded ${nodeId}`,
          `[canvas-steering] User folded ${nodeId} -> ${to ?? 'map'}${note === undefined ? '' : ` (${note})`}.`,
        )
      }
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }

  /**
   * Pin or unpin a node against Epoch coarsening and notify any live Agent.
   * @param session - active Session.
   * @param nodeId - target `CanvasNodeId` string.
   * @param pinned - desired pinned state.
   * @param scopeNodeId - optional active container scope.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async setPinned(
    session: Session,
    nodeId: string,
    pinned: boolean,
    scopeNodeId?: string,
    signal?: AbortSignal,
  ): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
      this.ctx.canvasContext.setPinned(session, brandString<CanvasNodeId>(nodeId), pinned)
      this.notifyLiveAgent(session, `Canvas ${pinned ? 'pinned' : 'unpinned'} ${nodeId}`, `[canvas-steering] User ${pinned ? 'pinned' : 'unpinned'} ${nodeId} in the code canvas.`)
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }

  /**
   * Record a durable hash-anchored human note into `session`'s canvas log and notify any live Agent.
   * @param session - active Session.
   * @param text - non-empty note text.
   * @param nodeId - optional anchor `CanvasNodeId` string.
   * @param scopeNodeId - optional active container scope.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async addNote(session: Session, text: string, nodeId?: string, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      const trimmedNode = nodeId?.trim() ?? ''
      const brandedNode = trimmedNode.length > 0 ? brandString<CanvasNodeId>(trimmedNode) : undefined
      const nodeSnap = brandedNode === undefined ? undefined : await this.ctx.canvas.getNode(workspaceRoot, brandedNode, signal)
      this.ctx.canvasContext.addNote(session, {
        text, author: 'user',
        ...(brandedNode === undefined ? {} : { node: brandedNode }),
        ...(nodeSnap === undefined ? {} : { contentHash: nodeSnap.subtreeHash }),
      })
      this.notifyLiveAgent(
        session,
        `Canvas note${brandedNode === undefined ? '' : ` on ${String(brandedNode)}`}`,
        `[canvas-steering] User added canvas note${brandedNode === undefined ? '' : ` on ${String(brandedNode)}`}: ${text.trim()}`,
      )
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }

  /**
   * Re-index `session`'s active workspace and return the refreshed panel snapshot.
   * @param session - active Session.
   * @param forceRebuild - whether to discard cached per-file facts and rebuild from scratch.
   * @param scopeNodeId - optional active container scope.
   * @param signal - optional cancellation signal.
   * @returns updated panel snapshot.
   */
  @Remote
  async refreshIndex(session: Session, forceRebuild?: boolean, scopeNodeId?: string, signal?: AbortSignal): Promise<CanvasPanelSnapshot> {
    return this.trackOp((async () => {
      await this.ctx.canvas.ensureIndexed(this.ctx.workingDirectory.get(session), {
        forceRebuild: forceRebuild ?? false,
        ...(signal === undefined ? {} : { signal }),
      })
      return this.buildSnapshot(session, scopeNodeId, signal)
    })())
  }
}

export default CanvasPanelController
