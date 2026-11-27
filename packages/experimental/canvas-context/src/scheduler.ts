/**
 * Pure soft-budget eviction scoring and compact `<canvas-view>` / `<canvas-eviction>`
 * formatters for `@deepseek-ai/dsh-canvas-context`.
 *
 * @module @deepseek-ai/dsh-canvas-context/scheduler
 */

import type {
  CanvasEvictionEntry,
  CanvasNodeId,
  CanvasViewEntry,
  CanvasViewState,
} from '@deepseek-ai/dsh-canvas'

/** One planned eviction step produced by {@link planBudgetEvictions}. */
export interface PlannedEviction {
  readonly entry: CanvasViewEntry
  readonly nextLevel: 'symbol' | 'map'
  readonly nextTokens: number
  readonly freedTokens: number
  readonly reason: string
}

function matchesProtectedTerms(entry: CanvasViewEntry, terms: readonly string[]): boolean {
  if (terms.length === 0) return false
  const haystack = `${entry.node} ${entry.span?.path ?? ''}`.toLowerCase()
  return terms.some(term => term.length >= 3 && haystack.includes(term))
}

/**
 * Hysteresis bounds for one budget pass: eviction starts only above `triggerTokens` and demotes
 * until the working set falls to `targetTokens`, so a set hovering near the budget is not
 * re-demoted (and the prompt prefix re-invalidated) on every step.
 */
export interface BudgetEvictionLimits {
  /** Working-set size above which demotion starts. Defaults to `view.budgetTokens`. */
  readonly triggerTokens?: number
  /** Working-set size demotion aims to reach. Defaults to `view.budgetTokens`. */
  readonly targetTokens?: number
}

/**
 * Select cold unpinned entries to demote once the working set exceeds `limits.triggerTokens`,
 * until it fits within `limits.targetTokens` (both default to `view.budgetTokens`).
 * Entries are ranked by LRU recency, minimum graph distance from active focus nodes, and
 * active task/goal mention protection. Pinned entries are never evicted.
 * @param view - current projected canvas view state.
 * @param distances - minimum hop distance from active focus keyed by node identifier (`-1` when unreachable).
 * @param protectedTerms - lowercased keywords from active todos or goals that boost retention.
 * @param limits - optional hysteresis trigger and target sizes.
 * @returns ordered demotion plan.
 */
export function planBudgetEvictions(
  view: CanvasViewState,
  distances: ReadonlyMap<CanvasNodeId, number>,
  protectedTerms: readonly string[],
  limits: BudgetEvictionLimits = {},
): readonly PlannedEviction[] {
  const triggerTokens = limits.triggerTokens ?? view.budgetTokens
  const targetTokens = Math.min(limits.targetTokens ?? view.budgetTokens, triggerTokens)
  if (view.usedTokens <= triggerTokens) return []

  const candidates = Object.values(view.entries)
    .filter(entry => !entry.pinned)
    .map((entry) => {
      const dist = distances.get(entry.node) ?? -1
      const reachable = Number.isFinite(dist) && dist >= 0
      const distancePenalty = reachable ? dist * -10 : -100
      const taskBonus = matchesProtectedTerms(entry, protectedTerms) ? 1000 : 0
      const score = entry.lastAccessStep * 5 + distancePenalty + taskBonus
      return { entry, dist: reachable ? dist : -1, score }
    })
    .sort((a, b) => a.score - b.score || a.entry.lastAccessStep - b.entry.lastAccessStep || a.entry.node.localeCompare(b.entry.node))

  const plan: PlannedEviction[] = []
  let remainingTokens = view.usedTokens

  for (const { entry, dist } of candidates) {
    if (remainingTokens <= targetTokens) break
    const distLabel = dist < 0 ? 'unreachable from focus' : `distance ${String(dist)} from focus`
    if (entry.level === 'source') {
      const nextTokens = Math.min(Math.max(40, Math.round(entry.tokens * 0.25)), entry.tokens)
      const freedTokens = entry.tokens - nextTokens
      if (freedTokens > 0) {
        remainingTokens -= freedTokens
        plan.push({
          entry,
          nextLevel: 'symbol',
          nextTokens,
          freedTokens,
          reason: `LRU step ${String(entry.lastAccessStep)}, ${distLabel}`,
        })
        continue
      }
    }
    remainingTokens -= entry.tokens
    plan.push({
      entry,
      nextLevel: 'map',
      nextTokens: 0,
      freedTokens: entry.tokens,
      reason: `LRU step ${String(entry.lastAccessStep)}, ${distLabel}`,
    })
  }

  return plan
}

/**
 * Format a compact `<canvas-eviction>` notice summarizing soft-evicted nodes.
 * @param evicted - demoted entries from one budget pass.
 * @returns formatted notice, or `undefined` when nothing was evicted.
 */
export function formatEvictionNotice(evicted: readonly CanvasEvictionEntry[]): string | undefined {
  if (evicted.length === 0) return undefined
  const lines = evicted.map(
    item => `- ${item.node}: ${item.fromLevel} -> ${item.toLevel} (-${String(item.freedTokens)} tok; ${item.reason})`,
  )
  return `<canvas-eviction count="${String(evicted.length)}">\n${lines.join('\n')}\n</canvas-eviction>`
}

/**
 * Render a deterministic plain-text `<canvas-view>` overview of opened nodes, focus, and notes.
 * @param view - current projected canvas view state.
 * @returns formatted overview text.
 */
export function formatCanvasView(view: CanvasViewState): string {
  const entries = Object.values(view.entries).sort(
    (a, b) => b.lastAccessStep - a.lastAccessStep || a.node.localeCompare(b.node),
  )
  const lines: string[] = [
    `<canvas-view indexVersion="${String(view.indexVersion)}" budget="${String(view.usedTokens)}/${String(view.budgetTokens)}" entries="${String(entries.length)}">`,
  ]
  if (view.focus.length > 0) {
    lines.push(`focus: ${view.focus.join(', ')}`)
  }
  if (entries.length === 0) {
    lines.push('opened: (none)')
  } else {
    lines.push('opened:')
    for (const entry of entries) {
      const pinTag = entry.pinned ? ' [pinned]' : ''
      const spanTag = entry.span === undefined
        ? ''
        : ` (${entry.span.path}:${String(entry.span.startLine)}-${String(entry.span.endLine)})`
      lines.push(
        `  - ${entry.node} [${entry.level}] ${String(entry.tokens)} tok${pinTag}${spanTag} — ${entry.reason}`,
      )
    }
  }
  if (view.notes.length > 0) {
    lines.push('notes:')
    for (const note of view.notes) {
      const target = note.node === undefined ? '' : ` (${note.node})`
      lines.push(`  - [${note.author}]${target} ${note.text}`)
    }
  }
  lines.push('</canvas-view>')
  return lines.join('\n')
}

/**
 * Remove per-edit counters (`v=`, `modules=`, `symbols=`) from the `<canvas-map>` header so the
 * prompt section only changes when block-level content (contracts, dependencies, summaries) changes.
 * @param mapText - rendered L0/L1 map from `ctx.canvas.getSnapshot`.
 * @returns prompt-stable map text.
 */
export function stableMapText(mapText: string): string {
  return mapText.replace(/^[^\n]*/u, head => head.replaceAll(/ (?:v|modules|symbols)=\d+/gu, ''))
}
