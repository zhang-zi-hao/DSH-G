/**
 * Lossless `CanvasTrajectory` exporter reconstructing focus/unfold/fold/epoch/pin/note sequences
 * and edited-file context hit rate from committed `plugin:canvas/*` records.
 *
 * @module @deepseek-ai/dsh-canvas-context/trajectory
 */

import {
  CANVAS_NOTE_RECORD,
  CANVAS_SNAPSHOT_RECORD,
  type CanvasNoteEvent,
  type CanvasSnapshotEvent,
  type CanvasTrajectory,
  type CanvasTrajectoryStep,
} from '@deepseek-ai/dsh-canvas'
import { pluginRecordOf, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'

/**
 * Extract a workspace-relative file path from a `mod:*`, `sym:*`, or `seg:*` node identifier.
 * @param nodeId - canonical canvas node identifier.
 * @returns workspace-relative file path, or `undefined` for `sys:` / `blk:*` nodes.
 */
export function collectSourcePathsFromNodeId(nodeId: string): string | undefined {
  if (nodeId.startsWith('mod:')) return nodeId.slice('mod:'.length)
  if (nodeId.startsWith('sym:') || nodeId.startsWith('seg:')) {
    const rest = nodeId.slice(4)
    const hash = rest.indexOf('#')
    return hash === -1 ? rest : rest.slice(0, hash)
  }
  return undefined
}

/** Incremental state for building a {@link CanvasTrajectory} in amortized $O(\Delta \text{seq})$ time. */
export interface CanvasTrajectoryAccumulator {
  nextSeq: number
  indexVersion: number
  unfoldCount: number
  foldCount: number
  evictCount: number
  pinCount: number
  noteCount: number
  peakUsedTokens: number
  finalUsedTokens: number
  budgetTokens: number
  openEntries: number
  readonly sourceUnfoldedPaths: Set<string>
  readonly steps: CanvasTrajectoryStep[]
}

/**
 * Create a fresh {@link CanvasTrajectoryAccumulator}.
 * @param defaultBudgetTokens - initial fallback budget before any snapshot record is seen.
 * @returns initialized trajectory accumulator at sequence `0`.
 */
export function createTrajectoryAccumulator(defaultBudgetTokens: number): CanvasTrajectoryAccumulator {
  return {
    nextSeq: 0,
    indexVersion: 0,
    unfoldCount: 0,
    foldCount: 0,
    evictCount: 0,
    pinCount: 0,
    noteCount: 0,
    peakUsedTokens: 0,
    finalUsedTokens: 0,
    budgetTokens: defaultBudgetTokens,
    openEntries: 0,
    sourceUnfoldedPaths: new Set<string>(),
    steps: [],
  }
}

/**
 * Advance `acc` over newly appended Session events from `acc.nextSeq` to `session.seq`.
 * @param acc - mutable trajectory accumulator for `session`.
 * @param session - Session providing committed events.
 */
export function advanceTrajectoryAccumulator(acc: CanvasTrajectoryAccumulator, session: Session): void {
  for (let i = acc.nextSeq; i < session.seq; i += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(i as SessionSeq) as SessionEvent
    const record = pluginRecordOf(event)
    if (record === undefined) continue

    if (record.type === CANVAS_SNAPSHOT_RECORD) {
      const data = record.data as CanvasSnapshotEvent
      const { action, target, state } = data
      acc.indexVersion = state.indexVersion
      acc.budgetTokens = state.budgetTokens
      acc.finalUsedTokens = state.usedTokens
      if (state.usedTokens > acc.peakUsedTokens) acc.peakUsedTokens = state.usedTokens
      let openEntries = 0
      for (const key in state.entries) {
        const entry = state.entries[key]
        /* v8 ignore next -- own enumerable property from record lookup is always defined. */
        if (entry === undefined) continue
        openEntries += 1
        if (entry.level !== 'source') continue
        if (entry.span !== undefined) acc.sourceUnfoldedPaths.add(entry.span.path)
        const derived = collectSourcePathsFromNodeId(entry.node)
        if (derived !== undefined) acc.sourceUnfoldedPaths.add(derived)
      }
      acc.openEntries = openEntries

      if (action === 'unfold' || action === 'focus') acc.unfoldCount += 1
      else if (action === 'fold') acc.foldCount += 1
      else if (action === 'evict' || action === 'epoch') acc.evictCount += 1
      else if (action === 'pin' || action === 'unpin') acc.pinCount += 1

      acc.steps.push({
        seq: record.seq,
        action,
        usedTokens: state.usedTokens,
        budgetTokens: state.budgetTokens,
        openEntries: acc.openEntries,
        ...(target === undefined ? {} : { target }),
      })
    } else if (record.type === CANVAS_NOTE_RECORD) {
      const data = record.data as CanvasNoteEvent
      acc.noteCount += 1
      acc.steps.push({
        seq: record.seq,
        action: 'note',
        usedTokens: acc.finalUsedTokens,
        budgetTokens: acc.budgetTokens,
        openEntries: acc.openEntries,
        noteText: data.text,
        ...(data.node === undefined ? {} : { target: data.node }),
      })
    }
  }
  acc.nextSeq = session.seq
}

/**
 * Materialize an immutable {@link CanvasTrajectory} from an accumulator and edited file list.
 * @param acc - trajectory accumulator advanced to the current Session sequence.
 * @param session - Session identifier source.
 * @param editedFiles - workspace-relative paths modified during the task.
 * @returns structured {@link CanvasTrajectory}.
 */
export function buildCanvasTrajectory(
  acc: CanvasTrajectoryAccumulator,
  session: Session,
  editedFiles: readonly string[] = [],
): CanvasTrajectory {
  const normalizedEdited = [...new Set(editedFiles.map(p => p.replaceAll('\\', '/').trim()).filter(p => p.length > 0))]
  const editedFilesHitInView = normalizedEdited.filter(p => acc.sourceUnfoldedPaths.has(p))
  const contextHitRate = normalizedEdited.length === 0
    ? 1
    : Math.round((editedFilesHitInView.length / normalizedEdited.length) * 1000) / 1000

  return {
    sessionId: String(session.id),
    indexVersion: acc.indexVersion,
    totalSteps: acc.steps.length,
    unfoldCount: acc.unfoldCount,
    foldCount: acc.foldCount,
    evictCount: acc.evictCount,
    pinCount: acc.pinCount,
    noteCount: acc.noteCount,
    peakUsedTokens: acc.peakUsedTokens,
    finalUsedTokens: acc.finalUsedTokens,
    budgetTokens: acc.budgetTokens,
    editedFiles: normalizedEdited,
    editedFilesHitInView,
    contextHitRate,
    steps: [...acc.steps],
  }
}

/**
 * Extract a lossless {@link CanvasTrajectory} from `session`'s committed `plugin:canvas/*` records.
 * @param session - Session whose committed log is scanned in sequence order.
 * @param defaultBudgetTokens - fallback budget when the Session has no snapshot record yet.
 * @param editedFiles - optional workspace-relative paths modified during the task.
 * @returns structured {@link CanvasTrajectory}.
 */
export function extractCanvasTrajectory(
  session: Session,
  defaultBudgetTokens: number,
  editedFiles: readonly string[] = [],
): CanvasTrajectory {
  const acc = createTrajectoryAccumulator(defaultBudgetTokens)
  advanceTrajectoryAccumulator(acc, session)
  return buildCanvasTrajectory(acc, session, editedFiles)
}
