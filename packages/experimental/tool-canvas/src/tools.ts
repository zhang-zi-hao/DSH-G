/**
 * Schema definitions and execution workflows for the v2 high-level canvas primitives
 * (`canvas_focus` and `canvas_note`).
 *
 * @module @deepseek-ai/dsh-tool-canvas/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasFocusSeed, CanvasNodeId, CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas'
import {
  defineTool,
  ToolArgsError,
  ToolContextUnavailableError,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  presentFocusCall,
  presentFocusResult,
  presentNoteCall,
  presentNoteResult,
  projectFocusMeta,
  projectNoteMeta,
} from './presentation.ts'

/** Default cooperative timeout in milliseconds for canvas tool executions. */
export const DEFAULT_CANVAS_TOOL_TIMEOUT_MS = 30_000

/** Default multi-resolution slice token budget for `canvas_focus`. */
export const DEFAULT_CANVAS_FOCUS_BUDGET_TOKENS = 3_200

/** Tightened `canvas_focus` slice budget when `<70B` small-model profile is active. */
export const DEFAULT_CANVAS_SMALL_FOCUS_BUDGET_TOKENS = 1_600

/** Model-size profile mode accepted by `tool-canvas`. */
export type CanvasToolModelProfile = 'auto' | 'small' | 'standard'

/** Fixed prefix-stable system-prompt guidance teaching v2 multi-resolution canvas navigation. */
export const CANVAS_TOOL_PROMPT_TEXT =
  'Orient from `<canvas-map>` first to identify relevant `blk:*` blocks and dependency edges before issuing broad file searches. '
  + 'For cross-file exploration, symbol tracing, or unfamiliar subsystems, call `canvas_focus` to retrieve focal L4 source lines together with connected L3/L2/L1 structural context in one step; batch independent `canvas_focus` queries in parallel when spanning multiple areas. '
  + 'Use `read` (with `offset`/`limit` on large files), `grep`, `edit`, and shell tools directly whenever you already know the target path or command. '
  + 'Always inspect target L4 source lines (via `canvas_focus` or `read`) before asserting exact implementation details, and call `canvas_note` to anchor verified cross-module invariants so they survive context compaction.'

const FOCUS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    indexVersion: { type: 'integer', required: true },
    query: { type: 'string', required: true },
    usedTokens: { type: 'integer', required: true },
    budgetTokens: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
    text: { type: 'string', required: true },
    items: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          node: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          resolvedLevel: { type: 'string', required: true },
          attention: { type: 'number', required: true },
          estimatedTokens: { type: 'integer', required: true },
          path: { type: 'string' },
          startLine: { type: 'integer' },
        },
      },
    },
  },
} as const

const NOTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    noteId: { type: 'string', required: true },
    node: { type: 'string' },
    contentHash: { type: 'string' },
    pinned: { type: 'boolean' },
    usedTokens: { type: 'integer', required: true },
    budgetTokens: { type: 'integer', required: true },
    text: { type: 'string', required: true },
  },
} as const

/** Options controlling `canvas_focus` and `canvas_note` execution. */
export interface CanvasToolOptions {
  readonly timeoutMs: number
  readonly defaultBudgetTokens: number
  readonly smallBudgetTokens?: number
  readonly maxFocusLevel: CanvasUnfoldLevel
  readonly modelProfile?: CanvasToolModelProfile
  readonly modelParameterCountB?: number
  readonly defaultWorkspaceRoot?: string
}

const COMPACT_MODEL_RE = /(?:^|[^a-z0-9])(?:mini|small|lite|nano|flash|compact|tiny)(?:$|[^a-z0-9])/iu
const PARAM_SIZE_RE = /(?:(\d+)x)?(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/giu

function readAgentModelId(
  agent: {
    readonly model?: { current(): { readonly model: string } | undefined }
    readonly options?: { readonly model?: string }
  } | undefined,
): string | undefined {
  return agent?.model?.current()?.model ?? agent?.options?.model
}

function isSmallModelActive(options: {
  readonly modelProfile?: CanvasToolModelProfile
  readonly modelParameterCountB?: number
}, modelId?: string): boolean {
  const mode = options.modelProfile ?? 'auto'
  if (mode === 'small') return true
  if (mode === 'standard') return false
  if (options.modelParameterCountB !== undefined && Number.isFinite(options.modelParameterCountB) && options.modelParameterCountB > 0) {
    return options.modelParameterCountB < 70
  }
  if (modelId === undefined || modelId.length === 0) return false
  let minSizeB: number | undefined
  for (const match of modelId.matchAll(PARAM_SIZE_RE)) {
    const base = Number.parseFloat(match[2] as string)
    if (!Number.isFinite(base) || base <= 0) continue
    const mult = match[1] === undefined ? 1 : Number.parseFloat(match[1])
    const total = base * mult
    if (minSizeB === undefined || total < minSizeB) minSizeB = total
  }
  if (minSizeB !== undefined) return minSizeB < 70
  return COMPACT_MODEL_RE.test(modelId)
}

function resolveCallerWorkspace(ctx: Context, exec: ToolRunContext, fallbackWorkspaceRoot?: string): string {
  const wd = ctx.get('workingDirectory')
  if (exec.agent !== undefined && wd !== undefined) {
    return wd.get(exec.agent.session)
  }
  if (fallbackWorkspaceRoot !== undefined) return fallbackWorkspaceRoot
  if (wd !== undefined) return wd.defaultDirectory
  throw new ToolContextUnavailableError('canvas tools require an active Session working directory')
}

function requireCanvasSessionContext(ctx: Context, exec: ToolRunContext, toolName: string) {
  const canvasContext = ctx.get('canvasContext')
  if (canvasContext === undefined) {
    throw new ToolContextUnavailableError(
      `${toolName}: ctx.canvasContext is not mounted; enable @deepseek-ai/dsh-canvas-context`,
    )
  }
  const session = exec.agent?.session
  if (session === undefined) {
    throw new ToolContextUnavailableError(`${toolName}: requires an active Agent session`)
  }
  return { canvasContext, session }
}

function parseExplicitNodeSeed(query: string): readonly CanvasFocusSeed[] | undefined {
  if (
    query.startsWith('blk:')
    || query.startsWith('mod:')
    || query.startsWith('sym:')
    || query.startsWith('seg:')
  ) {
    return [{ node: brandString<CanvasNodeId>(query), weight: 2.0 }]
  }
  return undefined
}

/**
 * Build the `canvas_focus` single-step multi-resolution retrieval tool definition.
 * @param ctx - plugin context carrying `canvas`, `workingDirectory`, and optional `canvasContext`.
 * @param options - timeout, default slice budget, maximum detail level, and fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasFocusTool(ctx: Context, options: CanvasToolOptions): ToolDefinition {
  const compactSchema = options.modelProfile === 'small'
  return defineTool({
    name: 'canvas_focus',
    description: compactSchema
      ? 'Retrieve a multi-resolution code slice (L4 source + L3/L2/L1 context) for a symbol, path, or query.'
      : 'Assemble a multi-resolution working slice for a symbol, file path, error diagnostic, or architectural query '
        + 'in one step using Personalized PageRank over the workspace code graph. Returns L4 source lines for top focal '
        + 'matches together with L3/L2/L1 structural context for connected callers, callees, and modules.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        ...(compactSchema ? {} : { description: 'Non-empty symbol identifier, file path, error diagnostic, node ID, or architectural concept.' }),
      },
      hops: {
        type: 'integer',
        ...(compactSchema ? {} : { description: 'Dependency neighborhood radius (`1` to `3`, defaults to `2`).' }),
      },
      budgetTokens: {
        type: 'integer',
        ...(compactSchema ? {} : { description: 'Token budget for the returned multi-resolution slice (defaults to deployment budget).' }),
      },
      lines: {
        type: 'array',
        items: { type: 'integer' },
        ...(compactSchema ? {} : { description: 'Optional inclusive 1-based `[startLine, endLine]` window for focal source inspection.' }),
      },
    },
    output: {
      schema: FOCUS_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectFocusMeta(value),
    },
    timeoutMs: options.timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: presentFocusCall,
    presentResult: presentFocusResult,
    async execute(args, exec) {
      const query = args.query.trim()
      if (query.length === 0) {
        throw new ToolArgsError(['canvas_focus: `query` must be a non-empty string'])
      }
      if (args.hops !== undefined && (args.hops < 1 || args.hops > 3)) {
        throw new ToolArgsError(['canvas_focus: `hops` must be an integer between 1 and 3'])
      }
      if (args.budgetTokens !== undefined && args.budgetTokens < 100) {
        throw new ToolArgsError(['canvas_focus: `budgetTokens` must be at least 100'])
      }
      let lineTuple: readonly [number, number] | undefined
      if (args.lines !== undefined) {
        if (args.lines.length !== 2 || args.lines[0] === undefined || args.lines[1] === undefined) {
          throw new ToolArgsError(['canvas_focus: `lines` must contain exactly two integers `[startLine, endLine]`'])
        }
        if (args.lines[0] < 1 || args.lines[1] < args.lines[0]) {
          throw new ToolArgsError(['canvas_focus: `lines` must satisfy `1 <= startLine <= endLine`'])
        }
        lineTuple = [args.lines[0], args.lines[1]]
      }

      const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
      const explicitSeeds = parseExplicitNodeSeed(query)
      const activeModelId = readAgentModelId(exec.agent)
      const smallActive = isSmallModelActive(options, activeModelId)
      const defaultBudget = smallActive
        ? Math.min(options.smallBudgetTokens ?? DEFAULT_CANVAS_SMALL_FOCUS_BUDGET_TOKENS, options.defaultBudgetTokens)
        : options.defaultBudgetTokens
      const spec = ctx.canvas.resolveFocus({
        workspaceRoot,
        query,
        budgetTokens: args.budgetTokens ?? defaultBudget,
        maxLevel: options.maxFocusLevel,
        ...(args.hops === undefined ? {} : { hops: args.hops }),
        ...(explicitSeeds === undefined ? {} : { seeds: explicitSeeds }),
        ...(lineTuple === undefined ? {} : { lines: lineTuple }),
      })
      const result = await ctx.canvas.focus(spec, exec.signal)
      const canvasContext = ctx.get('canvasContext')
      if (canvasContext !== undefined && exec.agent?.session !== undefined) {
        canvasContext.recordFocus(exec.agent.session, {
          workspaceRoot,
          result,
          callId: String(exec.callId),
        })
      }

      return {
        indexVersion: result.indexVersion,
        query: result.query,
        usedTokens: result.estimatedTokens,
        budgetTokens: spec.budgetTokens,
        truncated: result.truncated,
        text: result.text,
        items: result.items.map(item => ({
          node: String(item.node),
          kind: item.kind,
          resolvedLevel: item.level,
          attention: item.attention,
          estimatedTokens: item.estimatedTokens,
          ...(item.span === undefined
            ? {}
            : { path: item.span.path, startLine: item.span.startLine }),
        })),
      }
    },
  })
}

/**
 * Build the `canvas_note` durable hash-anchored note and node-pin tool definition.
 * @param ctx - plugin context carrying `canvas`, `workingDirectory`, and `canvasContext`.
 * @param options - timeout and optional fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasNoteTool(
  ctx: Context,
  options: {
    readonly timeoutMs: number
    readonly modelProfile?: CanvasToolModelProfile
    readonly defaultWorkspaceRoot?: string
  },
): ToolDefinition {
  const compactSchema = options.modelProfile === 'small'
  return defineTool({
    name: 'canvas_note',
    description: compactSchema
      ? 'Save a hash-anchored canvas note or pin/unpin a node across compaction.'
      : 'Record a durable hash-anchored architectural note or pin/unpin a canvas node so verified invariants '
        + 'and cross-module contracts survive Epoch context compaction.',
    parameters: {
      text: {
        type: 'string',
        required: true,
        ...(compactSchema ? {} : { description: 'Concise verified invariant, interface contract, or investigation finding.' }),
      },
      node: {
        type: 'string',
        ...(compactSchema ? {} : { description: 'Optional canvas node ID (`blk:*`, `mod:*`, `sym:*`) to anchor the note to its current AST hash.' }),
      },
      pin: {
        type: 'boolean',
        ...(compactSchema ? {} : { description: 'Optional pin flag (`true` to protect `node` from coarsening, `false` to release protection).' }),
      },
    },
    output: {
      schema: NOTE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectNoteMeta(value),
    },
    timeoutMs: options.timeoutMs,
    presentCall: presentNoteCall,
    presentResult: presentNoteResult,
    async execute(args, exec) {
      const text = args.text.trim()
      if (text.length === 0) {
        throw new ToolArgsError(['canvas_note: `text` must be a non-empty string'])
      }
      const rawNode = args.node?.trim() ?? ''
      if (args.pin !== undefined && rawNode.length === 0) {
        throw new ToolArgsError(['canvas_note: `node` is required when `pin` is specified'])
      }
      const { canvasContext, session } = requireCanvasSessionContext(ctx, exec, 'canvas_note')
      let nodeId: CanvasNodeId | undefined
      let contentHash: string | undefined
      if (rawNode.length > 0) {
        nodeId = brandString<CanvasNodeId>(rawNode)
        const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
        const snap = await ctx.canvas.getNode(workspaceRoot, nodeId, exec.signal)
        contentHash = snap?.subtreeHash
        if (args.pin !== undefined) {
          canvasContext.setPinned(session, nodeId, args.pin)
        }
      }
      const view = canvasContext.addNote(session, {
        text,
        author: 'agent',
        ...(nodeId === undefined ? {} : { node: nodeId }),
        ...(contentHash === undefined ? {} : { contentHash }),
      })
      const latestSeq = view.notes.reduce((_, item) => item.seq, 0)
      const noteId = `note:${String(latestSeq)}`
      const anchorLabel = nodeId === undefined
        ? 'session'
        : `${String(nodeId)}${contentHash === undefined ? '' : ` (hash=${contentHash.slice(0, 8)})`}`
      const pinSuffix = args.pin === undefined ? '' : (args.pin ? ' [pinned]' : ' [unpinned]')
      const summary = `Recorded ${noteId} on ${anchorLabel}${pinSuffix}: ${text}`

      return {
        noteId,
        ...(nodeId === undefined ? {} : { node: String(nodeId) }),
        ...(contentHash === undefined ? {} : { contentHash }),
        ...(args.pin === undefined ? {} : { pinned: args.pin }),
        usedTokens: view.usedTokens,
        budgetTokens: view.budgetTokens,
        text: summary,
      }
    },
  })
}
