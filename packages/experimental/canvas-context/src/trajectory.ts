/**
 * Lossless `CanvasTrajectory` exporter reconstructing unfold/fold/evict/pin/note sequences
 * and edited-file context hit rate from committed `Session` events.
 *
 * @module @deepseek-ai/dsh-canvas-context/trajectory
 */

import type { CanvasTrajectory, CanvasTrajectoryStep } from '@deepseek-ai/dsh-canvas'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'

function collectSourcePathsFromNodeId(nodeId: string): string | undefined {
  if (nodeId.startsWith('mod:')) return nodeId.slice('mod:'.length)
  if (nodeId.startsWith('sym:') || nodeId.startsWith('seg:')) {
    const rest = nodeId.slice(4)
    const hash = rest.indexOf('#')
    return hash === -1 ? rest : rest.slice(0, hash)
  }
  return undefined
}

/**
 * Extract a lossless {@link CanvasTrajectory} from `session`'s committed `canvas/snapshot`
 * and `canvas/note` log events.
 * @param session - Session whose committed log is scanned in sequence order.
 * @param defaultBudgetTokens - fallback budget when the Session has no `canvas/snapshot` yet.
 * @param editedFiles - optional workspace-relative paths modified during the task.
 * @returns structured {@link CanvasTrajectory}.
 */
export function extractCanvasTrajectory(
  session: Session,
  defaultBudgetTokens: number,
  editedFiles: readonly string[] = [],
): CanvasTrajectory {
  const steps: CanvasTrajectoryStep[] = []
  const sourceUnfoldedPaths = new Set<string>()
  let indexVersion = 0
  let unfoldCount = 0
  let foldCount = 0
  let evictCount = 0
  let pinCount = 0
  let noteCount = 0
  let peakUsedTokens = 0
  let finalUsedTokens = 0
  let budgetTokens = defaultBudgetTokens
  let openEntries = 0

  for (let i = 0; i < session.seq; i += 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read, same as tool-result-pruner.
    const event = session.eventAt(i as SessionSeq)
    if (event === undefined) continue
    if (event.type === 'canvas/snapshot') {
      const { action, target, state } = event.data
      indexVersion = state.indexVersion
      budgetTokens = state.budgetTokens
      finalUsedTokens = state.usedTokens
      if (state.usedTokens > peakUsedTokens) peakUsedTokens = state.usedTokens
      openEntries = Object.keys(state.entries).length

      if (action === 'unfold') unfoldCount += 1
      else if (action === 'fold') foldCount += 1
      else if (action === 'evict') evictCount += 1
      else if (action === 'pin' || action === 'unpin') pinCount += 1

      for (const entry of Object.values(state.entries)) {
        if (entry.level !== 'source') continue
        if (entry.span !== undefined) sourceUnfoldedPaths.add(entry.span.path)
        const derived = collectSourcePathsFromNodeId(entry.node)
        if (derived !== undefined) sourceUnfoldedPaths.add(derived)
      }

      steps.push({
        seq: event.seq,
        action,
        usedTokens: state.usedTokens,
        budgetTokens: state.budgetTokens,
        openEntries,
        ...(target === undefined ? {} : { target }),
      })
    } else if (event.type === 'canvas/note') {
      noteCount += 1
      steps.push({
        seq: event.seq,
        action: 'note',
        usedTokens: finalUsedTokens,
        budgetTokens,
        openEntries,
        noteText: event.data.text,
        ...(event.data.node === undefined ? {} : { target: event.data.node }),
      })
    }
  }

  const normalizedEdited = [...new Set(editedFiles.map(p => p.replaceAll('\\', '/').trim()).filter(p => p.length > 0))]
  const editedFilesHitInView = normalizedEdited.filter(p => sourceUnfoldedPaths.has(p))
  const contextHitRate = normalizedEdited.length === 0
    ? 1
    : Math.round((editedFilesHitInView.length / normalizedEdited.length) * 1000) / 1000

  return {
    sessionId: String(session.id),
    indexVersion,
    totalSteps: steps.length,
    unfoldCount,
    foldCount,
    evictCount,
    pinCount,
    noteCount,
    peakUsedTokens,
    finalUsedTokens,
    budgetTokens,
    editedFiles: normalizedEdited,
    editedFilesHitInView,
    contextHitRate,
    steps,
  }
}
