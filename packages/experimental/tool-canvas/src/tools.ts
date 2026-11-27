/**
 * Schema definitions, execution workflows, and model-facing text formatters for `canvas_search`,
 * `canvas_unfold`, and `canvas_trace`.
 *
 * @module @deepseek-ai/dsh-tool-canvas/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  presentFoldCall,
  presentFoldResult,
  presentSearchCall,
  presentSearchResult,
  presentTraceCall,
  presentTraceResult,
  presentUnfoldCall,
  presentUnfoldResult,
  presentViewCall,
  presentViewResult,
  projectFoldMeta,
  projectSearchMeta,
  projectTraceMeta,
  projectUnfoldMeta,
  projectViewMeta,
  type CanvasSearchOutputLike,
} from './presentation.ts'

/** Default cooperative timeout in milliseconds for canvas tool executions. */
export const DEFAULT_CANVAS_TOOL_TIMEOUT_MS = 30_000

/** Fixed system-prompt guidance teaching multi-resolution canvas navigation. */
export const CANVAS_TOOL_PROMPT_TEXT =
  'For indexed source files, prefer canvas_search, canvas_trace, and canvas_unfold over repeated raw read/grep calls so large files do not bloat context. '
  + 'Start from <canvas-map>, use canvas_search to locate blocks, modules, or symbols by identifier, path, or keywords, and use canvas_unfold to inspect a block boundary (to: "boundary"), module skeleton (to: "module"), symbol control-flow outline (to: "symbol"), or exact numbered source lines (to: "source" with lines: [start, end]). '
  + 'Summaries and outlines guide navigation only; always unfold target lines to "source" before asserting exact implementation details or editing code, and use canvas_trace to follow call, import, inheritance, or shared-state edges across modules. '
  + 'After finishing inspection or edits on a node, call canvas_fold(node, note) promptly to release its raw source tokens from context while preserving your verified findings; use canvas_view to inspect the working set, pin critical nodes, or record investigation notes. '
  + 'For multi-file audits or cross-file refactors, load the bundled `canvas-navigation` skill for the full zoom-in/fold-back workflow.'

const NODE_KINDS = ['block', 'module', 'class', 'function', 'segment'] as const
const SEARCH_MODES = ['symbol', 'lexical', 'hybrid'] as const
const UNFOLD_LEVELS = ['block', 'boundary', 'module', 'symbol', 'source'] as const
const TRACE_EDGES = ['calls', 'imports', 'inherits', 'dataflow', 'tests', 'hyper'] as const
const TRACE_DIRS = ['in', 'out', 'both'] as const
const TRACE_LEVELS = ['block', 'module', 'symbol'] as const

const SEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    indexVersion: { type: 'integer', required: true },
    total: { type: 'integer', required: true },
    truncated: { type: 'boolean', required: true },
    hits: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          score: { type: 'number', required: true },
          why: { type: 'string', required: true },
          preview: { type: 'string', required: true },
          path: { type: 'string' },
          lines: { type: 'array', items: { type: 'integer' } },
        },
      },
    },
  },
} as const

const UNFOLD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    indexVersion: { type: 'integer', required: true },
    node: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    resolvedLevel: { type: 'string', required: true },
    text: { type: 'string', required: true },
    estimatedTokens: { type: 'integer', required: true },
    stale: { type: 'boolean', required: true },
    budgetExceeded: { type: 'boolean', required: true },
    span: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', required: true },
        startLine: { type: 'integer', required: true },
        endLine: { type: 'integer', required: true },
      },
    },
    totalFileLines: { type: 'integer' },
    suggestedSegments: { type: 'array', items: { type: 'string' } },
  },
} as const

const TRACE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    indexVersion: { type: 'integer', required: true },
    root: { type: 'string', required: true },
    text: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    neighbors: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          kind: { type: 'string', required: true },
          hop: { type: 'integer', required: true },
          summary: { type: 'string', required: true },
          path: { type: 'string' },
          startLine: { type: 'integer' },
        },
      },
    },
    edges: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          from: { type: 'string', required: true },
          to: { type: 'string', required: true },
          type: { type: 'string', required: true },
          weight: { type: 'integer', required: true },
        },
      },
    },
    hyperedges: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          label: { type: 'string', required: true },
          resource: { type: 'string', required: true },
          members: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                node: { type: 'string', required: true },
                role: { type: 'string', required: true },
              },
            },
          },
        },
      },
    },
  },
} as const

function resolveCallerWorkspace(ctx: Context, exec: ToolRunContext, fallbackWorkspaceRoot?: string): string {
  const wd = ctx.get('workingDirectory')
  if (exec.agent !== undefined && wd !== undefined) {
    return wd.get(exec.agent.session)
  }
  if (fallbackWorkspaceRoot !== undefined) return fallbackWorkspaceRoot
  if (wd !== undefined) return wd.defaultDirectory
  throw new ToolContextUnavailableError('canvas tools require an active Session working directory')
}

/**
 * Format a {@link CanvasSearchResult} into compact model-facing text.
 * @param query - trimmed query string.
 * @param value - canonical search output.
 * @returns rendered plain-text listing.
 */
export function formatCanvasSearchOutput(query: string, value: CanvasSearchOutputLike): string {
  if (value.hits.length === 0) {
    return `No canvas nodes matched "${query}" (index v=${String(value.indexVersion)}).`
  }
  const header = value.truncated
    ? `<canvas-search v=${String(value.indexVersion)} shown=${String(value.hits.length)} total=${String(value.total)} truncated=true>`
    : `<canvas-search v=${String(value.indexVersion)} hits=${String(value.hits.length)}>`
  const lines = [header]
  for (const hit of value.hits) {
    lines.push(`  [${hit.id}] (${hit.kind}, score=${String(hit.score)}) [${hit.why}] ${hit.preview}`)
  }
  if (value.truncated) {
    lines.push('  (Result set capped; narrow `query`, `within`, or `kinds` to inspect specific subtrees.)')
  }
  lines.push('</canvas-search>')
  return lines.join('\n')
}

/**
 * Build the `canvas_search` tool definition.
 * @param ctx - plugin context carrying `canvas` and `workingDirectory`.
 * @param options - timeout and optional fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasSearchTool(
  ctx: Context,
  options: { readonly timeoutMs: number; readonly defaultWorkspaceRoot?: string },
): ToolDefinition {
  return defineTool({
    name: 'canvas_search',
    description:
      'Search the workspace multi-resolution code canvas by symbol identifier, file path, or lexical keywords. '
      + 'Returns stable node IDs (`blk:*`, `mod:*`, `sym:*`, `seg:*`) and one-line previews without dumping raw files.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Non-empty symbol name, path fragment, or search keywords.',
      },
      kinds: {
        type: 'array',
        items: { type: 'string', enum: NODE_KINDS },
        description: 'Optional node kind filter (`block`, `module`, `class`, `function`, `segment`).',
      },
      within: {
        type: 'string',
        description: 'Optional ancestor node ID (`blk:*`, `mod:*`, `sym:*`) restricting matches to its subtree.',
      },
      limit: {
        type: 'integer',
        description: 'Maximum hits to return (clamped to the deployment maximum).',
      },
      mode: {
        type: 'string',
        enum: SEARCH_MODES,
        description: 'Retrieval mode (`symbol`, `lexical`, or `hybrid`; defaults to `hybrid`).',
      },
    },
    output: {
      schema: SEARCH_OUTPUT_SCHEMA,
      render: (args, value) => [{
        type: 'text',
        text: formatCanvasSearchOutput(args.query.trim(), value),
      }],
      presentationMeta: (_args, value) => projectSearchMeta(value),
    },
    timeoutMs: options.timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: presentSearchCall,
    presentResult: presentSearchResult,
    async execute(args, exec) {
      const query = args.query.trim()
      if (query.length === 0) {
        throw new ToolArgsError(['canvas_search: `query` must be a non-empty string'])
      }
      if (args.limit !== undefined && args.limit < 1) {
        throw new ToolArgsError(['canvas_search: `limit` must be a positive integer'])
      }
      const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
      const spec = ctx.canvas.resolveSearch({
        workspaceRoot,
        query,
        ...(args.kinds === undefined ? {} : { kinds: args.kinds }),
        ...(args.within === undefined || args.within.trim().length === 0
          ? {}
          : { within: brandString<CanvasNodeId>(args.within.trim()) }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.mode === undefined ? {} : { mode: args.mode }),
      })
      const result = await ctx.canvas.search(spec, exec.signal)
      return {
        indexVersion: result.indexVersion,
        total: result.total,
        truncated: result.truncated,
        hits: result.hits.map(h => ({
          id: String(h.id),
          kind: h.kind,
          score: h.score,
          why: h.why,
          preview: h.preview,
          ...(h.path === undefined ? {} : { path: h.path }),
          ...(h.lines === undefined ? {} : { lines: [...h.lines] }),
        })),
      }
    },
  })
}

/**
 * Build the `canvas_unfold` tool definition.
 * @param ctx - plugin context carrying `canvas` and `workingDirectory`.
 * @param options - timeout and optional fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasUnfoldTool(
  ctx: Context,
  options: { readonly timeoutMs: number; readonly defaultWorkspaceRoot?: string },
): ToolDefinition {
  return defineTool({
    name: 'canvas_unfold',
    description:
      'Unfold a code canvas node (`blk:*`, `mod:*`, `sym:*`, `seg:*`) to a chosen detail level: '
      + '`boundary` (cross-block interface symbols), `block` (ETM contract), `module` (file signature skeleton), '
      + '`symbol` (control-flow outline), or `source` (live numbered disk lines, optionally narrowed with `lines: [start, end]`).',
    parameters: {
      node: {
        type: 'string',
        required: true,
        description: 'Target canvas node ID (`blk:*`, `mod:*`, `sym:*`, or `seg:*`).',
      },
      to: {
        type: 'string',
        enum: UNFOLD_LEVELS,
        description: 'Detail level (`block`, `boundary`, `module`, `symbol`, or `source`). Omit for the node kind default.',
      },
      lines: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Optional inclusive 1-based `[startLine, endLine]` window when unfolding to `source`.',
      },
      reason: {
        type: 'string',
        required: true,
        description: 'Concise explanation of why this node and detail level are needed now.',
      },
    },
    output: {
      schema: UNFOLD_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectUnfoldMeta(value),
    },
    timeoutMs: options.timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: presentUnfoldCall,
    presentResult: presentUnfoldResult,
    async execute(args, exec) {
      const node = args.node.trim()
      const reason = args.reason.trim()
      if (node.length === 0) {
        throw new ToolArgsError(['canvas_unfold: `node` must be a non-empty canvas node ID'])
      }
      if (reason.length === 0) {
        throw new ToolArgsError(['canvas_unfold: `reason` must be a non-empty string'])
      }
      let lineTuple: readonly [number, number] | undefined
      if (args.lines !== undefined) {
        if (args.lines.length !== 2 || args.lines[0] === undefined || args.lines[1] === undefined) {
          throw new ToolArgsError(['canvas_unfold: `lines` must contain exactly two integers `[startLine, endLine]`'])
        }
        if (args.lines[0] < 1 || args.lines[1] < args.lines[0]) {
          throw new ToolArgsError(['canvas_unfold: `lines` must satisfy `1 <= startLine <= endLine`'])
        }
        lineTuple = [args.lines[0], args.lines[1]]
      }

      const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
      const spec = ctx.canvas.resolveUnfold({
        workspaceRoot,
        node: brandString<CanvasNodeId>(node),
        reason,
        ...(args.to === undefined ? {} : { to: args.to }),
        ...(lineTuple === undefined ? {} : { lines: lineTuple }),
      })
      const result = await ctx.canvas.unfold(spec, exec.signal)
      const canvasContext = ctx.get('canvasContext')
      if (canvasContext !== undefined && exec.agent?.session !== undefined) {
        // The `tool/result` carrying this payload is committed only after `execute` returns, so record
        // the call identifier; the context resolves it against the surface when compaction is needed.
        canvasContext.recordUnfold(exec.agent.session, {
          workspaceRoot,
          result,
          reason,
          callId: String(exec.callId),
        })
      }
      return {
        indexVersion: result.indexVersion,
        node: String(result.node),
        kind: result.kind,
        resolvedLevel: result.resolvedLevel,
        text: result.text,
        estimatedTokens: result.estimatedTokens,
        stale: result.stale,
        budgetExceeded: result.budgetExceeded,
        ...(result.span === undefined ? {} : { span: result.span }),
        ...(result.totalFileLines === undefined ? {} : { totalFileLines: result.totalFileLines }),
        ...(result.suggestedSegments === undefined
          ? {}
          : { suggestedSegments: result.suggestedSegments.map(String) }),
      }
    },
  })
}

/**
 * Build the `canvas_trace` tool definition.
 * @param ctx - plugin context carrying `canvas` and `workingDirectory`.
 * @param options - timeout and optional fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasTraceTool(
  ctx: Context,
  options: { readonly timeoutMs: number; readonly defaultWorkspaceRoot?: string },
): ToolDefinition {
  return defineTool({
    name: 'canvas_trace',
    description:
      'Traverse 1 to 3 hops of `calls`, `imports`, `inherits`, `dataflow`, or shared-resource `hyper` edges around '
      + 'a canvas node and return compact neighbor contracts or signatures without mutating session view state.',
    parameters: {
      node: {
        type: 'string',
        required: true,
        description: 'Origin canvas node ID (`blk:*`, `mod:*`, or `sym:*`).',
      },
      edge: {
        type: 'string',
        enum: TRACE_EDGES,
        description: 'Optional relationship filter (`calls`, `imports`, `inherits`, `dataflow`, `tests`, or `hyper`).',
      },
      dir: {
        type: 'string',
        enum: TRACE_DIRS,
        description: 'Traversal direction (`in`, `out`, or `both`; defaults to `both`).',
      },
      hops: {
        type: 'integer',
        description: 'Maximum hop distance (`1` to `3`, defaults to `1`).',
      },
      at: {
        type: 'string',
        enum: TRACE_LEVELS,
        description: 'Summary detail level for reached neighbors (`block`, `module`, or `symbol`; defaults to `symbol`).',
      },
    },
    output: {
      schema: TRACE_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectTraceMeta(value),
    },
    timeoutMs: options.timeoutMs,
    isConcurrencySafe: () => true,
    presentCall: presentTraceCall,
    presentResult: presentTraceResult,
    async execute(args, exec) {
      const node = args.node.trim()
      if (node.length === 0) {
        throw new ToolArgsError(['canvas_trace: `node` must be a non-empty canvas node ID'])
      }
      if (args.hops !== undefined && (args.hops < 1 || args.hops > 3)) {
        throw new ToolArgsError(['canvas_trace: `hops` must be an integer between 1 and 3'])
      }
      const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
      const spec = ctx.canvas.resolveTrace({
        workspaceRoot,
        node: brandString<CanvasNodeId>(node),
        ...(args.edge === undefined ? {} : { edge: args.edge }),
        ...(args.dir === undefined ? {} : { dir: args.dir }),
        ...(args.hops === undefined ? {} : { hops: args.hops }),
        ...(args.at === undefined ? {} : { at: args.at }),
      })
      const result = await ctx.canvas.trace(spec, exec.signal)
      return {
        indexVersion: result.indexVersion,
        root: String(result.root),
        text: result.text,
        truncated: result.truncated,
        neighbors: result.neighbors.map(nb => ({
          id: String(nb.id),
          kind: nb.kind,
          hop: nb.hop,
          summary: nb.summary,
          ...(nb.path === undefined ? {} : { path: nb.path }),
          ...(nb.startLine === undefined ? {} : { startLine: nb.startLine }),
        })),
        edges: result.edges.map(e => ({
          from: String(e.from),
          to: String(e.to),
          type: e.type,
          weight: e.weight,
        })),
        hyperedges: result.hyperedges.map(he => ({
          id: String(he.id),
          label: he.label,
          resource: he.resource,
          members: he.members.map(m => ({ node: String(m.node), role: m.role })),
        })),
      }
    },
  })
}

const FOLD_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    node: { type: 'string', required: true },
    to: { type: 'string', required: true },
    reclaimedTokens: { type: 'integer', required: true },
    replacedSeqs: { type: 'array', required: true, items: { type: 'integer' } },
    usedTokens: { type: 'integer', required: true },
    budgetTokens: { type: 'integer', required: true },
    text: { type: 'string', required: true },
  },
} as const

const VIEW_ACTIONS = ['inspect', 'pin', 'unpin', 'note'] as const

const VIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    usedTokens: { type: 'integer', required: true },
    budgetTokens: { type: 'integer', required: true },
    entryCount: { type: 'integer', required: true },
    text: { type: 'string', required: true },
  },
} as const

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

/**
 * Build the `canvas_fold` tool definition.
 * @param ctx - plugin context carrying `canvas`, `workingDirectory`, and optional `canvasContext`.
 * @param options - timeout and optional fallback workspace root.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasFoldTool(
  ctx: Context,
  options: { readonly timeoutMs: number; readonly defaultWorkspaceRoot?: string },
): ToolDefinition {
  return defineTool({
    name: 'canvas_fold',
    description:
      'Collapse an opened canvas node back to a coarser detail level or the system map, reclaiming working-set '
      + 'tokens and optionally recording a durable investigation note.',
    parameters: {
      node: {
        type: 'string',
        required: true,
        description: 'Opened canvas node ID to fold (`blk:*`, `mod:*`, `sym:*`, or `seg:*@k`).',
      },
      to: {
        type: 'string',
        enum: UNFOLD_LEVELS,
        description: 'Optional coarser detail level (`block`, `boundary`, `module`, `symbol`, or `source`). Omit to remove back to the system map.',
      },
      note: {
        type: 'string',
        description: 'Optional durable investigation note to retain after folding.',
      },
    },
    output: {
      schema: FOLD_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectFoldMeta(value),
    },
    timeoutMs: options.timeoutMs,
    presentCall: presentFoldCall,
    presentResult: presentFoldResult,
    async execute(args, exec) {
      const node = args.node.trim()
      if (node.length === 0) {
        throw new ToolArgsError(['canvas_fold: `node` must be a non-empty canvas node ID'])
      }
      const { canvasContext, session } = requireCanvasSessionContext(ctx, exec, 'canvas_fold')
      const workspaceRoot = resolveCallerWorkspace(ctx, exec, options.defaultWorkspaceRoot)
      const outcome = await canvasContext.fold(session, {
        workspaceRoot,
        node: brandString<CanvasNodeId>(node),
        ...(args.to === undefined ? {} : { to: args.to }),
        ...(args.note === undefined ? {} : { note: args.note }),
        author: 'agent',
      })
      const target = args.to ?? 'map'
      const text = `Folded ${node} -> ${target} (reclaimed ~${String(outcome.reclaimedTokens)} tok; working set ${String(outcome.state.usedTokens)}/${String(outcome.state.budgetTokens)} tok).`
      return {
        node,
        to: target,
        reclaimedTokens: outcome.reclaimedTokens,
        replacedSeqs: outcome.replacedSeqs.map(Number),
        usedTokens: outcome.state.usedTokens,
        budgetTokens: outcome.state.budgetTokens,
        text,
      }
    },
  })
}

/**
 * Build the `canvas_view` tool definition.
 * @param ctx - plugin context carrying optional `canvasContext`.
 * @param options - timeout configuration.
 * @returns registered `ToolDefinition`.
 */
export function createCanvasViewTool(
  ctx: Context,
  options: { readonly timeoutMs: number },
): ToolDefinition {
  return defineTool({
    name: 'canvas_view',
    description:
      'Inspect the current multi-resolution canvas working set, pin or unpin an opened node against budget eviction, '
      + 'or record a durable investigation note.',
    parameters: {
      action: {
        type: 'string',
        enum: VIEW_ACTIONS,
        description: 'Operation to perform (`inspect`, `pin`, `unpin`, or `note`; defaults to `inspect`).',
      },
      node: {
        type: 'string',
        description: 'Target canvas node ID (required for `pin` and `unpin`; optional anchor for `note`).',
      },
      note: {
        type: 'string',
        description: 'Investigation note text (required for `note`).',
      },
    },
    output: {
      schema: VIEW_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => projectViewMeta(value),
    },
    timeoutMs: options.timeoutMs,
    isConcurrencySafe: args => args.action === undefined || args.action === 'inspect',
    presentCall: presentViewCall,
    presentResult: presentViewResult,
    execute(args, exec) {
      const action = args.action ?? 'inspect'
      const { canvasContext, session } = requireCanvasSessionContext(ctx, exec, 'canvas_view')
      if (action === 'pin' || action === 'unpin') {
        const node = args.node?.trim() ?? ''
        if (node.length === 0) {
          throw new ToolArgsError([`canvas_view: \`node\` is required when action is "${action}"`])
        }
        canvasContext.setPinned(session, brandString<CanvasNodeId>(node), action === 'pin')
      } else if (action === 'note') {
        const note = args.note?.trim() ?? ''
        if (note.length === 0) {
          throw new ToolArgsError(['canvas_view: `note` must be non-empty when action is "note"'])
        }
        const node = args.node?.trim()
        canvasContext.addNote(session, {
          text: note,
          author: 'agent',
          ...(node === undefined || node.length === 0 ? {} : { node: brandString<CanvasNodeId>(node) }),
        })
      }
      const view = canvasContext.getView(session)
      return Promise.resolve({
        action,
        usedTokens: view.usedTokens,
        budgetTokens: view.budgetTokens,
        entryCount: Object.keys(view.entries).length,
        text: canvasContext.formatView(session),
      })
    },
  })
}
