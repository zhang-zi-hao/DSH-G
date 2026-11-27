/**
 * Runtime multi-resolution code canvas context controller (`@deepseek-ai/dsh-canvas-context`).
 *
 * Implements `ctx.canvasContext`, registers the `canvasView` Session projection, injects the
 * prefix-stable `canvas:map` system-prompt section, compacts shadowed `tool/result` surface nodes
 * using the `compaction/prune` shadow-price protocol, runs the `agent/pre-step` soft scheduler,
 * enforces the L4 edit guard, rewrites oversized `read`/`grep` dumps, and invalidates changed
 * paths incrementally after edits.
 *
 * @module @deepseek-ai/dsh-canvas-context
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-agent'
import {
  CanvasError,
  type CanvasContextService,
  type CanvasEvictionEntry,
  type CanvasEvictionResult,
  type CanvasFoldResult,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasSourceSpan,
  type CanvasTrajectory,
  type CanvasUnfoldLevel,
  type CanvasUnfoldResult,
  type CanvasViewEntry,
  type CanvasViewState,
} from '@deepseek-ai/dsh-canvas'
import type {} from '@deepseek-ai/dsh-compaction'
import { freezeMessage, type ContentBlock, type ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import type { PostToolDecision, PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import z from '@deepseek-ai/schemastery'
import {
  CANVAS_GUARDED_EDIT_TOOLS,
  CANVAS_REWRITABLE_READ_TOOLS,
  extractReadLineSpan,
  extractToolTargetPaths,
  findInnermostCoveringNode,
  hasSourceCoverage,
  locateEditLines,
  maybeRewriteOversizedReadOutput,
  type CanvasLineRange,
} from './guards.ts'
import {
  createCanvasViewProjectionDefinition,
  createEmptyCanvasViewState,
  sumEntryTokens,
} from './projection.ts'
import {
  formatCanvasView,
  formatEvictionNotice,
  planBudgetEvictions,
  stableMapText,
  type PlannedEviction,
} from './scheduler.ts'
import { extractCanvasTrajectory } from './trajectory.ts'

export type { CanvasViewProjectionDefinition } from './projection.ts'
export type { BudgetEvictionLimits, PlannedEviction } from './scheduler.ts'
export type { CanvasLineRange } from './guards.ts'

/** Policy applied by the L4 edit guard when editing an indexed file without an active `source` unfold. */
export type CanvasEditGuardMode = 'auto-unfold' | 'reject' | 'off'

/** Deployment configuration for `@deepseek-ai/dsh-canvas-context`. */
export interface Config {
  /** Soft token budget ceiling for opened canvas working-set entries. Defaults to `12000`. */
  budgetTokens?: number
  /** Fraction of `budgetTokens` above which pre-step demotion starts. Defaults to `0.9`. */
  evictHighWatermark?: number
  /** Fraction of `budgetTokens` that one batch demotion sweep aims to reach. Defaults to `0.5`. */
  evictLowWatermark?: number
  /**
   * Minimum number of completed model steps (`step/end`) between two pre-step eviction sweeps,
   * preserving provider KV-cache prefixes between batch sweeps unless `usedTokens` exceeds 1.5×
   * `budgetTokens`. Set to `0` to disable cooldown. Defaults to `6`.
   */
  evictCooldownSteps?: number
  /**
   * Whether superseding an open node in `recordUnfold` immediately replaces its earlier
   * `tool/result` surface node. Defaults to `false` so routine re-unfolds preserve KV-cache
   * prefixes until a batch eviction sweep or explicit `canvas_fold`.
   */
  compactSupersededOnUnfold?: boolean
  /** L4 edit guard mode for indexed files lacking an active `source` unfold. Defaults to `'auto-unfold'`. */
  editGuardMode?: CanvasEditGuardMode
  /** Estimated token threshold above which `read`/`grep` outputs on indexed files rewrite to L2 skeletons. Defaults to `2000`. */
  rewriteThresholdTokens?: number
  /** Maximum number of recent focus node identifiers retained in `CanvasViewState.focus`. Defaults to `8`. */
  maxFocusHistory?: number
  /** Whether to contribute the prefix-stable `canvas:map` system-prompt section. Defaults to `true`. */
  enableSystemMap?: boolean
  /**
   * Whether to refresh stale L1/L0 summaries in the background whenever the agent goes idle.
   * Costs nothing unless the canvas provider has a summary model configured. Defaults to `true`.
   */
  refreshSummariesWhenIdle?: boolean
}

interface ResolvedContextConfig {
  readonly budgetTokens: number
  readonly evictHighWatermark: number
  readonly evictLowWatermark: number
  readonly evictCooldownSteps: number
  readonly compactSupersededOnUnfold: boolean
  readonly editGuardMode: CanvasEditGuardMode
  readonly rewriteThresholdTokens: number
  readonly maxFocusHistory: number
  readonly enableSystemMap: boolean
  readonly refreshSummariesWhenIdle: boolean
}

/** Context lines shown around a located edit range by the auto-unfold edit guard. */
const GUARD_CONTEXT_LINES = 3

/** Leading file lines shown by the auto-unfold edit guard for whole-file edits (`write`, `apply_patch`). */
const GUARD_PATH_WINDOW_LINES = 120

function assertPositiveInt(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CanvasError(`canvas-context: ${field} must be a positive integer`, 'CANVAS_INVALID_ARGUMENT')
  }
}

const VALID_EDIT_GUARD_MODES: ReadonlySet<string> = new Set(['auto-unfold', 'reject', 'off'])

function resolveContextConfig(config: Config): ResolvedContextConfig {
  const budgetTokens = config.budgetTokens ?? 12_000
  const evictHighWatermark = config.evictHighWatermark ?? 0.9
  const evictLowWatermark = config.evictLowWatermark ?? 0.5
  const evictCooldownSteps = config.evictCooldownSteps ?? 6
  const compactSupersededOnUnfold = config.compactSupersededOnUnfold ?? false
  const editGuardMode = config.editGuardMode ?? 'auto-unfold'
  const rewriteThresholdTokens = config.rewriteThresholdTokens ?? 2_000
  const maxFocusHistory = config.maxFocusHistory ?? 8
  const enableSystemMap = config.enableSystemMap ?? true
  const refreshSummariesWhenIdle = config.refreshSummariesWhenIdle ?? true

  assertPositiveInt('budgetTokens', budgetTokens)
  assertPositiveInt('rewriteThresholdTokens', rewriteThresholdTokens)
  assertPositiveInt('maxFocusHistory', maxFocusHistory)
  if (!Number.isSafeInteger(evictCooldownSteps) || evictCooldownSteps < 0) {
    throw new CanvasError('canvas-context: evictCooldownSteps must be a non-negative integer', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!(evictLowWatermark > 0 && evictLowWatermark <= evictHighWatermark && evictHighWatermark <= 1)) {
    throw new CanvasError(
      'canvas-context: watermarks must satisfy 0 < evictLowWatermark <= evictHighWatermark <= 1',
      'CANVAS_INVALID_ARGUMENT',
    )
  }
  if (!VALID_EDIT_GUARD_MODES.has(editGuardMode)) {
    throw new CanvasError(`canvas-context: invalid editGuardMode "${editGuardMode}"`, 'CANVAS_INVALID_ARGUMENT')
  }

  return {
    budgetTokens,
    evictHighWatermark,
    evictLowWatermark,
    evictCooldownSteps,
    compactSupersededOnUnfold,
    editGuardMode,
    rewriteThresholdTokens,
    maxFocusHistory,
    enableSystemMap,
    refreshSummariesWhenIdle,
  }
}

function updateFocusList(
  current: readonly CanvasNodeId[],
  nextNode: CanvasNodeId,
  maxFocusHistory: number,
): readonly CanvasNodeId[] {
  const filtered = current.filter(id => id !== nextNode)
  return [nextNode, ...filtered].slice(0, maxFocusHistory)
}

function nextStepCounter(view: CanvasViewState): number {
  let maxStep = 0
  for (const entry of Object.values(view.entries)) {
    if (entry.lastAccessStep > maxStep) maxStep = entry.lastAccessStep
  }
  return maxStep + 1
}

function extractNoteProtectedTerms(view: CanvasViewState): readonly string[] {
  const terms = new Set<string>()
  for (const note of view.notes) {
    if (note.node !== undefined) terms.add(note.node.toLowerCase())
    for (const token of note.text.toLowerCase().split(/[^a-z0-9_./:-]+/u)) {
      if (token.length >= 4) terms.add(token)
    }
  }
  return [...terms]
}

/** Outcome of one shadow-price surface replacement. */
interface CompactOutcome {
  /** Estimated model-context tokens saved by the replacement. */
  readonly saved: number
  /** Sequence number of the appended replacement `tool/result`. */
  readonly replacementSeq: SessionSeq
}

function spanFields(span: CanvasSourceSpan | undefined): { readonly span?: CanvasSourceSpan } {
  return span === undefined ? {} : { span }
}

function stepsSinceLastEvict(session: Session): number {
  let steps = 0
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(seq as SessionSeq)
    if (event?.type === 'canvas/snapshot' && event.data.action === 'evict') return steps
    if (event?.type === 'step/end') steps += 1
  }
  return Number.POSITIVE_INFINITY
}

function isDisjointSourceWindow(
  previous: CanvasViewEntry,
  nextLevel: CanvasUnfoldLevel,
  nextSpan: CanvasSourceSpan | undefined,
): boolean {
  if (previous.level !== 'source' || nextLevel !== 'source') return false
  if (previous.span === undefined || nextSpan === undefined) return false
  return nextSpan.endLine < previous.span.startLine || nextSpan.startLine > previous.span.endLine
}

/**
 * Payload-carrier fields to keep on an entry after its payload may have been replaced: the
 * replacement seq when one was appended (else the prior seq), and the unchanged tool-call id.
 */
function carrierFields(
  entry: CanvasViewEntry,
  outcome: CompactOutcome | undefined,
): { readonly surfaceSeq?: SessionSeq; readonly callId?: string } {
  const surfaceSeq = outcome?.replacementSeq ?? entry.surfaceSeq
  return {
    ...(surfaceSeq === undefined ? {} : { surfaceSeq }),
    ...(entry.callId === undefined ? {} : { callId: entry.callId }),
  }
}

function withoutCarrierAndSpan(entry: CanvasViewEntry): Omit<CanvasViewEntry, 'surfaceSeq' | 'callId' | 'span'> {
  const { surfaceSeq: _seq, callId: _call, span: _span, ...rest } = entry
  return rest
}

/**
 * Concrete `ctx.canvasContext` service managing per-Session canvas working sets, surface-node
 * shadow-price compaction, soft budget scheduling, L4 edit guards, and oversized output rewriting.
 */
export class CanvasContextServiceImpl extends Service implements CanvasContextService {
  static inject = [
    'canvas',
    'workingDirectory',
    'sessions',
    'sessionProjections',
    'systemPrompt',
    'tools',
    'tokenMeter',
  ]

  static Config: z<Config> = z.object({
    budgetTokens: z.number().step(1).min(200).default(12_000),
    evictHighWatermark: z.number().min(0.05).max(1).default(0.9),
    evictLowWatermark: z.number().min(0.05).max(1).default(0.5),
    evictCooldownSteps: z.number().step(1).min(0).default(6),
    compactSupersededOnUnfold: z.boolean().default(false),
    editGuardMode: z.union([
      z.const('auto-unfold'),
      z.const('reject'),
      z.const('off'),
    ]).default('auto-unfold'),
    rewriteThresholdTokens: z.number().step(1).min(200).default(2_000),
    maxFocusHistory: z.number().step(1).min(1).max(32).default(8),
    enableSystemMap: z.boolean().default(true),
    refreshSummariesWhenIdle: z.boolean().default(true),
  })

  private readonly resolvedConfig: ResolvedContextConfig
  /** Prompt-stable map text keyed by raw and canonical workspace root. */
  private readonly mapTextCache = new Map<string, string>()
  private projectionHandle: ProjectionHandle<CanvasViewState> | undefined
  /** Paths changed by successful edits and not yet re-indexed, keyed by workspace root. */
  private readonly pendingPaths = new Map<string, Set<string>>()
  /** In-flight background summary refresh per workspace root. */
  private readonly summaryRefreshes = new Map<string, Promise<void>>()
  private readonly lifecycle = new AbortController()

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'canvasContext')
    this.resolvedConfig = resolveContextConfig(config)
  }

  protected async [Service.init](): Promise<void> {
    this.projectionHandle = await this.ctx.sessionProjections.register(
      createCanvasViewProjectionDefinition(this.resolvedConfig.budgetTokens),
    )

    this.ctx.effect(() => async () => {
      this.lifecycle.abort()
      await Promise.allSettled(this.summaryRefreshes.values())
      this.mapTextCache.clear()
      this.pendingPaths.clear()
      this.projectionHandle = undefined
    })

    if (this.resolvedConfig.enableSystemMap) {
      this.ctx.systemPrompt.section({
        name: 'canvas:map',
        order: 2260,
        interpolate: false,
        text: (context) => {
          const session = context.session
          if (session === undefined) return ''
          return this.mapTextCache.get(this.ctx.workingDirectory.get(session)) ?? ''
        },
        retirement: 'The code canvas system map is no longer active.',
      })
    }

    // The loop assembles the system prompt before `agent/pre-step`, so warm the map when the agent
    // is created; otherwise the first step of every Session would be sent without it.
    this.ctx.on('agent/created', async ({ agent, signal }) => {
      await this.refreshWorkspaceSnapshot(this.ctx.workingDirectory.get(agent.session), signal)
    })

    if (this.resolvedConfig.refreshSummariesWhenIdle) {
      this.ctx.on('agent/status', ({ agent, status }) => {
        if (status !== 'idle') return
        this.scheduleSummaryRefresh(this.ctx.workingDirectory.get(agent.session))
      })
    }

    this.ctx.on('agent/pre-step', async (payload, next) => {
      const session = payload.agent.session
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      await this.flushPendingPaths(workspaceRoot, payload.signal)
      await this.refreshWorkspaceSnapshot(workspaceRoot, payload.signal)
      await this.enforceBudget(session, workspaceRoot)
      return next()
    }, { prepend: true })

    this.ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
      const guardDecision = await this.evaluateEditGuard(exec)
      if (guardDecision !== undefined) return guardDecision
      return next()
    })

    this.ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
      const decision = await next()
      if (decision.kind !== 'accept') return decision

      const session = exec.agent?.session
      if (session === undefined) return decision
      const workspaceRoot = this.ctx.workingDirectory.get(session)

      if (!result.isError && CANVAS_GUARDED_EDIT_TOOLS.has(exec.name)) {
        // Re-index lazily: every edit of a step (parallel edits included) is folded into one
        // `updatePaths` call at the next point that reads the index.
        const changed = extractToolTargetPaths(exec.name, exec.arguments, workspaceRoot)
        if (changed.length > 0) {
          const pending = this.pendingPaths.get(workspaceRoot) ?? new Set<string>()
          for (const path of changed) pending.add(path)
          this.pendingPaths.set(workspaceRoot, pending)
        }
        return decision
      }

      if (!result.isError && !Object.hasOwn(decision, 'value')) {
        if (CANVAS_REWRITABLE_READ_TOOLS.has(exec.name)) await this.flushPendingPaths(workspaceRoot, exec.signal)
        const content = decision.content ?? result.content
        const rewritten = await maybeRewriteOversizedReadOutput(
          this.ctx.canvas,
          workspaceRoot,
          exec.name,
          exec.arguments,
          content,
          this.resolvedConfig.rewriteThresholdTokens,
          exec.signal,
        )
        if (rewritten !== undefined) {
          return {
            kind: 'accept',
            content: rewritten,
            ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
          }
        }
        if (exec.name === 'read') {
          await this.recordWindowedReadCoverage(session, workspaceRoot, exec, content)
        }
      }

      return decision
    })

    this.ctx.on('tools/ptc-dispatch-log', async (dispatch, next): Promise<ContentBlock[]> => {
      const content = await next()
      if (dispatch.isError || !CANVAS_REWRITABLE_READ_TOOLS.has(dispatch.name)) return content
      const session = dispatch.agent?.session ?? dispatch.exec.agent?.session
      if (session === undefined) return content
      const workspaceRoot = this.ctx.workingDirectory.get(session)
      await this.flushPendingPaths(workspaceRoot, dispatch.exec.signal)
      return await maybeRewriteOversizedReadOutput(
        this.ctx.canvas,
        workspaceRoot,
        dispatch.name,
        undefined,
        content,
        this.resolvedConfig.rewriteThresholdTokens,
        dispatch.exec.signal,
      ) ?? content
    }, { prepend: true })
  }

  /** Re-index the paths edited since the last flush in one `updatePaths` call. */
  private async flushPendingPaths(workspaceRoot: string, signal?: AbortSignal): Promise<void> {
    const pending = this.pendingPaths.get(workspaceRoot)
    if (pending === undefined) return
    this.pendingPaths.delete(workspaceRoot)
    await this.ctx.canvas.updatePaths(workspaceRoot, [...pending], signal)
  }

  /**
   * Register a non-rewritten windowed `read` on an indexed file as L4 source coverage so a
   * subsequent edit within those exact lines passes the L4 edit guard without redundant retries.
   */
  private async recordWindowedReadCoverage(
    session: Session,
    workspaceRoot: string,
    exec: ToolExecution,
    content: readonly ContentBlock[],
  ): Promise<void> {
    const paths = extractToolTargetPaths('read', exec.arguments, workspaceRoot)
    if (paths.length !== 1) return
    const relPath = paths[0] as string
    const range = extractReadLineSpan(content)
    if (range === undefined) return
    const modId = brandString<CanvasNodeId>(`mod:${relPath}`)
    const modNode = await this.ctx.canvas.getNode(workspaceRoot, modId, exec.signal)
    if (modNode === undefined) return
    const targetNode = await findInnermostCoveringNode(this.ctx.canvas, workspaceRoot, modNode, range, exec.signal)
    const snap = await this.ctx.canvas.getSnapshot(workspaceRoot, exec.signal)
    const text = content
      .map(block => (block as Extract<ContentBlock, { type: 'text' }>).text)
      .join('\n')
    const estimatedTokens = Math.max(1, Math.ceil(text.length / 4))
    this.recordUnfold(session, {
      workspaceRoot,
      result: {
        indexVersion: snap.version,
        node: targetNode.id,
        kind: targetNode.kind,
        resolvedLevel: 'source',
        text,
        estimatedTokens,
        stale: targetNode.stale,
        budgetExceeded: false,
        span: { path: relPath, startLine: range[0], endLine: range[1] },
      },
      reason: `read ${relPath}:${String(range[0])}-${String(range[1])}`,
      callId: String(exec.callId),
    })
  }

  /**
   * Start (at most one per workspace) a background refresh of stale L1/L0 summaries. The new
   * summaries reach the model at the next step's map refresh. Failures are logged, never thrown.
   */
  private scheduleSummaryRefresh(workspaceRoot: string): void {
    if (this.summaryRefreshes.has(workspaceRoot)) return
    const signal = this.lifecycle.signal
    const run = (async () => {
      await this.flushPendingPaths(workspaceRoot, signal)
      const report = await this.ctx.canvas.refreshSummaries(workspaceRoot, { signal })
      if (report.updated > 0) await this.refreshWorkspaceSnapshot(workspaceRoot, signal)
    })()
      .catch((error: unknown) => {
        if (!signal.aborted) {
          this.ctx.logger.warn(`canvas-context: background summary refresh failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      .finally(() => this.summaryRefreshes.delete(workspaceRoot))
    this.summaryRefreshes.set(workspaceRoot, run)
  }

  /**
   * Wait for the background summary refresh of `workspaceRoot`, if one is running.
   * @param workspaceRoot - workspace root as resolved by `ctx.workingDirectory`.
   */
  async whenSummariesSettled(workspaceRoot: string): Promise<void> {
    await this.summaryRefreshes.get(workspaceRoot)
  }

  /**
   * Refresh the cached prompt map for `workspaceRoot`. The cached string only changes when the
   * prompt-stable map text changes, so body-only edits keep the system prefix byte-identical.
   */
  private async refreshWorkspaceSnapshot(workspaceRoot: string, signal?: AbortSignal): Promise<void> {
    const snapshot = await this.ctx.canvas.getSnapshot(workspaceRoot, signal)
    const text = stableMapText(snapshot.mapText)
    this.mapTextCache.set(workspaceRoot, text)
    this.mapTextCache.set(snapshot.workspaceRoot, text)
  }

  private async evaluateEditGuard(exec: ToolExecution): Promise<PreToolDecision | undefined> {
    if (this.resolvedConfig.editGuardMode === 'off') return undefined
    if (!CANVAS_GUARDED_EDIT_TOOLS.has(exec.name)) return undefined
    const session = exec.agent?.session
    if (session === undefined) return undefined
    const workspaceRoot = this.ctx.workingDirectory.get(session)

    const paths = extractToolTargetPaths(exec.name, exec.arguments, workspaceRoot)
    if (paths.length === 0) return undefined
    await this.flushPendingPaths(workspaceRoot, exec.signal)

    const view = this.getView(session)
    const missing: Array<{ readonly relPath: string; readonly moduleNode: CanvasNode; readonly range?: CanvasLineRange }> = []
    for (const relPath of paths) {
      const moduleNode = await this.ctx.canvas.getNode(workspaceRoot, brandString<CanvasNodeId>(`mod:${relPath}`), exec.signal)
      if (moduleNode === undefined) continue
      const range = await locateEditLines(exec.name, exec.arguments, workspaceRoot, relPath)
      if (hasSourceCoverage(view, relPath, range)) continue
      missing.push({ relPath, moduleNode, ...(range === undefined ? {} : { range }) })
    }
    if (missing.length === 0) return undefined

    const describe = (item: (typeof missing)[number]): string => item.range === undefined
      ? item.relPath
      : `${item.relPath}:${String(item.range[0])}-${String(item.range[1])}`

    if (this.resolvedConfig.editGuardMode === 'reject') {
      return {
        kind: 'deny',
        reason: `Canvas L4 edit guard blocked ${exec.name} on indexed lines without an active source unfold: ${missing.map(describe).join(', ')}. Call canvas_unfold(node, to: "source", lines: [start, end]) first.`,
        info: {
          name: 'CanvasError',
          code: 'CANVAS_EDIT_GUARD_BLOCKED',
        },
      }
    }

    // Unfold exact line windows: an explicit `lines` window always renders at `source`, so large
    // files never hit the single-unfold token cap and the retried edit is guaranteed to be covered.
    const reason = `L4 edit guard auto-unfold before ${exec.name}`
    const unfoldedBlocks: string[] = []
    for (const item of missing) {
      const target = item.range === undefined
        ? item.moduleNode
        : await findInnermostCoveringNode(this.ctx.canvas, workspaceRoot, item.moduleNode, item.range, exec.signal)
      // Module, symbol, and segment nodes always carry a source span.
      const span = target.span as CanvasSourceSpan
      const end = item.range === undefined
        ? Math.min(span.endLine, span.startLine + GUARD_PATH_WINDOW_LINES - 1)
        : Math.min(span.endLine, item.range[1] + GUARD_CONTEXT_LINES)
      const start = item.range === undefined
        ? span.startLine
        : Math.min(Math.max(span.startLine, item.range[0] - GUARD_CONTEXT_LINES), end)
      const unfolded = await this.ctx.canvas.unfold(this.ctx.canvas.resolveUnfold({
        workspaceRoot,
        node: target.id,
        to: 'source',
        lines: [start, end],
        reason,
      }), exec.signal)
      this.recordUnfold(session, { workspaceRoot, result: unfolded, reason, callId: String(exec.callId) })
      unfoldedBlocks.push(unfolded.text)
    }

    return {
      kind: 'deny',
      reason: `Canvas L4 edit guard auto-unfolded ${missing.map(describe).join(', ')} at source resolution. Verify the exact lines below and retry ${exec.name}:\n\n${unfoldedBlocks.join('\n\n')}`,
      info: {
        name: 'CanvasError',
        code: 'CANVAS_EDIT_GUARD_AUTO_UNFOLDED',
      },
    }
  }

  /**
   * Find the live surface node currently carrying `entry`'s payload: its recorded `surfaceSeq`
   * while that node is still on the surface, else the latest `tool/result` answering its `callId`
   * (surface replacements keep the original `toolCallId`).
   */
  private resolvePayloadSeq(session: Session, entry: CanvasViewEntry): SessionSeq | undefined {
    const nodes = session.surface.nodes
    if (entry.surfaceSeq !== undefined && nodes.includes(entry.surfaceSeq)) return entry.surfaceSeq
    if (entry.callId === undefined) return undefined
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const seq = nodes[i] as SessionSeq
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
      const event = session.eventAt(seq)
      if (event?.type === 'tool/result' && String(event.data.message.toolCallId) === entry.callId) return seq
    }
    return undefined
  }

  /**
   * Replace the live surface node `seq` (from {@link resolvePayloadSeq}) with `placeholder` via
   * `compaction/prune` + `SurfaceOp.replace`.
   * @returns the outcome, or `undefined` when there is no payload node, it is not a `tool/result`,
   *   or the placeholder saves nothing.
   */
  private compactPayload(session: Session, seq: SessionSeq | undefined, placeholder: string): CompactOutcome | undefined {
    if (seq === undefined) return undefined
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') return undefined
    const original = session.deriveEventMessage(event) as ToolResultMessage
    const shadowedTokens = this.ctx.tokenMeter.estimateMessage(original)
    const replacementContent: ContentBlock[] = [{ type: 'text', text: placeholder }]
    const replacementMessage = freezeMessage<ToolResultMessage>({
      ...original,
      content: replacementContent,
    })
    const replacementTokens = this.ctx.tokenMeter.estimateMessage(replacementMessage)
    if (replacementTokens >= shadowedTokens) return undefined
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: shadowedTokens,
    })
    const replacement = session.append(
      'tool/result',
      {
        ...event.data,
        message: replacementMessage,
      },
      {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      },
    )
    return { saved: shadowedTokens - replacementTokens, replacementSeq: replacement.seq }
  }

  /** One-line stub left in model context when an entry leaves the working set, carrying its notes. */
  private mapPlaceholder(view: CanvasViewState, entry: CanvasViewEntry, why: string): string {
    const notes = view.notes.filter(note => note.node === entry.node).map(note => note.text)
    const head = `[canvas-context] ${why}: ${entry.node} [${entry.level}] folded back to the system map; re-unfold if needed.`
    return notes.length === 0 ? head : `${head} Notes: ${notes.join(' | ')}`
  }

  /**
   * Render the next coarser representation of a `source` entry (`module` skeleton for files,
   * `symbol` outline otherwise), or `undefined` when it would not be smaller or the node is gone.
   */
  private async renderCoarser(workspaceRoot: string, entry: CanvasViewEntry): Promise<CanvasUnfoldResult | undefined> {
    const to: CanvasUnfoldLevel = entry.node.startsWith('mod:') ? 'module' : 'symbol'
    try {
      const coarse = await this.ctx.canvas.unfold(this.ctx.canvas.resolveUnfold({
        workspaceRoot,
        node: entry.node,
        to,
        reason: `demote ${entry.node} to ${to}`,
      }))
      return coarse.estimatedTokens < entry.tokens ? coarse : undefined
    } catch (error: unknown) {
      // Only canvas lookup failures (a node removed since it was opened) fall back to a map eviction.
      /* v8 ignore next -- non-canvas failures are rethrown unchanged. */
      if (!(error instanceof CanvasError)) throw error
      return undefined
    }
  }

  getView(session: Session): CanvasViewState {
    if (this.projectionHandle === undefined) {
      return createEmptyCanvasViewState(this.resolvedConfig.budgetTokens)
    }
    return this.projectionHandle.stateOf(session)
  }

  recordUnfold(
    session: Session,
    input: {
      readonly workspaceRoot: string
      readonly result: CanvasUnfoldResult
      readonly reason: string
      readonly surfaceSeq?: SessionSeq
      readonly callId?: string
    },
  ): CanvasViewState {
    const current = this.getView(session)
    const previous = current.entries[input.result.node]
    if (
      this.resolvedConfig.compactSupersededOnUnfold
      && previous !== undefined
      && !isDisjointSourceWindow(previous, input.result.resolvedLevel, input.result.span)
    ) {
      this.compactPayload(
        session,
        this.resolvePayloadSeq(session, previous),
        `[canvas-context] Superseded earlier unfold of ${input.result.node} [${previous.level}] by newer unfold [${input.result.resolvedLevel}].`,
      )
    }

    const nextEntry: CanvasViewEntry = {
      node: input.result.node,
      level: input.result.resolvedLevel,
      tokens: input.result.estimatedTokens,
      pinned: previous?.pinned ?? false,
      lastAccessStep: nextStepCounter(current),
      reason: input.reason,
      ...spanFields(input.result.span),
      ...(input.surfaceSeq === undefined ? {} : { surfaceSeq: input.surfaceSeq }),
      ...(input.callId === undefined ? {} : { callId: input.callId }),
    }

    const nextEntries: Record<string, CanvasViewEntry> = {
      ...current.entries,
      [input.result.node]: nextEntry,
    }
    const nextState: CanvasViewState = {
      indexVersion: input.result.indexVersion,
      budgetTokens: current.budgetTokens,
      usedTokens: sumEntryTokens(nextEntries),
      entries: nextEntries,
      focus: updateFocusList(current.focus, input.result.node, this.resolvedConfig.maxFocusHistory),
      notes: current.notes,
    }

    session.append('canvas/snapshot', {
      action: 'unfold',
      target: input.result.node,
      state: nextState,
    })
    return nextState
  }

  async fold(
    session: Session,
    input: {
      readonly workspaceRoot: string
      readonly node: CanvasNodeId
      readonly to?: CanvasUnfoldLevel
      readonly note?: string
      readonly author?: 'agent' | 'user'
    },
  ): Promise<CanvasFoldResult> {
    const current = this.getView(session)
    const existing = current.entries[input.node]
    const replacedSeqs: SessionSeq[] = []
    let reclaimedTokens = 0

    if (input.note !== undefined && input.note.trim().length > 0) {
      this.addNote(session, {
        node: input.node,
        text: input.note.trim(),
        author: input.author ?? 'agent',
      })
    }

    const refreshed = this.getView(session)
    const entryMap = new Map<string, CanvasViewEntry>(Object.entries(refreshed.entries))

    if (existing !== undefined) {
      const coarser = input.to === undefined
        ? undefined
        : await this.ctx.canvas.unfold(this.ctx.canvas.resolveUnfold({
          workspaceRoot: input.workspaceRoot,
          node: input.node,
          to: input.to,
          reason: `fold ${input.node} to ${input.to}`,
        }))

      // The placeholder carries what the view now claims the model holds: the coarser rendering,
      // or a stub with the node's notes when folding back to the map.
      const payloadSeq = this.resolvePayloadSeq(session, existing)
      const placeholder = coarser === undefined
        ? this.mapPlaceholder(refreshed, existing, 'Folded')
        : `[canvas-context] Folded ${input.node} [${existing.level} -> ${coarser.resolvedLevel}]:\n${coarser.text}`
      const outcome = this.compactPayload(session, payloadSeq, placeholder)
      if (outcome !== undefined) {
        replacedSeqs.push(payloadSeq as SessionSeq)
        reclaimedTokens += outcome.saved
      }

      if (coarser === undefined) {
        entryMap.delete(input.node)
        if (reclaimedTokens === 0) reclaimedTokens = existing.tokens
      } else {
        entryMap.set(input.node, {
          node: input.node,
          level: coarser.resolvedLevel,
          tokens: coarser.estimatedTokens,
          pinned: existing.pinned,
          lastAccessStep: nextStepCounter(refreshed),
          reason: `folded to ${coarser.resolvedLevel}`,
          ...spanFields(coarser.span),
          ...carrierFields(existing, outcome),
        })
        if (reclaimedTokens === 0) {
          reclaimedTokens = Math.max(0, existing.tokens - coarser.estimatedTokens)
        }
      }
    }

    const nextEntries: Record<string, CanvasViewEntry> = Object.fromEntries(entryMap)

    const nextState: CanvasViewState = {
      indexVersion: refreshed.indexVersion,
      budgetTokens: refreshed.budgetTokens,
      usedTokens: sumEntryTokens(nextEntries),
      entries: nextEntries,
      focus: input.to === undefined ? refreshed.focus.filter(id => id !== input.node) : refreshed.focus,
      notes: refreshed.notes,
    }

    session.append('canvas/snapshot', {
      action: 'fold',
      target: input.node,
      state: nextState,
    })

    return {
      state: nextState,
      replacedSeqs,
      reclaimedTokens,
    }
  }

  setPinned(session: Session, node: CanvasNodeId, pinned: boolean): CanvasViewState {
    const current = this.getView(session)
    const existing = current.entries[node]
    if (existing === undefined) {
      throw new CanvasError(`cannot ${pinned ? 'pin' : 'unpin'} node "${node}" because it is not open in canvasView`, 'CANVAS_NODE_NOT_FOUND')
    }
    const nextEntries: Record<string, CanvasViewEntry> = {
      ...current.entries,
      [node]: { ...existing, pinned },
    }
    const nextState: CanvasViewState = {
      ...current,
      entries: nextEntries,
    }
    session.append('canvas/snapshot', {
      action: pinned ? 'pin' : 'unpin',
      target: node,
      state: nextState,
    })
    return nextState
  }

  addNote(
    session: Session,
    input: {
      readonly node?: CanvasNodeId
      readonly text: string
      readonly author: 'agent' | 'user'
    },
  ): CanvasViewState {
    const text = input.text.trim()
    if (text.length === 0) {
      throw new CanvasError('canvas note text must not be empty', 'CANVAS_INVALID_ARGUMENT')
    }
    session.append('canvas/note', {
      text,
      author: input.author,
      ...(input.node === undefined ? {} : { node: input.node }),
    })
    return this.getView(session)
  }

  formatView(session: Session): string {
    return formatCanvasView(this.getView(session))
  }

  async enforceBudget(session: Session, workspaceRoot: string): Promise<CanvasEvictionResult> {
    const current = this.getView(session)
    const triggerTokens = Math.floor(current.budgetTokens * this.resolvedConfig.evictHighWatermark)
    const targetTokens = Math.floor(current.budgetTokens * this.resolvedConfig.evictLowWatermark)
    if (current.usedTokens <= triggerTokens) {
      return { state: current, evicted: [] }
    }
    const emergencyTokens = Math.ceil(current.budgetTokens * 1.5)
    if (
      this.resolvedConfig.evictCooldownSteps > 0
      && current.usedTokens <= emergencyTokens
      && stepsSinceLastEvict(session) < this.resolvedConfig.evictCooldownSteps
    ) {
      return { state: current, evicted: [] }
    }

    // One multi-source search from the active focus instead of one search per (root, entry) pair.
    // Unreachable entries come back as `Infinity`; the planner ranks only finite hops by proximity.
    const unpinned = Object.values(current.entries).filter(entry => !entry.pinned).map(entry => entry.node)
    const distances = await this.ctx.canvas.distancesFrom(workspaceRoot, current.focus.slice(0, 3), unpinned, 6)

    const protectedTerms = extractNoteProtectedTerms(current)
    const evicted: CanvasEvictionEntry[] = []
    let working = current
    // The planner estimates demoted sizes; real coarser renderings can be larger, so re-plan on the
    // actual state (already below the trigger, so only down to the target) for a bounded number of passes.
    for (let pass = 0; pass < 3; pass += 1) {
      const planned = planBudgetEvictions(working, distances, protectedTerms, {
        triggerTokens: pass === 0 ? triggerTokens : targetTokens,
        targetTokens,
      })
      if (planned.length === 0) break
      working = await this.applyEvictions(session, workspaceRoot, working, planned, evicted)
    }
    if (evicted.length === 0) {
      return { state: current, evicted: [] }
    }
    const nextState = working

    session.append('canvas/snapshot', {
      action: 'evict',
      state: nextState,
    })

    const notice = formatEvictionNotice(evicted) as string
    return {
      state: nextState,
      evicted,
      notice,
    }
  }

  /**
   * Apply one planned demotion pass to `view`: demote each entry in model context and in the
   * working set, appending applied demotions to `evicted`.
   * @returns the working-set state after this pass (not yet appended to the Session).
   */
  private async applyEvictions(
    session: Session,
    workspaceRoot: string,
    view: CanvasViewState,
    planned: readonly PlannedEviction[],
    evicted: CanvasEvictionEntry[],
  ): Promise<CanvasViewState> {
    const entryMap = new Map<string, CanvasViewEntry>(Object.entries(view.entries))
    const toMap = new Set<CanvasNodeId>()

    for (const item of planned) {
      const entry = item.entry
      const payloadSeq = this.resolvePayloadSeq(session, entry)
      const coarse = item.nextLevel === 'map' ? undefined : await this.renderCoarser(workspaceRoot, entry)

      if (coarse === undefined) {
        this.compactPayload(session, payloadSeq, this.mapPlaceholder(view, entry, `Soft-evicted (${item.reason})`))
        entryMap.delete(entry.node)
        toMap.add(entry.node)
        evicted.push({ node: entry.node, fromLevel: entry.level, toLevel: 'map', freedTokens: entry.tokens, reason: item.reason })
      } else {
        // Demote in model context too: the placeholder holds the coarser rendering the view now counts.
        const outcome = this.compactPayload(
          session,
          payloadSeq,
          `[canvas-context] Soft-evicted ${entry.node} (${entry.level} -> ${coarse.resolvedLevel}; ${item.reason}). Re-unfold source if needed.\n${coarse.text}`,
        )
        entryMap.set(entry.node, {
          ...withoutCarrierAndSpan(entry),
          level: coarse.resolvedLevel,
          tokens: coarse.estimatedTokens,
          reason: `soft-evicted from ${entry.level} (${item.reason})`,
          ...spanFields(coarse.span),
          ...carrierFields(entry, outcome),
        })
        evicted.push({
          node: entry.node,
          fromLevel: entry.level,
          toLevel: coarse.resolvedLevel,
          freedTokens: entry.tokens - coarse.estimatedTokens,
          reason: item.reason,
        })
      }
    }

    const nextEntries: Record<string, CanvasViewEntry> = Object.fromEntries(entryMap)
    return {
      indexVersion: view.indexVersion,
      budgetTokens: view.budgetTokens,
      usedTokens: sumEntryTokens(nextEntries),
      entries: nextEntries,
      focus: view.focus.filter(id => !toMap.has(id)),
      notes: view.notes,
    }
  }

  exportTrajectory(session: Session, editedFiles?: readonly string[]): CanvasTrajectory {
    return extractCanvasTrajectory(session, this.resolvedConfig.budgetTokens, editedFiles)
  }
}

export default CanvasContextServiceImpl
