/**
 * Runtime multi-resolution code canvas context controller (`@deepseek-ai/dsh-canvas-context`).
 *
 * Implements `ctx.canvasContext`, registers the `canvasView` Session projection over zero-intrusion
 * `plugin:canvas/*` records, updates `<canvas-map>` via the `'system-prompt/assemble'` waterfall
 * on `systemPrompt.context` (preserving `systemMessageCount = 1` forever), tracks Personalized
 * PageRank (PPR) soft attention across native reads/edits/shell traces, syncs `pwsh`/disk changes
 * with zero step lag, and performs KV-cache-preserving Epoch multi-resolution coarsening.
 *
 * @module @deepseek-ai/dsh-canvas-context
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  CANVAS_NOTE_RECORD,
  CANVAS_SNAPSHOT_RECORD,
  CanvasError,
  type CanvasContextService,
  type CanvasEvictionEntry,
  type CanvasEvictionResult,
  type CanvasFocusResult,
  type CanvasFoldResult,
  type CanvasNodeId,
  type CanvasSnapshotEvent,
  type CanvasSourceSpan,
  type CanvasTrajectory,
  type CanvasUnfoldLevel,
  type CanvasUnfoldResult,
  type CanvasViewEntry,
  type CanvasViewState,
} from '@deepseek-ai/dsh-canvas'
import type {} from '@deepseek-ai/dsh-compaction'
import {
  createUserMessage,
  freezeMessage,
  type ContentBlock,
  type ContextFormed,
  type ToolResultMessage,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, pluginRecordOf, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace-changes/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import type { PostToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import z from '@deepseek-ai/schemastery'
import { collectSessionAttentionSeeds, type PendingAttentionMessage } from './attention.ts'
import {
  TurnCodingCheckTracker,
  type CodingCheckReceipt,
} from './coding-checks.ts'
import {
  CANVAS_MUTATING_FILE_TOOLS,
  CANVAS_SEARCH_TOOLS,
  CANVAS_SHELL_EXEC_TOOLS,
  extractReadLineSpan,
  extractToolTargetPaths,
  findInnermostCoveringNode,
  maybeRewriteOversizedReadOutput,
} from './guards.ts'
import {
  resolveModelProfile,
  type ModelProfileMode,
  type ModelProfileResolution,
} from './model-profile.ts'
import {
  createCanvasViewProjectionDefinition,
  createEmptyCanvasViewState,
  sumEntryTokens,
} from './projection.ts'
import { runWithProgressWatchdog } from './progress-watchdog.ts'
import {
  EditRecoveryRuleStore,
  extractRecoveryObservations,
  recognizeEditFailure,
} from './recovery-rules.ts'
import { computeAdaptiveEpochTrigger } from './replay-optimizer.ts'
import {
  coarsenReadToolText,
  coarsenSearchToolText,
  coarsenShellToolText,
  formatCanvasView,
  formatEvictionNotice,
  planBudgetEvictions,
  selectAmortizedSurfaceCut,
  stableMapText,
  type AmortizedSurfaceCandidate,
} from './scheduler.ts'
import {
  advanceTrajectoryAccumulator,
  buildCanvasTrajectory,
  collectSourcePathsFromNodeId,
  createTrajectoryAccumulator,
  type CanvasTrajectoryAccumulator,
} from './trajectory.ts'

export type { CanvasViewProjectionDefinition } from './projection.ts'
export type { BudgetEvictionLimits, PlannedEviction } from './scheduler.ts'
export type { CanvasLineRange } from './guards.ts'
export {
  COMMAND_PASSED_PREFIX,
  TurnCodingCheckTracker,
  evaluateSessionCodingChecks,
  extractRequestedChecks,
  formatCodingCheckReminder,
  isSafeReadonlyShellCommand,
  isStandardCheckCommand,
  parseShellExitCode,
  type CodingCheckReceipt,
  type CodingCheckStatus,
} from './coding-checks.ts'
export {
  DEFAULT_BASELINE_POLICY,
  DEFAULT_CANDIDATE_POLICIES,
  computeAdaptiveEpochTrigger,
  evaluateCandidatePolicies,
  replayCaseFromTrajectory,
  replayPolicyOnCase,
  type CanvasEpochPolicy,
  type PolicyComparison,
  type PolicyPromotionVerdict,
  type ReplayCase,
  type ReplayMetrics,
  type ReplayStepEvent,
} from './replay-optimizer.ts'
export {
  EditRecoveryRuleStore,
  extractRecoveryObservations,
  recognizeEditFailure,
  type EditFailureClass,
  type RecoveryObservation,
  type RecoveryRoute,
  type RecoveryRuleEvaluation,
  type RecoveryRuleStatus,
} from './recovery-rules.ts'
export {
  SMALL_MODEL_THRESHOLD_B,
  compactJsonSchema,
  compactToolDescription,
  hasSmallModelHint,
  inferModelParameterCountB,
  resolveModelProfile,
  type ModelProfileMode,
  type ModelProfileOptions,
  type ModelProfileResolution,
} from './model-profile.ts'
export {
  ProgressWatchdog,
  hasSemanticJsonProgress,
  runWithProgressWatchdog,
  type JsonProgressState,
  type ProgressWatchdogOptions,
} from './progress-watchdog.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Human co-pilot or Epoch runtime-context notice attribution; readers preserve the content without this producer.
     * @persistenceAttribution
     */
    'canvas-steering': { kind: 'canvas-steering' } & ContextFormed
  }
}

/** Deployment configuration for `@deepseek-ai/dsh-canvas-context`. */
export interface Config {
  /** Soft working-set reference budget in tokens (triggers immediately only if `< epochTriggerTokens`). Defaults to `64000`. */
  budgetTokens?: number
  /** Total Session token watermark triggering one synchronized Epoch multi-resolution coarsening pass. Defaults to `80000`. */
  epochTriggerTokens?: number
  /** Fraction of `budgetTokens` above which working-set demotion qualifies. Defaults to `0.9`. */
  evictHighWatermark?: number
  /** Fraction of `budgetTokens` targeted after one coarsening sweep. Defaults to `0.55`. */
  evictLowWatermark?: number
  /** Minimum completed model steps (`step/end`) between two Epoch sweeps to preserve KV-cache prefixes. Defaults to `10`. */
  evictCooldownSteps?: number
  /** Number of recent `step/start` batches whose `tool/result` nodes stay untouched during an Epoch sweep. Defaults to `2`. */
  retainRecentSteps?: number
  /** Optional token ceiling above which unwindowed `read`/`grep` outputs summarize to L2 skeletons. Defaults to `0`. */
  rewriteThresholdTokens?: number
  /** Maximum number of recent focus node identifiers retained in `CanvasViewState.focus`. Defaults to `8`. */
  maxFocusHistory?: number
  /** Whether to contribute the `<canvas-map>` runtime context via `'system-prompt/assemble'`. Defaults to `true`. */
  enableSystemMap?: boolean
  /** Whether to synthesize stale L1/L0 ETM summaries in the background when the agent goes idle. Defaults to `true`. */
  refreshSummariesWhenIdle?: boolean
  /** Optional model context window size in tokens for adaptive `epochTriggerTokens` scaling. */
  contextWindowTokens?: number
  /** PPR attention floor (`[0, 1]`) above which hot nodes resist coarsening. Defaults to `0.65`. */
  hotAttentionFloor?: number
  /** Prefix KV-cache invalidation amortization factor (`(0, 1]`). Defaults to `0.08`. */
  cutAmortizationFactor?: number
  /** Small-model profile selection (`'auto'`, `'small'`, or `'standard'`). Defaults to `'auto'`. */
  modelProfile?: ModelProfileMode
  /** Optional explicit model parameter count in billions (overrides model-id inference). */
  modelParameterCountB?: number
  /** Semantic progress timeout in milliseconds for background summary refresh. Defaults to `60000`. */
  summaryRefreshTimeoutMs?: number
  /** Whether to track turn-scoped post-edit verification receipts and emit advisory reminders. Defaults to `true`. */
  enableCodingChecks?: boolean
  /** Whether to collect typed edit-recovery observations and emit active recovery hints. Defaults to `true`. */
  enableRecoveryRules?: boolean
}

interface ResolvedContextConfig {
  readonly budgetTokens: number
  readonly epochTriggerTokens: number
  readonly evictHighWatermark: number
  readonly evictLowWatermark: number
  readonly evictCooldownSteps: number
  readonly retainRecentSteps: number
  readonly rewriteThresholdTokens: number
  readonly maxFocusHistory: number
  readonly enableSystemMap: boolean
  readonly refreshSummariesWhenIdle: boolean
  readonly contextWindowTokens?: number
  readonly hotAttentionFloor: number
  readonly cutAmortizationFactor: number
  readonly modelProfile: ModelProfileMode
  readonly modelParameterCountB?: number
  readonly summaryRefreshTimeoutMs: number
  readonly enableCodingChecks: boolean
  readonly enableRecoveryRules: boolean
}

const VALID_MODEL_PROFILES: ReadonlySet<ModelProfileMode> = new Set(['auto', 'small', 'standard'])

function assertIntAtLeast(field: string, value: number, min = 1): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CanvasError(`canvas-context: ${field} must be an integer >= ${String(min)}`, 'CANVAS_INVALID_ARGUMENT')
  }
}

function resolveContextConfig(config: Config): ResolvedContextConfig {
  const budgetTokens = config.budgetTokens ?? 64_000
  const epochTriggerTokens = config.epochTriggerTokens ?? 80_000
  const evictHighWatermark = config.evictHighWatermark ?? 0.9
  const evictLowWatermark = config.evictLowWatermark ?? 0.55
  const evictCooldownSteps = config.evictCooldownSteps ?? 10
  const retainRecentSteps = config.retainRecentSteps ?? 2
  const rewriteThresholdTokens = config.rewriteThresholdTokens ?? 0
  const maxFocusHistory = config.maxFocusHistory ?? 8
  const enableSystemMap = config.enableSystemMap ?? true
  const refreshSummariesWhenIdle = config.refreshSummariesWhenIdle ?? true
  const hotAttentionFloor = config.hotAttentionFloor ?? 0.65
  const cutAmortizationFactor = config.cutAmortizationFactor ?? 0.08
  const modelProfile: ModelProfileMode = config.modelProfile ?? 'auto'
  const summaryRefreshTimeoutMs = config.summaryRefreshTimeoutMs ?? 60_000
  const enableCodingChecks = config.enableCodingChecks ?? true
  const enableRecoveryRules = config.enableRecoveryRules ?? true

  assertIntAtLeast('budgetTokens', budgetTokens, 1)
  assertIntAtLeast('epochTriggerTokens', epochTriggerTokens, 1)
  assertIntAtLeast('maxFocusHistory', maxFocusHistory, 1)
  assertIntAtLeast('rewriteThresholdTokens', rewriteThresholdTokens, 0)
  assertIntAtLeast('evictCooldownSteps', evictCooldownSteps, 0)
  assertIntAtLeast('retainRecentSteps', retainRecentSteps, 0)
  assertIntAtLeast('summaryRefreshTimeoutMs', summaryRefreshTimeoutMs, 100)
  if (config.contextWindowTokens !== undefined) {
    assertIntAtLeast('contextWindowTokens', config.contextWindowTokens, 4096)
  }
  if (config.modelParameterCountB !== undefined && (!Number.isFinite(config.modelParameterCountB) || config.modelParameterCountB <= 0)) {
    throw new CanvasError('canvas-context: modelParameterCountB must be a positive finite number', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isFinite(hotAttentionFloor) || hotAttentionFloor < 0 || hotAttentionFloor > 1) {
    throw new CanvasError('canvas-context: hotAttentionFloor must be in [0, 1]', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isFinite(cutAmortizationFactor) || cutAmortizationFactor <= 0 || cutAmortizationFactor > 1) {
    throw new CanvasError('canvas-context: cutAmortizationFactor must be in (0, 1]', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!VALID_MODEL_PROFILES.has(modelProfile)) {
    throw new CanvasError(`canvas-context: unsupported modelProfile "${modelProfile}"`, 'CANVAS_INVALID_ARGUMENT')
  }
  if (!(evictLowWatermark > 0 && evictLowWatermark <= evictHighWatermark && evictHighWatermark <= 1)) {
    throw new CanvasError(
      'canvas-context: watermarks must satisfy 0 < evictLowWatermark <= evictHighWatermark <= 1',
      'CANVAS_INVALID_ARGUMENT',
    )
  }

  return {
    budgetTokens,
    epochTriggerTokens,
    evictHighWatermark,
    evictLowWatermark,
    evictCooldownSteps,
    retainRecentSteps,
    rewriteThresholdTokens,
    maxFocusHistory,
    enableSystemMap,
    refreshSummariesWhenIdle,
    ...(config.contextWindowTokens === undefined ? {} : { contextWindowTokens: config.contextWindowTokens }),
    hotAttentionFloor,
    cutAmortizationFactor,
    modelProfile,
    ...(config.modelParameterCountB === undefined ? {} : { modelParameterCountB: config.modelParameterCountB }),
    summaryRefreshTimeoutMs,
    enableCodingChecks,
    enableRecoveryRules,
  }
}

function updateFocusList(
  current: readonly CanvasNodeId[],
  nextNodes: readonly CanvasNodeId[],
  maxFocusHistory: number,
): readonly CanvasNodeId[] {
  const deduped: CanvasNodeId[] = []
  for (const id of [...nextNodes, ...current]) {
    if (!deduped.includes(id)) deduped.push(id)
    if (deduped.length >= maxFocusHistory) break
  }
  return deduped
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

interface CompactOutcome {
  readonly saved: number
  readonly replacementSeq: SessionSeq
}

function spanFields(span: CanvasSourceSpan | undefined): { readonly span?: CanvasSourceSpan } {
  return span === undefined ? {} : { span }
}

function omitCanvasEntry(
  entries: Readonly<Record<string, CanvasViewEntry>>,
  key: string,
): Record<string, CanvasViewEntry> {
  return Object.fromEntries(Object.entries(entries).filter(([k]) => k !== key))
}

function stepsSinceLastEvict(session: Session): number {
  let steps = 0
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(seq as SessionSeq) as SessionEvent
    const record = pluginRecordOf(event)
    if (record?.type === CANVAS_SNAPSHOT_RECORD) {
      const action = (record.data as { readonly action?: string }).action
      if (action === 'evict' || action === 'epoch') return steps
    }
    if (event.type === 'step/end') steps += 1
  }
  return Number.POSITIVE_INFINITY
}

function protectedRecentCutoffSeq(session: Session, retainRecentSteps: number): number {
  if (retainRecentSteps <= 0) return Number.POSITIVE_INFINITY
  let seenSteps = 0
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Bounded tail scan for recent step boundary.
    const event = session.eventAt(seq as SessionSeq) as SessionEvent
    if (event.type === 'step/start') {
      seenSteps += 1
      if (seenSteps >= retainRecentSteps) return seq
    }
  }
  return 0
}

interface SessionMapCacheEntry {
  readonly text: string
  readonly blocks: ReadonlySet<string>
  readonly totalBlocks: number
  readonly pinnedBlocks: ReadonlySet<string>
}

function extractBlockIdSet(mapText: string): Set<string> {
  const ids = new Set<string>()
  for (const m of mapText.matchAll(/^\s*(?:~stale\s+)?\[(blk:[^\]]+)\]/gmu)) {
    ids.add(m[1] as string)
  }
  return ids
}

function extractHeaderTotalBlocks(mapText: string, fallbackCount: number): number {
  const match = /^<canvas-map\b[^>]*\bblocks=(\d+)/u.exec(mapText)
  return match?.[1] === undefined ? fallbackCount : Number.parseInt(match[1], 10)
}

function extractPinnedBlockSet(view: CanvasViewState): Set<string> {
  const pins = new Set<string>()
  for (const entry of Object.values(view.entries)) {
    if (entry.pinned && entry.node.startsWith('blk:')) pins.add(entry.node)
  }
  return pins
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const x of a) {
    if (!b.has(x)) return false
  }
  return true
}

function isRuntimeContextMessage(msg: UserMessage): boolean {
  return (msg.source as { readonly kind: string }).kind === 'runtime-context'
}

function textOfBlocks(blocks: readonly ContentBlock[]): string {
  if (blocks.length === 1 && blocks[0]?.type === 'text') return blocks[0].text
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
}

function pendingPromptDigest(messages: readonly PendingAttentionMessage[] | undefined): string {
  if (messages === undefined || messages.length === 0) return ''
  return messages
    .filter(m => m.source.kind === 'user')
    .map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
    .join('\0')
}

function extractCanvasMapSectionText(msg: UserMessage): string | undefined {
  const src = msg.source as {
    readonly kind: string
    readonly form?: string
    readonly sections?: ReadonlyArray<{ readonly name: string; readonly text: string }>
  }
  if (src.form === 'snapshot' && src.sections !== undefined) {
    const mapSection = src.sections.find(s => s.name === 'canvas:map')
    if (mapSection !== undefined && mapSection.text.includes('<canvas-map')) {
      return mapSection.text
    }
  }
  const raw = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  return /<canvas-map\b[\s\S]*?<\/canvas-map>/u.exec(raw)?.[0]
}

function seedSessionMapCacheFromHistory(session: Session, view: CanvasViewState): SessionMapCacheEntry | undefined {
  const nodes = session.surface.nodes
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Restore retained `<canvas-map>` across `--session-id` resumes.
    const ev = session.eventAt(nodes[i] as SessionSeq)
    if (ev?.type !== 'user/message' || !isRuntimeContextMessage(ev.data)) continue
    const text = extractCanvasMapSectionText(ev.data)
    if (text === undefined) return undefined
    const blocks = extractBlockIdSet(text)
    return {
      text,
      blocks,
      totalBlocks: extractHeaderTotalBlocks(text, blocks.size),
      pinnedBlocks: extractPinnedBlockSet(view),
    }
  }
  return undefined
}

function resolveSessionFallbackRoute(agent: Agent): { readonly provider: string; readonly model: string } | undefined {
  const sel = agent.model.current()
  if (sel !== undefined && sel.provider.length > 0 && sel.model.length > 0) {
    return { provider: sel.provider, model: sel.model }
  }
  const header = agent.session.requestHeader()?.config
  if (header !== undefined && header.provider.length > 0 && header.model.length > 0) {
    return { provider: header.provider, model: header.model }
  }
  const opts = agent.options
  if (opts.provider !== undefined && opts.provider.length > 0 && opts.model !== undefined && opts.model.length > 0) {
    return { provider: opts.provider, model: opts.model }
  }
  return undefined
}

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
 * Concrete `ctx.canvasContext` service managing per-Session canvas attention, zero-lag
 * `'system-prompt/assemble'` `<canvas-map>` context snapshots, `pwsh`/disk incremental sync,
 * and KV-cache-preserving Epoch multi-resolution compaction.
 */
export class CanvasContextServiceImpl implements CanvasContextService {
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
    budgetTokens: z.number().step(1).min(200).default(64_000),
    epochTriggerTokens: z.number().step(1).min(500).default(80_000),
    evictHighWatermark: z.number().min(0.05).max(1).default(0.9),
    evictLowWatermark: z.number().min(0.05).max(1).default(0.55),
    evictCooldownSteps: z.number().step(1).min(0).default(10),
    retainRecentSteps: z.number().step(1).min(0).default(2),
    rewriteThresholdTokens: z.number().step(1).min(0).default(0),
    maxFocusHistory: z.number().step(1).min(1).max(32).default(8),
    enableSystemMap: z.boolean().default(true),
    refreshSummariesWhenIdle: z.boolean().default(true),
    contextWindowTokens: z.number().step(1).min(4096),
    hotAttentionFloor: z.number().min(0).max(1).default(0.65),
    cutAmortizationFactor: z.number().min(0.01).max(1).default(0.08),
    modelProfile: z.union([z.const('auto'), z.const('small'), z.const('standard')]).default('auto'),
    modelParameterCountB: z.number().min(0.1),
    summaryRefreshTimeoutMs: z.number().step(1).min(100).default(60_000),
    enableCodingChecks: z.boolean().default(true),
    enableRecoveryRules: z.boolean().default(true),
  })

  private readonly resolvedConfig: ResolvedContextConfig
  /** Hysteresis-stabilized `<canvas-map>` text per Session so `<system-reminder>` only emits on real topology/turn transitions. */
  private readonly sessionMapCache = new WeakMap<Session, SessionMapCacheEntry>()
  /** Latest workspace-level map fallback for non-session assemblies. */
  private readonly workspaceMapCache = new Map<string, string>()
  /** Last `(session.seq, pendingPromptDigest)` key at which PPR soft attention was computed. */
  private readonly lastAttentionKey = new WeakMap<Session, string>()
  /** Incoming user messages spliced into the Session inbox prior to `systemPrompt.assemble` on turn start. */
  private readonly pendingTurnPrompts = new WeakMap<Session, readonly PendingAttentionMessage[]>()
  /** Sessions whose `<canvas-map>` has already incorporated at least one live user prompt. */
  private readonly promptSeededSessions = new WeakSet<Session>()
  private projectionHandle: ProjectionHandle<CanvasViewState> | undefined
  /** Specific paths mutated by file tools (`edit`, `write`, `apply_patch`) since last flush. */
  private readonly pendingPaths = new Map<string, Set<string>>()
  /** Workspaces where `pwsh`/`bash`/`run_code` or `workspace/changes` ran since last incremental scan. */
  private readonly dirtyWorkspaces = new Set<string>()
  /** In-flight background summary refresh per workspace root. */
  private readonly summaryRefreshes = new Map<string, Promise<void>>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly trajectoryCache = new WeakMap<Session, CanvasTrajectoryAccumulator>()
  private readonly checkTrackers = new WeakMap<Session, TurnCodingCheckTracker>()
  private readonly recoveryRules = new EditRecoveryRuleStore()
  private readonly lifecycle = new AbortController()

  constructor(private readonly ctx: Context, config: Config = {}) {
    this.resolvedConfig = resolveContextConfig(config)
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise)
    return promise.finally(() => {
      this.inFlight.delete(promise)
    })
  }

  protected async [Service.init](): Promise<void> {
    const projectionHandle = await this.ctx.sessionProjections.register(
      createCanvasViewProjectionDefinition(this.resolvedConfig.budgetTokens),
    )
    this.projectionHandle = projectionHandle

    this.ctx.effect(function* (this: CanvasContextServiceImpl) {
      const releaseCanvas = this.ctx.canvas.retainConsumer()
      yield async () => {
        this.lifecycle.abort()
        await Promise.allSettled([...this.summaryRefreshes.values(), ...this.inFlight])
        this.workspaceMapCache.clear()
        this.pendingPaths.clear()
        this.dirtyWorkspaces.clear()
        this.projectionHandle = undefined
        await projectionHandle.dispose()
        releaseCanvas()
      }

      if (this.resolvedConfig.enableSystemMap) {
        // Register on `systemPrompt.context` (NEVER `systemPrompt.section`) so the root `system/message`
        // prefix stays 100% static (`systemMessageCount = 1`) across the entire Session!
        yield this.ctx.systemPrompt.context({
          name: 'canvas:map',
          order: 150,
          interpolate: false,
          text: (context) => {
            const session = context.session
            if (session === undefined) return ''
            return this.sessionMapCache.get(session)?.text
              ?? this.workspaceMapCache.get(this.ctx.workingDirectory.get(session))
              ?? ''
          },
        })

        // Async presentation waterfall runs BEFORE `renderContextSections` in `agent-loop`, eliminating
        // the 1-step lag on first turn and after `pwsh`/file edits!
        yield this.ctx.on('system-prompt/assemble', (assembly, context, next) => this.trackOp((async () => {
          const session = context.session
          if (session !== undefined) {
            const text = await this.prepareSessionMap(session, context.signal)
            for (const entry of assembly.contexts) {
              if (entry.name === 'canvas:map') entry.text = text
            }
          }
          return next()
        })()))
      }

      yield this.ctx.on('agent/created', ({ agent, signal }) => this.trackOp(
        this.prepareSessionMap(agent.session, signal).then(() => undefined),
      ))

      // Track disk changes and incoming turn-start inbox prompts before `systemPrompt.assemble` runs.
      yield this.ctx.on('session/event', (session, event) => {
        if (event.type === 'workspace/changes') {
          this.dirtyWorkspaces.add(this.ctx.workingDirectory.get(session))
        } else if (event.type === 'agent/inbox/spliced') {
          const insertedUsers = event.data.inserted.filter(m => m.source.kind === 'user')
          if (insertedUsers.length > 0) {
            this.pendingTurnPrompts.set(session, insertedUsers)
          }
        } else if (event.type === 'user/message' && event.data.source.kind === 'user') {
          this.pendingTurnPrompts.delete(session)
        }
      })

      if (this.resolvedConfig.refreshSummariesWhenIdle || this.resolvedConfig.enableRecoveryRules) {
        yield this.ctx.on('agent/status', ({ agent, status }) => {
          if (status !== 'idle') return
          if (this.resolvedConfig.enableRecoveryRules) {
            const observations = extractRecoveryObservations(agent.session)
            if (observations.length > 0) {
              this.recoveryRules.recordObservations(String(agent.session.id), observations)
            }
          }
          if (this.resolvedConfig.refreshSummariesWhenIdle) {
            this.scheduleSummaryRefresh(
              this.ctx.workingDirectory.get(agent.session),
              resolveSessionFallbackRoute(agent),
            )
          }
        })
      }

      yield this.ctx.on('agent/pre-step', (payload, next) => this.trackOp((async () => {
        const session = payload.agent.session
        const workspaceRoot = this.ctx.workingDirectory.get(session)
        await this.syncWorkspaceChanges(workspaceRoot, payload.signal)
        const userMessages = payload.messages.filter(m => m.source.kind === 'user')
        const hasIncomingPrompt = userMessages.length > 0
        if (hasIncomingPrompt) {
          if (this.resolvedConfig.enableCodingChecks) {
            const promptText = userMessages
              .map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
              .join('\n')
            this.getOrCreateCheckTracker(session).beginTurn(promptText)
          }
          await this.prepareSessionMap(session, payload.signal, true, payload.messages)
        } else if (this.lastAttentionKey.get(session) !== `${String(session.seq)}:`) {
          await this.computeAndCommitAttention(session, workspaceRoot, payload.signal)
        }
        await this.enforceBudget(session, workspaceRoot, payload.signal)
        const decision = await next()
        if (decision.kind === 'enter' && this.resolvedConfig.enableCodingChecks) {
          const reminder = this.checkTrackers.get(session)?.consumeAdvisoryReminder()
          if (reminder !== undefined) {
            return {
              ...decision,
              messages: [
                ...decision.messages,
                createUserMessage({
                  source: { kind: 'canvas-steering', form: 'notice', summary: 'Verification check reminder' },
                  content: [{ type: 'text', text: reminder }],
                }),
              ],
            }
          }
        }
        return decision
      })()), { prepend: true })

      // NOTE: Blocking `tools/pre-execute` `EditGuard` is abolished (`0%` retry tax).
      yield this.ctx.on('tools/post-execute', (exec, result, next): Promise<PostToolDecision> => this.trackOp((async () => {
        const decision = await next()
        if (decision.kind !== 'accept') return decision

        const session = exec.agent?.session
        if (session === undefined) return decision
        const workspaceRoot = this.ctx.workingDirectory.get(session)
        const effectiveContent = decision.content ?? result.content

        if (this.resolvedConfig.enableCodingChecks) {
          this.checkTrackers.get(session)?.observeToolResult(
            exec.name,
            exec.arguments,
            result.isError,
            effectiveContent,
            String(exec.callId),
          )
        }

        if (result.isError && this.resolvedConfig.enableRecoveryRules) {
          const failureClass = recognizeEditFailure(exec.name, true, textOfBlocks(effectiveContent))
          const advice = failureClass === undefined ? undefined : this.recoveryRules.adviceFor(failureClass)
          if (advice !== undefined) {
            const hintMsg = createUserMessage({
              source: { kind: 'canvas-steering', form: 'notice', summary: 'Edit recovery advice' },
              content: [{ type: 'text', text: `<canvas-recovery-hint>\n${advice}\n</canvas-recovery-hint>` }],
            })
            return {
              ...decision,
              additionalContexts: [...(decision.additionalContexts ?? []), hintMsg],
            }
          }
        }

        if (CANVAS_SHELL_EXEC_TOOLS.has(exec.name)) {
          // `pwsh`/`bash`/`run_code` may generate or modify files on disk; sync incrementally before next step!
          this.dirtyWorkspaces.add(workspaceRoot)
          return decision
        }

        if (!result.isError && CANVAS_MUTATING_FILE_TOOLS.has(exec.name)) {
          const changed = extractToolTargetPaths(exec.name, exec.arguments, workspaceRoot)
          const firstChanged = changed[0]
          if (firstChanged !== undefined) {
            const pending = this.pendingPaths.get(workspaceRoot) ?? new Set<string>()
            for (const path of changed) pending.add(path)
            this.pendingPaths.set(workspaceRoot, pending)
            if (exec.name === 'write') {
              this.recordWrittenFileCoverage(session, workspaceRoot, exec, changed)
            } else {
              this.recordEditedFileFocus(session, firstChanged, changed)
            }
          }
          return decision
        }

        if (!result.isError) {
          if (exec.name === 'read' || exec.name === 'grep') {
            await this.syncWorkspaceChanges(workspaceRoot, exec.signal)
          }
          const rewritten = await maybeRewriteOversizedReadOutput(
            this.ctx.canvas,
            workspaceRoot,
            exec.name,
            exec.arguments,
            effectiveContent,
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
            await this.recordWindowedReadCoverage(session, workspaceRoot, exec, effectiveContent)
          }
        }

        return decision
      })()))

      yield this.ctx.on('tools/ptc-dispatch-log', (dispatch, next): Promise<ContentBlock[]> => this.trackOp((async () => {
        const content = await next()
        if (dispatch.isError || (dispatch.name !== 'read' && dispatch.name !== 'grep')) return content
        const session = dispatch.agent?.session ?? dispatch.exec.agent?.session
        if (session === undefined) return content
        const workspaceRoot = this.ctx.workingDirectory.get(session)
        await this.syncWorkspaceChanges(workspaceRoot, dispatch.exec.signal)
        return await maybeRewriteOversizedReadOutput(
          this.ctx.canvas,
          workspaceRoot,
          dispatch.name,
          undefined,
          content,
          this.resolvedConfig.rewriteThresholdTokens,
          dispatch.exec.signal,
        ) ?? content
      })()), { prepend: true })

      yield this.ctx.provide('canvasContext', this)
    }.bind(this))
  }

  /** Flush batched file edits and any shell-dirty workspace scan in minimal I/O. */
  private async syncWorkspaceChanges(workspaceRoot: string, signal?: AbortSignal): Promise<void> {
    const pending = this.pendingPaths.get(workspaceRoot)
    const dirty = this.dirtyWorkspaces.has(workspaceRoot)
    if (dirty) {
      this.dirtyWorkspaces.delete(workspaceRoot)
      this.pendingPaths.delete(workspaceRoot)
      await this.ctx.canvas.ensureIndexed(workspaceRoot, { ...(signal === undefined ? {} : { signal }) })
      return
    }
    if (pending !== undefined) {
      this.pendingPaths.delete(workspaceRoot)
      await this.ctx.canvas.updatePaths(workspaceRoot, [...pending], signal)
    }
  }

  /**
   * Prepare the `<canvas-map>` context string for `session` with strict KV-cache-preserving hysteresis:
   * once admitted, intra-turn PPR rank swaps across `maxMapBlocks` never re-emit `<canvas-map>`; it only
   * updates when workspace block count/topology genuinely changed on disk, explicit block pins changed,
   * or a new user turn (`allowReanchor` / inbox prompt) shifts primary focus (`a >= 0.75`) to an omitted block.
   */
  private async prepareSessionMap(
    session: Session,
    signal?: AbortSignal,
    allowReanchor = false,
    explicitPending?: readonly PendingAttentionMessage[],
  ): Promise<string> {
    const workspaceRoot = this.ctx.workingDirectory.get(session)
    await this.syncWorkspaceChanges(workspaceRoot, signal)
    const pendingPrompts = explicitPending ?? this.pendingTurnPrompts.get(session)
    const promptDigest = pendingPromptDigest(pendingPrompts)
    const hasUserPrompt = promptDigest.length > 0
    if (this.lastAttentionKey.get(session) !== `${String(session.seq)}:${promptDigest}`) {
      await this.computeAndCommitAttention(session, workspaceRoot, signal, pendingPrompts)
    }
    const view = this.getView(session)
    if (hasUserPrompt && !this.promptSeededSessions.has(session)) {
      this.promptSeededSessions.add(session)
      if (seedSessionMapCacheFromHistory(session, view) === undefined) {
        this.sessionMapCache.delete(session)
      }
    }
    const effectiveReanchor = allowReanchor || hasUserPrompt
    const snapshot = await this.ctx.canvas.getSnapshot(workspaceRoot, signal, {
      ...(view.attention === undefined ? {} : { attention: view.attention }),
    })
    const freshText = stableMapText(snapshot.mapText)
    const freshBlocks = extractBlockIdSet(freshText)
    const freshTotalBlocks = extractHeaderTotalBlocks(freshText, freshBlocks.size)
    const freshPinnedBlocks = extractPinnedBlockSet(view)
    this.workspaceMapCache.set(workspaceRoot, freshText)
    this.workspaceMapCache.set(snapshot.workspaceRoot, freshText)

    let prev = this.sessionMapCache.get(session)
    if (prev === undefined) {
      prev = seedSessionMapCacheFromHistory(session, view)
      if (prev !== undefined) this.sessionMapCache.set(session, prev)
    }

    if (prev !== undefined) {
      const mapCapped = freshTotalBlocks > freshBlocks.size
      const topologyShifted = mapCapped
        ? freshTotalBlocks !== prev.totalBlocks
        : !sameStringSet(prev.blocks, freshBlocks)
      const pinsShifted = !sameStringSet(prev.pinnedBlocks, freshPinnedBlocks)
      const turnPrimaryMissing = effectiveReanchor
        && view.attention !== undefined
        && Object.entries(view.attention).some(
          ([id, score]) => id.startsWith('blk:') && score >= 0.75 && freshBlocks.has(id) && !prev.blocks.has(id),
        )
      if (!topologyShifted && !pinsShifted && !turnPrimaryMissing) {
        return prev.text
      }
    }

    this.sessionMapCache.set(session, {
      text: freshText, blocks: freshBlocks, totalBlocks: freshTotalBlocks, pinnedBlocks: freshPinnedBlocks,
    })
    return freshText
  }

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
    const modNode = await this.ctx.canvas.getNode(workspaceRoot, brandString<CanvasNodeId>(`mod:${relPath}`), exec.signal)
    if (modNode === undefined) return
    const targetNode = await findInnermostCoveringNode(this.ctx.canvas, workspaceRoot, modNode, range, exec.signal)
    const text = content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('\n')
    this.recordUnfold(session, {
      workspaceRoot,
      result: {
        indexVersion: Math.max(1, this.getView(session).indexVersion),
        node: targetNode.id, kind: targetNode.kind, resolvedLevel: 'source', text,
        estimatedTokens: Math.max(1, Math.ceil(text.length / 4)),
        stale: targetNode.stale, budgetExceeded: false,
        span: { path: relPath, startLine: range[0], endLine: range[1] },
      },
      reason: `read ${relPath}:${String(range[0])}-${String(range[1])}`,
      callId: String(exec.callId),
    })
  }

  private recordWrittenFileCoverage(session: Session, workspaceRoot: string, exec: ToolExecution, changed: readonly string[]): void {
    const rawContent = (exec.arguments as Record<string, unknown>).content
    if (typeof rawContent !== 'string') return
    const lineCount = Math.max(1, rawContent.replaceAll('\r\n', '\n').replace(/\n$/u, '').split('\n').length)
    const estimatedTokens = Math.min(Math.max(1, Math.ceil(rawContent.length / 4)), 64)
    const indexVersion = this.getView(session).indexVersion
    for (const relPath of changed) {
      this.recordUnfold(session, {
        workspaceRoot,
        result: {
          indexVersion, node: brandString<CanvasNodeId>(`mod:${relPath}`), kind: 'module', resolvedLevel: 'source',
          text: rawContent, estimatedTokens, stale: false, budgetExceeded: false,
          span: { path: relPath, startLine: 1, endLine: lineCount },
        },
        reason: `write ${relPath}:1-${String(lineCount)}`,
        callId: String(exec.callId),
      })
    }
  }

  private recordEditedFileFocus(session: Session, firstChanged: string, changed: readonly string[]): void {
    const current = this.getView(session)
    const modNodes = changed.map(relPath => brandString<CanvasNodeId>(`mod:${relPath}`))
    this.commitSnapshot(session, 'focus', {
      ...current,
      focus: updateFocusList(current.focus, modNodes, this.resolvedConfig.maxFocusHistory),
    }, brandString<CanvasNodeId>(`mod:${firstChanged}`))
  }

  private commitSnapshot(
    session: Session,
    action: CanvasSnapshotEvent['action'],
    state: CanvasViewState,
    target?: CanvasNodeId,
  ): CanvasViewState {
    appendPluginRecord(session, CANVAS_SNAPSHOT_RECORD, {
      action,
      state,
      ...(target === undefined ? {} : { target }),
    })
    return state
  }

  private getOrCreateCheckTracker(session: Session): TurnCodingCheckTracker {
    let tracker = this.checkTrackers.get(session)
    if (tracker === undefined) {
      tracker = new TurnCodingCheckTracker()
      this.checkTrackers.set(session, tracker)
    }
    return tracker
  }

  /**
   * Return current turn-scoped verification receipts tracked for `session`.
   * @param session - active Session.
   * @returns immutable snapshot of tracked verification receipts.
   */
  getCodingChecks(session: Session): readonly CodingCheckReceipt[] {
    return this.checkTrackers.get(session)?.snapshot() ?? []
  }

  /**
   * Return the cross-task typed edit-recovery evidence store owned by this service.
   * @returns active {@link EditRecoveryRuleStore}.
   */
  getRecoveryRules(): EditRecoveryRuleStore {
    return this.recoveryRules
  }

  /**
   * Resolve the `<70B` small-model harness profile for `modelId` using this service's configuration.
   * @param modelId - active provider model identifier.
   * @returns resolved {@link ModelProfileResolution}.
   */
  resolveSessionModelProfile(modelId: string): ModelProfileResolution {
    return resolveModelProfile(modelId, {
      mode: this.resolvedConfig.modelProfile,
      ...(this.resolvedConfig.modelParameterCountB === undefined
        ? {}
        : { parameterCountB: this.resolvedConfig.modelParameterCountB }),
    })
  }

  private scheduleSummaryRefresh(
    workspaceRoot: string,
    fallbackRoute?: { readonly provider: string; readonly model: string },
  ): void {
    if (this.summaryRefreshes.has(workspaceRoot)) return
    const parentSignal = this.lifecycle.signal
    const run = runWithProgressWatchdog(
      {
        progressTimeoutMs: this.resolvedConfig.summaryRefreshTimeoutMs,
        parentSignal,
        label: `summary-refresh(${workspaceRoot})`,
      },
      async (watchdog) => {
        await this.syncWorkspaceChanges(workspaceRoot, watchdog.signal)
        watchdog.recordProgress()
        const report = await this.ctx.canvas.refreshSummaries(workspaceRoot, {
          signal: watchdog.signal,
          ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
        })
        watchdog.recordProgress()
        if (report.updated > 0) {
          const snap = await this.ctx.canvas.getSnapshot(workspaceRoot, watchdog.signal)
          this.workspaceMapCache.set(workspaceRoot, stableMapText(snap.mapText))
        }
      },
    )
      .catch((error: unknown) => {
        if (!parentSignal.aborted) {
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

  private previewToolCompact(
    session: Session,
    seq: SessionSeq | undefined,
    placeholder: string,
  ): {
    readonly seq: SessionSeq
    readonly rawData: Extract<SessionEvent, { type: 'tool/result' }>['data']
    readonly shadowedTokens: number
    readonly replacementMessage: ToolResultMessage
    readonly saved: number
  } | undefined {
    if (seq === undefined) return undefined
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(seq)
    if (event?.type !== 'tool/result') return undefined
    const original = session.deriveEventMessage(event) as ToolResultMessage
    const shadowedTokens = this.ctx.tokenMeter.estimateMessage(original)
    const replacementMessage = freezeMessage<ToolResultMessage>({
      ...original,
      content: [{ type: 'text', text: placeholder }],
    })
    const replacementTokens = this.ctx.tokenMeter.estimateMessage(replacementMessage)
    if (replacementTokens >= shadowedTokens) return undefined
    return {
      seq,
      rawData: event.data,
      shadowedTokens,
      replacementMessage,
      saved: shadowedTokens - replacementTokens,
    }
  }

  private commitToolCompact(
    session: Session,
    plan: NonNullable<ReturnType<CanvasContextServiceImpl['previewToolCompact']>>,
  ): CompactOutcome {
    session.append('compaction/prune', {
      shadowedRange: { start: plan.seq, end: plan.seq },
      shadowedSeqs: [plan.seq],
      shadowedTokenCount: plan.shadowedTokens,
    })
    const replacement = session.append(
      'tool/result',
      {
        ...plan.rawData,
        message: plan.replacementMessage,
      },
      {
        surfaceOp: { op: 'replace', startSeq: plan.seq, endSeq: plan.seq },
        sourceEventSeqs: [plan.seq],
      },
    )
    return { saved: plan.saved, replacementSeq: replacement.seq }
  }

  private compactPayload(session: Session, seq: SessionSeq | undefined, placeholder: string): CompactOutcome | undefined {
    const plan = this.previewToolCompact(session, seq, placeholder)
    return plan === undefined ? undefined : this.commitToolCompact(session, plan)
  }

  private mapPlaceholder(view: CanvasViewState, entry: CanvasViewEntry, why: string): string {
    const notes = view.notes.filter(note => note.node === entry.node).map(note => note.text)
    const head = `[canvas-epoch] ${why}: ${entry.node} [${entry.level}] coarsened to map contract; call canvas_focus(query) to re-inspect.`
    return notes.length === 0 ? head : `${head} Notes: ${notes.join(' | ')}`
  }

  private async renderCoarser(
    workspaceRoot: string,
    entry: CanvasViewEntry,
    signal?: AbortSignal,
  ): Promise<CanvasUnfoldResult | undefined> {
    const to: CanvasUnfoldLevel = entry.node.startsWith('mod:') ? 'module' : 'symbol'
    try {
      const coarse = await this.ctx.canvas.unfold(this.ctx.canvas.resolveUnfold({
        workspaceRoot,
        node: entry.node,
        to,
        reason: `demote ${entry.node} to ${to}`,
      }), signal)
      return coarse.estimatedTokens < entry.tokens ? coarse : undefined
    } catch (error: unknown) {
      /* v8 ignore next -- non-canvas failures are rethrown unchanged. */
      if (!(error instanceof CanvasError)) throw error
      return undefined
    }
  }

  /** Plan superseded historical `runtime-context` snapshot reclaims while leaving `RuntimeContextProjection` intact. */
  private planSupersededRuntimeContexts(
    session: Session,
    earliestToolRewriteSeq: number | undefined,
    budgetTokens: number,
  ): Array<{
    readonly seq: SessionSeq
    readonly shadowedTokens: number
    readonly replacementMessage: UserMessage
    readonly saved: number
  }> {
    const runtimeSeqs: SessionSeq[] = []
    for (const seq of session.surface.nodes) {
      // oxlint-disable-next-line typescript/no-deprecated -- Scan current surface for superseded runtime-context snapshots.
      const ev = session.eventAt(seq)
      if (ev?.type === 'user/message' && isRuntimeContextMessage(ev.data)) {
        runtimeSeqs.push(seq)
      }
    }
    if (runtimeSeqs.length <= 1) return []

    const placeholder = '<system-reminder>[canvas-epoch: superseded runtime-context snapshot reclaimed]</system-reminder>'
    const candidates: Array<{
      readonly seq: SessionSeq
      readonly shadowedTokens: number
      readonly replacementMessage: UserMessage
      readonly saved: number
    }> = []
    for (const seq of runtimeSeqs.slice(0, -1)) {
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
      const event = session.eventAt(seq)
      /* v8 ignore next -- runtimeSeqs contains only verified runtime-context user/message surface seqs. */
      if (event?.type !== 'user/message') continue
      const original = session.deriveEventMessage(event) as UserMessage
      const shadowedTokens = this.ctx.tokenMeter.estimateMessage(original)
      const replacementMessage = freezeMessage<UserMessage>({
        ...original,
        source: {
          kind: 'canvas-steering',
          form: 'notice',
          summary: 'Superseded runtime-context snapshot reclaimed',
        },
        content: [{ type: 'text', text: placeholder }],
      })
      const replacementTokens = this.ctx.tokenMeter.estimateMessage(replacementMessage)
      if (replacementTokens >= shadowedTokens) continue
      candidates.push({ seq, shadowedTokens, replacementMessage, saved: shadowedTokens - replacementTokens })
    }
    const totalCandidateSaved = candidates.reduce((s, c) => s + c.saved, 0)
    const minStandaloneRuntimeSaved = Math.max(400, Math.floor(budgetTokens * 0.3))
    return candidates.filter(
      c => (earliestToolRewriteSeq !== undefined && c.seq >= earliestToolRewriteSeq) || totalCandidateSaved >= minStandaloneRuntimeSaved,
    )
  }

  private planOlderNonCanvasToolResults(
    session: Session,
    workspaceRoot: string,
    cutoffSeq: number,
    handledSeqs: ReadonlySet<SessionSeq>,
    pinnedPaths: ReadonlySet<string>,
  ): Array<NonNullable<ReturnType<CanvasContextServiceImpl['previewToolCompact']>>> {
    const surfaceNodes = session.surface.nodes
    const callById = new Map<string, { readonly name: string; readonly arguments: string }>()
    let scanCursor = Math.min(session.seq - 1, Math.ceil(cutoffSeq) - 1)
    const lookupCall = (callId: string): { readonly name: string; readonly arguments: string } | undefined => {
      const cached = callById.get(callId)
      if (cached !== undefined) return cached
      while (scanCursor >= 0) {
        // oxlint-disable-next-line typescript/no-deprecated -- Resolve committed tool/call lazily on candidate miss.
        const ev = session.eventAt(scanCursor as SessionSeq)
        scanCursor -= 1
        if (ev?.type === 'tool/call') {
          const entry = { name: ev.data.name, arguments: ev.data.arguments }
          callById.set(String(ev.data.callId), entry)
          if (String(ev.data.callId) === callId) return entry
        }
      }
      return undefined
    }

    const plans: Array<NonNullable<ReturnType<CanvasContextServiceImpl['previewToolCompact']>>> = []
    for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
      const seq = surfaceNodes[i] as SessionSeq
      if (seq >= cutoffSeq || handledSeqs.has(seq)) continue
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue
      if (scanCursor >= Number(seq)) scanCursor = Number(seq) - 1
      const call = lookupCall(String(event.data.message.toolCallId))
      if (call === undefined) continue
      const isShell = CANVAS_SHELL_EXEC_TOOLS.has(call.name)
      const isSearch = CANVAS_SEARCH_TOOLS.has(call.name)
      const isRead = call.name === 'read'
      if (!isShell && !isSearch && !isRead) continue

      const original = session.deriveEventMessage(event) as ToolResultMessage
      if (!original.content.every(b => b.type === 'text')) continue
      const rawText = textOfBlocks(original.content)
      if (isRead && pinnedPaths.size > 0) {
        let parsed: unknown = null
        try {
          parsed = JSON.parse(call.arguments)
        } catch (_parseErr: unknown) {
          // Non-JSON arguments fall back to `<path>` header matching.
        }
        let targetPinned = typeof parsed === 'object' && parsed !== null
          && extractToolTargetPaths('read', parsed, workspaceRoot).some(p => pinnedPaths.has(p))
        if (!targetPinned) {
          const headerMatch = /^<path>([^<\r\n]+)<\/path>/u.exec(rawText)
          if (headerMatch !== null) {
            targetPinned = extractToolTargetPaths('read', { path: headerMatch[1] }, workspaceRoot)
              .some(p => pinnedPaths.has(p))
          }
        }
        if (targetPinned) continue
      }
      const coarsened = isShell
        ? coarsenShellToolText(rawText)
        : isSearch
          ? coarsenSearchToolText(rawText)
          : coarsenReadToolText(rawText)
      if (coarsened === undefined) continue

      const plan = this.previewToolCompact(session, seq, coarsened)
      if (plan !== undefined) plans.push(plan)
    }
    return plans.reverse()
  }

  getView(session: Session): CanvasViewState {
    if (this.projectionHandle === undefined) {
      return createEmptyCanvasViewState(this.resolvedConfig.budgetTokens)
    }
    return this.projectionHandle.stateOf(session)
  }

  recordUnfold(session: Session, input: {
    readonly workspaceRoot: string
    readonly result: CanvasUnfoldResult
    readonly reason: string
    readonly surfaceSeq?: SessionSeq
    readonly callId?: string
  }): CanvasViewState {
    const current = this.getView(session)
    const previous = current.entries[input.result.node]
    const nextEntry: CanvasViewEntry = {
      node: input.result.node, level: input.result.resolvedLevel, tokens: input.result.estimatedTokens,
      pinned: previous?.pinned ?? false, lastAccessStep: nextStepCounter(current), reason: input.reason,
      ...spanFields(input.result.span),
      ...(input.surfaceSeq === undefined ? {} : { surfaceSeq: input.surfaceSeq }),
      ...(input.callId === undefined ? {} : { callId: input.callId }),
    }
    const nextEntries: Record<string, CanvasViewEntry> = { ...current.entries, [input.result.node]: nextEntry }
    const nextState: CanvasViewState = {
      indexVersion: Math.max(current.indexVersion, input.result.indexVersion),
      budgetTokens: current.budgetTokens, usedTokens: sumEntryTokens(nextEntries), entries: nextEntries,
      focus: updateFocusList(current.focus, [input.result.node], this.resolvedConfig.maxFocusHistory),
      notes: current.notes,
      ...(current.attention === undefined ? {} : { attention: current.attention }),
    }
    return this.commitSnapshot(session, 'unfold', nextState, input.result.node)
  }

  recordFocus(
    session: Session,
    input: { readonly workspaceRoot: string; readonly result: CanvasFocusResult; readonly callId?: string },
  ): CanvasViewState {
    const current = this.getView(session)
    const nextEntries: Record<string, CanvasViewEntry> = { ...current.entries }
    let stepCounter = nextStepCounter(current)
    for (const item of input.result.items) {
      const prev = nextEntries[item.node]
      nextEntries[item.node] = {
        node: item.node, level: item.level, tokens: item.estimatedTokens,
        pinned: prev?.pinned ?? false, lastAccessStep: stepCounter++,
        reason: `focus: ${input.result.query}`,
        ...spanFields(item.span),
        ...(input.callId === undefined ? {} : { callId: input.callId }),
      }
    }
    const primaryTarget = input.result.focusNodes[0]
    const nextState: CanvasViewState = {
      indexVersion: Math.max(current.indexVersion, input.result.indexVersion),
      budgetTokens: current.budgetTokens, usedTokens: sumEntryTokens(nextEntries), entries: nextEntries,
      focus: updateFocusList(current.focus, input.result.focusNodes, this.resolvedConfig.maxFocusHistory),
      notes: current.notes, attention: input.result.attention,
    }
    this.commitSnapshot(session, 'focus', nextState, primaryTarget)
    this.lastAttentionKey.set(session, `${String(session.seq)}:`)
    return nextState
  }

  async refreshAttention(
    session: Session,
    workspaceRoot: string,
    signal?: AbortSignal,
  ): Promise<CanvasViewState> {
    return this.trackOp(this.computeAndCommitAttention(session, workspaceRoot, signal))
  }

  private async computeAndCommitAttention(
    session: Session,
    workspaceRoot: string,
    signal?: AbortSignal,
    pendingMessages?: readonly PendingAttentionMessage[],
  ): Promise<CanvasViewState> {
    const digest = pendingPromptDigest(pendingMessages)
    const current = this.getView(session)
    const seeds = collectSessionAttentionSeeds(session, current, workspaceRoot, pendingMessages)
    if (seeds.length === 0) {
      this.lastAttentionKey.set(session, `${String(session.seq)}:${digest}`)
      return current
    }
    const attention = await this.ctx.canvas.computeAttention(workspaceRoot, seeds, {
      limit: 64,
      ...(signal === undefined ? {} : { signal }),
    })
    const topFocus = Object.entries(attention)
      .filter(([id]) => !id.startsWith('blk:'))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([id]) => brandString<CanvasNodeId>(id))

    const nextState: CanvasViewState = {
      ...current,
      focus: current.focus.length === 0 && topFocus.length > 0
        ? updateFocusList(current.focus, topFocus, this.resolvedConfig.maxFocusHistory)
        : current.focus,
      attention,
    }
    this.commitSnapshot(session, 'init', nextState)
    this.lastAttentionKey.set(session, `${String(session.seq)}:${digest}`)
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
      readonly logicalOnly?: boolean
    },
    signal?: AbortSignal,
  ): Promise<CanvasFoldResult> {
    return this.trackOp((async () => {
      if (input.note !== undefined && input.note.trim().length > 0) {
        const nodeSnapshot = await this.ctx.canvas.getNode(input.workspaceRoot, input.node, signal)
        this.addNote(session, {
          node: input.node, text: input.note.trim(), author: input.author ?? 'agent',
          ...(nodeSnapshot === undefined ? {} : { contentHash: nodeSnapshot.subtreeHash }),
        })
      }
      const current = this.getView(session)
      const existing = current.entries[input.node]
      if (existing === undefined) return { state: current, replacedSeqs: [], reclaimedTokens: 0 }

      const payloadSeq = input.logicalOnly === true ? undefined : this.resolvePayloadSeq(session, existing)
      const replacedSeqs: SessionSeq[] = []
      let reclaimedTokens = 0
      let nextEntries: Record<string, CanvasViewEntry> = { ...current.entries }

      if (input.to === undefined) {
        nextEntries = omitCanvasEntry(nextEntries, input.node)
        const outcome = this.compactPayload(session, payloadSeq, this.mapPlaceholder(current, existing, 'Folded'))
        if (outcome !== undefined && payloadSeq !== undefined) { replacedSeqs.push(payloadSeq); reclaimedTokens = outcome.saved }
        else reclaimedTokens = existing.tokens
      } else {
        const spec = this.ctx.canvas.resolveUnfold({ workspaceRoot: input.workspaceRoot, node: input.node, to: input.to, reason: `fold to ${input.to}` })
        const unfolded = await this.ctx.canvas.unfold(spec, signal)
        const outcome = this.compactPayload(session, payloadSeq, unfolded.text)
        if (outcome !== undefined && payloadSeq !== undefined) { replacedSeqs.push(payloadSeq); reclaimedTokens = outcome.saved }
        else reclaimedTokens = Math.max(0, existing.tokens - unfolded.estimatedTokens)
        nextEntries[input.node] = {
          ...withoutCarrierAndSpan(existing), level: unfolded.resolvedLevel, tokens: unfolded.estimatedTokens,
          reason: `folded to ${unfolded.resolvedLevel}`, ...spanFields(unfolded.span), ...carrierFields(existing, outcome),
        }
      }

      const nextState: CanvasViewState = {
        indexVersion: current.indexVersion, budgetTokens: current.budgetTokens, usedTokens: sumEntryTokens(nextEntries),
        entries: nextEntries, focus: current.focus.filter(id => id !== input.node), notes: current.notes,
        ...(current.attention === undefined ? {} : { attention: current.attention }),
      }
      return { state: this.commitSnapshot(session, 'fold', nextState, input.node), replacedSeqs, reclaimedTokens }
    })())
  }

  setPinned(session: Session, node: CanvasNodeId, pinned: boolean): CanvasViewState {
    const current = this.getView(session)
    const existing = current.entries[node]
    const nextEntries: Record<string, CanvasViewEntry> = {
      ...current.entries,
      [node]: existing !== undefined
        ? { ...existing, pinned, lastAccessStep: nextStepCounter(current) }
        : { node, level: 'boundary', tokens: 0, pinned, lastAccessStep: nextStepCounter(current), reason: pinned ? 'pinned anchor' : 'unpinned' },
    }
    const nextState: CanvasViewState = {
      ...current, usedTokens: sumEntryTokens(nextEntries), entries: nextEntries,
      focus: pinned ? updateFocusList(current.focus, [node], this.resolvedConfig.maxFocusHistory) : current.focus,
    }
    return this.commitSnapshot(session, pinned ? 'pin' : 'unpin', nextState, node)
  }

  addNote(
    session: Session,
    input: { readonly node?: CanvasNodeId; readonly text: string; readonly author: 'agent' | 'user'; readonly contentHash?: string },
  ): CanvasViewState {
    const trimmed = input.text.trim()
    if (trimmed.length === 0) throw new CanvasError('canvas note text must not be empty', 'CANVAS_INVALID_ARGUMENT')
    appendPluginRecord(session, CANVAS_NOTE_RECORD, {
      text: trimmed, author: input.author,
      ...(input.node === undefined ? {} : { node: input.node }),
      ...(input.contentHash === undefined ? {} : { contentHash: input.contentHash }),
    })
    return this.getView(session)
  }

  formatView(session: Session): string {
    return formatCanvasView(this.getView(session))
  }

  async enforceBudget(
    session: Session,
    workspaceRoot: string,
    signal?: AbortSignal,
  ): Promise<CanvasEvictionResult> {
    return this.trackOp((async () => {
      const current = this.getView(session)
      const measurement = this.ctx.tokenMeter.measure(session)
      const totalSessionTokens = measurement.totalTokens
      const triggerTokens = Math.max(1, Math.floor(current.budgetTokens * this.resolvedConfig.evictHighWatermark))
      const targetTokens = Math.max(1, Math.floor(current.budgetTokens * this.resolvedConfig.evictLowWatermark))
      const effectiveEpochTrigger = computeAdaptiveEpochTrigger(
        this.resolvedConfig.epochTriggerTokens,
        this.resolvedConfig.contextWindowTokens,
      )

      const epochPressure = totalSessionTokens >= effectiveEpochTrigger
      const workingSetPressure = current.usedTokens > triggerTokens

      if (!epochPressure && !workingSetPressure) {
        return { state: current, evicted: [], prunedToolResults: 0, reclaimedTokens: 0 }
      }

      const emergencyOverflow = current.usedTokens > Math.ceil(current.budgetTokens * 1.5)
      if (
        this.resolvedConfig.evictCooldownSteps > 0
        && !emergencyOverflow
        && stepsSinceLastEvict(session) < this.resolvedConfig.evictCooldownSteps
      ) {
        return { state: current, evicted: [], prunedToolResults: 0, reclaimedTokens: 0 }
      }

      const cutoffSeq = epochPressure
        ? protectedRecentCutoffSeq(session, this.resolvedConfig.retainRecentSteps)
        : Number.POSITIVE_INFINITY

      const unpinnedIds = Object.values(current.entries).filter(e => !e.pinned).map(e => e.node)
      const rawDistances = current.focus.length > 0 && unpinnedIds.length > 0
        ? await this.ctx.canvas.distancesFrom(workspaceRoot, current.focus, unpinnedIds, 6, signal)
        : new Map<CanvasNodeId, number>()
      const distances = new Map<CanvasNodeId, number>()
      for (const [id, d] of rawDistances) {
        distances.set(id, Number.isFinite(d) ? d : -1)
      }

      const protectedTerms = extractNoteProtectedTerms(current)
      const planned = planBudgetEvictions(current, distances, protectedTerms, {
        triggerTokens,
        targetTokens,
        hotAttentionFloor: this.resolvedConfig.hotAttentionFloor,
        forceEpoch: epochPressure,
        ...(current.attention === undefined ? {} : { attention: current.attention }),
      })

      let nextEntries: Record<string, CanvasViewEntry> = { ...current.entries }
      const evicted: CanvasEvictionEntry[] = []
      let reclaimedTokens = 0

      const seqByNode = new Map<CanvasNodeId, SessionSeq>()
      const surfaceNodeSet = new Set<SessionSeq>(session.surface.nodes)
      let callIdToSeq: Map<string, SessionSeq> | undefined
      for (const entry of Object.values(current.entries)) {
        if (entry.surfaceSeq !== undefined && surfaceNodeSet.has(entry.surfaceSeq)) {
          seqByNode.set(entry.node, entry.surfaceSeq)
          continue
        }
        if (entry.callId === undefined) continue
        if (callIdToSeq === undefined) {
          callIdToSeq = new Map<string, SessionSeq>()
          const nodes = session.surface.nodes
          for (let i = nodes.length - 1; i >= 0; i -= 1) {
            const seq = nodes[i] as SessionSeq
            // oxlint-disable-next-line typescript/no-deprecated -- Single O(N) scan building callId -> surface seq map.
            const ev = session.eventAt(seq)
            if (ev?.type === 'tool/result') {
              const cid = String(ev.data.message.toolCallId)
              if (!callIdToSeq.has(cid)) callIdToSeq.set(cid, seq)
            }
          }
        }
        const resolvedSeq = callIdToSeq.get(entry.callId)
        if (resolvedSeq !== undefined) seqByNode.set(entry.node, resolvedSeq)
      }

      interface ResolvedEvictionStep {
        readonly entry: CanvasViewEntry
        readonly reason: string
        readonly estFreed: number
        readonly coarse?: CanvasUnfoldResult
      }
      const bySeq = new Map<SessionSeq, ResolvedEvictionStep[]>()

      for (const step of planned) {
        const seq = seqByNode.get(step.entry.node)
        // Protect tool outputs generated inside the most recent `retainRecentSteps` during Epoch sweeps.
        if (epochPressure && seq !== undefined && seq >= cutoffSeq) continue

        const coarse = step.nextLevel === 'symbol'
          ? await this.renderCoarser(workspaceRoot, step.entry, signal)
          : undefined
        const estFreed = coarse !== undefined
          ? step.entry.tokens - coarse.estimatedTokens
          : (step.nextLevel === 'map' ? step.freedTokens : step.entry.tokens)

        if (coarse !== undefined) {
          nextEntries[step.entry.node] = {
            ...withoutCarrierAndSpan(step.entry),
            level: coarse.resolvedLevel,
            tokens: coarse.estimatedTokens,
            reason: `coarsened (${step.reason})`,
            ...spanFields(coarse.span ?? step.entry.span),
            ...carrierFields(step.entry, undefined),
          }
        } else {
          nextEntries = omitCanvasEntry(nextEntries, step.entry.node)
        }

        if (seq === undefined) {
          reclaimedTokens += estFreed
          evicted.push({
            node: step.entry.node, fromLevel: step.entry.level,
            toLevel: coarse?.resolvedLevel ?? 'map', freedTokens: estFreed, reason: step.reason,
          })
        } else {
          const list = bySeq.get(seq) ?? []
          list.push({ entry: step.entry, reason: step.reason, estFreed, ...(coarse === undefined ? {} : { coarse }) })
          bySeq.set(seq, list)
        }
      }

      interface PlannedCanvasSeqGroup {
        readonly seq: SessionSeq
        readonly group: readonly ResolvedEvictionStep[]
        readonly survivingOnSeq: readonly CanvasViewEntry[]
        readonly plan: ReturnType<CanvasContextServiceImpl['previewToolCompact']>
      }
      const plannedCanvasGroups: PlannedCanvasSeqGroup[] = []
      const survivingBySeq = new Map<SessionSeq, CanvasViewEntry[]>()
      for (const entry of Object.values(nextEntries)) {
        const entrySeq = seqByNode.get(entry.node)
        if (entrySeq === undefined) continue
        const bucket = survivingBySeq.get(entrySeq)
        if (bucket === undefined) survivingBySeq.set(entrySeq, [entry])
        else bucket.push(entry)
      }

      for (const [seq, group] of bySeq) {
        const survivingOnSeq = survivingBySeq.get(seq) ?? []
        const firstGroupItem = group[0]
        let replacementText: string

        if (survivingOnSeq.length === 0) {
          replacementText = group
            .map(g => this.mapPlaceholder(current, g.entry, `Epoch coarsened (${g.reason})`))
            .join('\n')
        } else if (
          survivingOnSeq.length === 1
          && group.length === 1
          && firstGroupItem?.coarse !== undefined
          && survivingOnSeq[0]?.node === firstGroupItem.entry.node
        ) {
          const header = `[canvas-epoch] Coarsened ${firstGroupItem.entry.node} from ${firstGroupItem.entry.level} to ${firstGroupItem.coarse.resolvedLevel} (${firstGroupItem.reason}):\n\n`
          replacementText = `${header}${firstGroupItem.coarse.text}`
        } else {
          // Multi-item `canvas_focus` slice with pinned/hot or demoted survivors: preserve surviving items intact!
          const sections: string[] = []
          const demotedByNode = new Map(
            group.filter(g => g.coarse !== undefined).map(g => [g.entry.node, g.coarse as CanvasUnfoldResult]),
          )
          for (const surv of survivingOnSeq) {
            const demoted = demotedByNode.get(surv.node)
            if (demoted !== undefined) {
              sections.push(`[${surv.node}] (${demoted.resolvedLevel}, coarsened)\n${demoted.text}`)
            } else {
              const retained = await this.ctx.canvas.unfold(this.ctx.canvas.resolveUnfold({
                workspaceRoot,
                node: surv.node,
                to: surv.level,
                reason: surv.reason,
                ...(surv.span === undefined ? {} : { lines: [surv.span.startLine, surv.span.endLine] }),
              }), signal)
              sections.push(`[${surv.node}] (${retained.resolvedLevel}, retained)\n${retained.text}`)
            }
          }
          const mapDropped = group.filter(g => g.coarse === undefined)
          if (mapDropped.length > 0) {
            sections.push(
              mapDropped.map(g => this.mapPlaceholder(current, g.entry, `Epoch coarsened (${g.reason})`)).join('\n'),
            )
          }
          replacementText = `<canvas-focus-retained items=${String(survivingOnSeq.length)}>\n${sections.join('\n\n')}\n</canvas-focus-retained>`
        }

        plannedCanvasGroups.push({
          seq, group, survivingOnSeq, plan: this.previewToolCompact(session, seq, replacementText),
        })
      }

      const handledSeqs = new Set<SessionSeq>(seqByNode.values())
      const pinnedPaths = new Set<string>()
      for (const entry of Object.values(nextEntries)) {
        if (!entry.pinned) continue
        const p = entry.span?.path ?? collectSourcePathsFromNodeId(entry.node)
        if (p !== undefined) pinnedPaths.add(p)
      }

      let nonCanvasPlans = epochPressure
        ? this.planOlderNonCanvasToolResults(session, workspaceRoot, cutoffSeq, handledSeqs, pinnedPaths)
        : []

      const toolRewriteSeqs = [
        ...plannedCanvasGroups.filter(g => g.plan !== undefined).map(g => Number(g.seq)),
        ...nonCanvasPlans.map(p => Number(p.seq)),
      ]
      const earliestToolRewriteSeq = toolRewriteSeqs.length > 0 ? Math.min(...toolRewriteSeqs) : undefined

      let runtimeCtxPlans = epochPressure
        ? this.planSupersededRuntimeContexts(session, earliestToolRewriteSeq, current.budgetTokens)
        : []

      let activeCanvasGroups = plannedCanvasGroups

      // Amortize Epoch `SurfaceOp.replace` sweeps against prefix KV-cache invalidation when working set is under budget:
      // choose the suffix cut maximizing net token gain while leaving earlier prefix sequences cached intact.
      if (epochPressure && !workingSetPressure && evicted.length === 0) {
        const candidates: AmortizedSurfaceCandidate[] = []
        for (const cg of plannedCanvasGroups) {
          if (cg.plan !== undefined) candidates.push({ seq: Number(cg.seq), saved: cg.plan.saved })
        }
        for (const np of nonCanvasPlans) candidates.push({ seq: Number(np.seq), saved: np.saved })
        for (const rp of runtimeCtxPlans) candidates.push({ seq: Number(rp.seq), saved: rp.saved })

        if (candidates.length > 0) {
          const cut = selectAmortizedSurfaceCut(
            measurement.nodes.map(node => ({ seq: Number(node.seq), tokens: node.tokens })),
            candidates,
            {
              budgetTokens: current.budgetTokens,
              totalSessionTokens,
              epochTriggerTokens: effectiveEpochTrigger,
              cutAmortizationFactor: this.resolvedConfig.cutAmortizationFactor,
            },
          )
          if (cut === undefined) {
            return { state: current, evicted: [], prunedToolResults: 0, reclaimedTokens: 0 }
          }
          const skippedGroups = plannedCanvasGroups.filter(cg => Number(cg.seq) < cut.minSeq)
          for (const skipped of skippedGroups) {
            for (const item of skipped.group) nextEntries[item.entry.node] = item.entry
          }
          activeCanvasGroups = plannedCanvasGroups.filter(cg => Number(cg.seq) >= cut.minSeq)
          nonCanvasPlans = nonCanvasPlans.filter(np => Number(np.seq) >= cut.minSeq)
          runtimeCtxPlans = runtimeCtxPlans.filter(rp => Number(rp.seq) >= cut.minSeq)
        }
      }

      for (const { group, survivingOnSeq, plan } of activeCanvasGroups) {
        const outcome = plan === undefined ? undefined : this.commitToolCompact(session, plan)
        for (const surv of survivingOnSeq) {
          nextEntries[surv.node] = { ...surv, ...carrierFields(surv, outcome) }
        }
        const totalEst = group.reduce((s, g) => s + Math.max(1, g.estFreed), 0)
        for (const g of group) {
          const freed = outcome !== undefined
            ? Math.max(1, Math.round((outcome.saved * Math.max(1, g.estFreed)) / totalEst))
            : g.estFreed
          reclaimedTokens += freed
          evicted.push({
            node: g.entry.node, fromLevel: g.entry.level,
            toLevel: g.coarse?.resolvedLevel ?? 'map', freedTokens: freed, reason: g.reason,
          })
        }
      }

      let prunedCount = 0
      for (const plan of nonCanvasPlans) {
        const outcome = this.commitToolCompact(session, plan)
        prunedCount += 1
        reclaimedTokens += outcome.saved
      }
      for (const rp of runtimeCtxPlans) {
        session.append('compaction/prune', {
          shadowedRange: { start: rp.seq, end: rp.seq }, shadowedSeqs: [rp.seq], shadowedTokenCount: rp.shadowedTokens,
        })
        session.append('user/message', rp.replacementMessage, {
          surfaceOp: { op: 'replace', startSeq: rp.seq, endSeq: rp.seq }, sourceEventSeqs: [rp.seq],
        })
        prunedCount += 1
        reclaimedTokens += rp.saved
      }

      if (evicted.length === 0 && prunedCount === 0) {
        return { state: current, evicted: [], prunedToolResults: 0, reclaimedTokens: 0 }
      }

      const nextState: CanvasViewState = {
        indexVersion: current.indexVersion,
        budgetTokens: current.budgetTokens,
        usedTokens: sumEntryTokens(nextEntries),
        entries: nextEntries,
        focus: current.focus,
        notes: current.notes,
        ...(current.attention === undefined ? {} : { attention: current.attention }),
      }
      this.commitSnapshot(session, epochPressure ? 'epoch' : 'evict', nextState)

      const notice = formatEvictionNotice(evicted)
      return { state: nextState, evicted, prunedToolResults: prunedCount, reclaimedTokens, ...(notice === undefined ? {} : { notice }) }
    })())
  }

  exportTrajectory(session: Session, editedFiles?: readonly string[]): CanvasTrajectory {
    let acc = this.trajectoryCache.get(session)
    if (acc === undefined) {
      acc = createTrajectoryAccumulator(this.resolvedConfig.budgetTokens)
      this.trajectoryCache.set(session, acc)
    }
    advanceTrajectoryAccumulator(acc, session)
    return buildCanvasTrajectory(acc, session, editedFiles)
  }
}

export default CanvasContextServiceImpl
