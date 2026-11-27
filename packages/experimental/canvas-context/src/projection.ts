/**
 * Durable Session projection (`canvasView`) folding `canvas/snapshot` and `canvas/note`
 * events into the whole-value {@link CanvasViewState}.
 *
 * @module @deepseek-ai/dsh-canvas-context/projection
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  CanvasNodeId,
  CanvasNoteEntry,
  CanvasUnfoldLevel,
  CanvasViewEntry,
  CanvasViewState,
} from '@deepseek-ai/dsh-canvas'
import type { SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

const canvasNodeIdSchema: z.ZodType<CanvasNodeId> = z.string().transform(v => brandString<CanvasNodeId>(v))
const sessionSeqSchema: z.ZodType<SessionSeq> = z.number().int().min(0).transform(v => v as SessionSeq)

const canvasUnfoldLevelSchema: z.ZodType<CanvasUnfoldLevel> = z.enum([
  'block',
  'boundary',
  'module',
  'symbol',
  'source',
])

const canvasViewEntrySchema: z.ZodType<CanvasViewEntry> = z.object({
  node: canvasNodeIdSchema,
  level: canvasUnfoldLevelSchema,
  tokens: z.number().int().min(0),
  pinned: z.boolean(),
  lastAccessStep: z.number().int().min(0),
  reason: z.string(),
  span: z.object({
    path: z.string(),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
  }).optional(),
  surfaceSeq: sessionSeqSchema.optional(),
  callId: z.string().min(1).optional(),
})

const canvasNoteEntrySchema: z.ZodType<CanvasNoteEntry> = z.object({
  seq: sessionSeqSchema,
  node: canvasNodeIdSchema.optional(),
  text: z.string(),
  author: z.enum(['agent', 'user']),
})

/** Runtime Zod schema validating checkpointed and wire-transmitted {@link CanvasViewState} values. */
export const canvasViewStateSchema: z.ZodType<CanvasViewState> = z.object({
  indexVersion: z.number().int().min(0),
  budgetTokens: z.number().int().min(1),
  usedTokens: z.number().int().min(0),
  entries: z.record(z.string(), canvasViewEntrySchema),
  focus: z.array(canvasNodeIdSchema),
  notes: z.array(canvasNoteEntrySchema),
})

/**
 * Construct an empty initial {@link CanvasViewState} with the configured budget ceiling.
 * @param budgetTokens - working-set token budget ceiling.
 * @returns empty view state.
 */
export function createEmptyCanvasViewState(budgetTokens: number): CanvasViewState {
  return {
    indexVersion: 0,
    budgetTokens,
    usedTokens: 0,
    entries: {},
    focus: [],
    notes: [],
  }
}

/**
 * Sum the estimated token footprint across all entries in a view map.
 * @param entries - working-set entry table.
 * @returns total estimated tokens.
 */
export function sumEntryTokens(entries: Readonly<Record<string, CanvasViewEntry>>): number {
  let total = 0
  for (const entry of Object.values(entries)) {
    total += entry.tokens
  }
  return total
}

function applyCanvasViewEvent(state: CanvasViewState, event: SessionEvent): CanvasViewState {
  if (event.type === 'canvas/snapshot') {
    return event.data.state
  }
  if (event.type === 'canvas/note') {
    const nextNote: CanvasNoteEntry = {
      seq: event.seq,
      text: event.data.text,
      author: event.data.author,
      ...(event.data.node === undefined ? {} : { node: event.data.node }),
    }
    return {
      ...state,
      notes: [...state.notes, nextNote],
    }
  }
  return state
}

/** Wire-enabled projection definition type for `canvasView`. */
export type CanvasViewProjectionDefinition = Omit<ProjectionDefinition<'canvasView', CanvasViewState>, 'wire'> & {
  readonly wire: {
    readonly viewSchema: z.ZodType<CanvasViewState>
    readonly view: (state: CanvasViewState) => CanvasViewState
    readonly summary: false
  }
}

/**
 * Build the `canvasView` {@link ProjectionDefinition} for `ctx.sessionProjections.register(...)`.
 * @param defaultBudgetTokens - initial budget ceiling before the first `canvas/snapshot` event.
 * @returns projection definition for `canvasView`.
 */
export function createCanvasViewProjectionDefinition(
  defaultBudgetTokens: number,
): CanvasViewProjectionDefinition {
  return {
    key: 'canvasView',
    // v2: entries may carry `callId` (tool-call payload carrier) for surface compaction.
    stateVersion: 2,
    stateSchema: canvasViewStateSchema,
    init: () => createEmptyCanvasViewState(defaultBudgetTokens),
    apply: applyCanvasViewEvent,
    wire: {
      viewSchema: canvasViewStateSchema,
      view: (state: CanvasViewState) => state,
      summary: false,
    },
  }
}
