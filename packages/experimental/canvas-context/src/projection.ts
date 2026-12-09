/**
 * Durable Session projection (`canvasView`) folding `plugin:canvas/snapshot` and
 * `plugin:canvas/note` plugin records into the whole-value {@link CanvasViewState}.
 *
 * @module @deepseek-ai/dsh-canvas-context/projection
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  CANVAS_NOTE_RECORD,
  CANVAS_SNAPSHOT_RECORD,
  type CanvasNodeId,
  type CanvasNoteEntry,
  type CanvasUnfoldLevel,
  type CanvasViewEntry,
  type CanvasViewState,
} from '@deepseek-ai/dsh-canvas'
import { pluginRecordOf, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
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
  contentHash: z.string().min(1).optional(),
})

/** Runtime Zod schema validating checkpointed and wire-transmitted {@link CanvasViewState} values. */
export const canvasViewStateSchema: z.ZodType<CanvasViewState> = z.object({
  indexVersion: z.number().int().min(0),
  budgetTokens: z.number().int().min(1),
  usedTokens: z.number().int().min(0),
  entries: z.record(z.string(), canvasViewEntrySchema),
  focus: z.array(canvasNodeIdSchema),
  notes: z.array(canvasNoteEntrySchema),
  attention: z.record(z.string(), z.number().min(0).max(1)).optional(),
})

const snapshotRecordSchema = z.object({
  state: canvasViewStateSchema,
})

const noteRecordSchema = z.object({
  node: canvasNodeIdSchema.optional(),
  text: z.string(),
  author: z.enum(['agent', 'user']),
  contentHash: z.string().min(1).optional(),
})

/**
 * Construct an empty initial {@link CanvasViewState} with the configured budget ceiling.
 * @param budgetTokens - soft Epoch or working-set token budget ceiling.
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
  const record = pluginRecordOf(event)
  if (record === undefined) return state
  if (record.type === CANVAS_SNAPSHOT_RECORD) {
    const parsed = snapshotRecordSchema.safeParse(record.data)
    return parsed.success ? parsed.data.state : state
  }
  if (record.type === CANVAS_NOTE_RECORD) {
    const parsed = noteRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const nextNote: CanvasNoteEntry = {
      seq: record.seq,
      text: parsed.data.text,
      author: parsed.data.author,
      ...(parsed.data.node === undefined ? {} : { node: parsed.data.node }),
      ...(parsed.data.contentHash === undefined ? {} : { contentHash: parsed.data.contentHash }),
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
 * @param defaultBudgetTokens - initial budget ceiling before the first `plugin:canvas/snapshot` record.
 * @returns projection definition for `canvasView`.
 */
export function createCanvasViewProjectionDefinition(
  defaultBudgetTokens: number,
): CanvasViewProjectionDefinition {
  return {
    key: 'canvasView',
    // v3: reads `plugin:canvas/*` records, hash-anchored notes, and PPR `attention` scores.
    stateVersion: 3,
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
