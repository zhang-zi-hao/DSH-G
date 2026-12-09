/**
 * Attention-guided Epoch multi-resolution coarsening planner, shell/search log compressors,
 * and `<canvas-view>` / `<canvas-eviction>` formatters for `@deepseek-ai/dsh-canvas-context`.
 *
 * @module @deepseek-ai/dsh-canvas-context/scheduler
 */

import type {
  CanvasEvictionEntry,
  CanvasNodeId,
  CanvasViewEntry,
  CanvasViewState,
} from '@deepseek-ai/dsh-canvas'

/** One planned coarsening step produced by {@link planBudgetEvictions}. */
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
 * Hysteresis and attention parameters for one Epoch or working-set coarsening pass.
 */
export interface BudgetEvictionLimits {
  /** Working-set size above which demotion starts. Defaults to `view.budgetTokens`. */
  readonly triggerTokens?: number
  /** Working-set size demotion aims to reach. Defaults to `view.budgetTokens`. */
  readonly targetTokens?: number
  /** Optional PPR attention distribution (`nodeId -> [0, 1]`); hot nodes (`>= hotAttentionFloor`) resist coarsening. */
  readonly attention?: Readonly<Record<string, number>>
  /** PPR attention floor above which hot nodes resist coarsening during Epoch sweeps. Defaults to `0.65`. */
  readonly hotAttentionFloor?: number
  /** Force coarsening of cold entries even when `view.usedTokens <= triggerTokens` (used during global Epoch sweeps). */
  readonly forceEpoch?: boolean
}

const DIAGNOSTIC_LINE_RE = /\b(?:error|Error|ERROR|FAIL|FAILED|Traceback|Exception|AssertionError|panic|fatal|warning:)\b|^\s*File\s+"/u

/**
 * Select cold unpinned entries to coarsen by Personalized PageRank attention $a_t(v)$, LRU recency,
 * graph distance from active focus, and active task/note protection. Pinned entries are never evicted.
 * @param view - current projected canvas view state.
 * @param distances - minimum hop distance from active focus keyed by node identifier (`-1` or `Infinity` when unreachable).
 * @param protectedTerms - lowercased keywords from notes, todos, or goals that boost retention.
 * @param limits - optional hysteresis bounds and PPR attention weights.
 * @returns ordered coarsening plan.
 */
export function planBudgetEvictions(
  view: CanvasViewState,
  distances: ReadonlyMap<CanvasNodeId, number>,
  protectedTerms: readonly string[],
  limits: BudgetEvictionLimits = {},
): readonly PlannedEviction[] {
  const triggerTokens = limits.triggerTokens ?? view.budgetTokens
  const targetTokens = Math.min(limits.targetTokens ?? view.budgetTokens, triggerTokens)
  if (!limits.forceEpoch && view.usedTokens <= triggerTokens) return []

  const attention = limits.attention ?? view.attention ?? {}
  const hotAttentionFloor = limits.hotAttentionFloor ?? 0.65
  const candidates = Object.values(view.entries)
    .filter(entry => !entry.pinned)
    .map((entry) => {
      const attn = attention[entry.node] ?? 0
      const dist = distances.get(entry.node) ?? -1
      const reachable = Number.isFinite(dist) && dist >= 0
      const distancePenalty = reachable ? dist * -10 : -100
      const taskBonus = matchesProtectedTerms(entry, protectedTerms) ? 500 : 0
      const attnBonus = Math.round(attn * 800)
      const score = entry.lastAccessStep * 5 + distancePenalty + taskBonus + attnBonus
      return { entry, dist: reachable ? dist : -1, attn, score }
    })
    // Skip hot focus nodes (`attn >= 0.65`) during global Epoch sweeps unless working set still exceeds target.
    .sort((a, b) => a.score - b.score || a.entry.lastAccessStep - b.entry.lastAccessStep || a.entry.node.localeCompare(b.entry.node))

  const plan: PlannedEviction[] = []
  let remainingTokens = view.usedTokens

  for (const { entry, dist, attn } of candidates) {
    if (!limits.forceEpoch && remainingTokens <= targetTokens) break
    if (limits.forceEpoch && attn >= hotAttentionFloor && remainingTokens <= targetTokens) continue

    const distLabel = dist < 0 ? 'unreachable from focus' : `distance ${String(dist)} from focus`
    const rationale = `a=${attn.toFixed(2)}, LRU step ${String(entry.lastAccessStep)}, ${distLabel}`

    if (entry.level === 'source' && attn >= 0.15) {
      const nextTokens = Math.min(Math.max(40, Math.round(entry.tokens * 0.25)), entry.tokens)
      const freedTokens = entry.tokens - nextTokens
      if (freedTokens > 0) {
        remainingTokens -= freedTokens
        plan.push({
          entry,
          nextLevel: 'symbol',
          nextTokens,
          freedTokens,
          reason: rationale,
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
      reason: rationale,
    })
  }

  return plan
}

/**
 * Coarsen an oversized shell/command (`pwsh`, `bash`, `run_code`) text output during an Epoch sweep,
 * preserving the header, all error/traceback lines, and the tail while collapsing noisy middle output.
 * @param text - raw command output text.
 * @param thresholdChars - minimum character length before coarsening applies.
 * @returns coarsened output string, or `undefined` when already compact.
 */
export function coarsenShellToolText(text: string, thresholdChars = 2_400): string | undefined {
  if (text.length <= thresholdChars || text.includes('[canvas-epoch:')) return undefined
  const lines = text.split('\n')
  if (lines.length <= 36) return undefined

  const head = lines.slice(0, 12)
  const tail = lines.slice(-16)
  const middle = lines.slice(12, -16)
  const diagnostics = middle.filter(line => DIAGNOSTIC_LINE_RE.test(line)).slice(0, 24)
  const omittedCount = middle.length - diagnostics.length
  if (omittedCount <= 4) return undefined

  const parts = [
    ...head,
    ...(diagnostics.length > 0
      ? [`... [canvas-epoch: preserved ${String(diagnostics.length)} diagnostic line(s) from ${String(middle.length)} middle lines] ...`, ...diagnostics]
      : []),
    `... [canvas-epoch: ${String(omittedCount)} verbose shell output lines coarsened] ...`,
    ...tail,
  ]
  const joined = parts.join('\n')
  return joined.length < text.length * 0.85 ? joined : undefined
}

/**
 * Coarsen an oversized `grep` or `glob` output during an Epoch sweep, retaining leading matches and
 * a compact count marker.
 * @param text - raw search tool output text.
 * @param thresholdChars - minimum character length before coarsening applies.
 * @returns coarsened search output, or `undefined` when already compact.
 */
export function coarsenSearchToolText(text: string, thresholdChars = 2_000): string | undefined {
  if (text.length <= thresholdChars || text.includes('[canvas-epoch:')) return undefined
  const lines = text.split('\n')
  if (lines.length <= 24) return undefined
  const head = lines.slice(0, 16)
  const omitted = lines.length - 16
  const candidate = `${head.join('\n')}\n... [canvas-epoch: ${String(omitted)} older search result lines coarsened; use canvas_focus(query) to inspect]`
  return candidate.length < text.length * 0.85 ? candidate : undefined
}

/**
 * Coarsen an oversized unpinned `read` output during an Epoch sweep, retaining the `<path>` header,
 * leading lines, and trailing lines while collapsing the middle.
 * @param text - raw `read` tool output text.
 * @param thresholdChars - minimum character length before coarsening applies.
 * @returns coarsened file read output, or `undefined` when already compact.
 */
export function coarsenReadToolText(text: string, thresholdChars = 2_400): string | undefined {
  if (text.length <= thresholdChars || text.includes('[canvas-epoch:')) return undefined
  const lines = text.split('\n')
  if (lines.length <= 36) return undefined
  const head = lines.slice(0, 16)
  const tail = lines.slice(-10)
  const omitted = lines.length - 26
  const candidate = [
    ...head,
    `... [canvas-epoch: ${String(omitted)} older file lines coarsened; call read(offset, limit) or canvas_focus(query) to re-inspect] ...`,
    ...tail,
  ].join('\n')
  return candidate.length < text.length * 0.85 ? candidate : undefined
}

/**
 * Format a compact `<canvas-eviction>` notice summarizing coarsened nodes.
 * @param evicted - coarsened entries from one sweep.
 * @returns formatted notice, or `undefined` when nothing was coarsened.
 */
export function formatEvictionNotice(evicted: readonly CanvasEvictionEntry[]): string | undefined {
  if (evicted.length === 0) return undefined
  const lines = evicted.map(
    item => `- ${item.node}: ${item.fromLevel} -> ${item.toLevel} (-${String(item.freedTokens)} tok; ${item.reason})`,
  )
  return `<canvas-eviction count="${String(evicted.length)}">\n${lines.join('\n')}\n</canvas-eviction>`
}

/**
 * Render a deterministic plain-text `<canvas-view>` overview of opened nodes, focus, top PPR
 * attention scores, and hash-anchored notes.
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
  if (view.attention !== undefined) {
    const topAttn = Object.entries(view.attention)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
    if (topAttn.length > 0) {
      lines.push(`attention: ${topAttn.map(([id, s]) => `${id}=${s.toFixed(2)}`).join(', ')}`)
    }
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
      const target = note.node === undefined
        ? ''
        : ` (${note.node}${note.contentHash === undefined ? '' : `@${note.contentHash.slice(0, 8)}`})`
      lines.push(`  - [${note.author}]${target} ${note.text}`)
    }
  }
  lines.push('</canvas-view>')
  return lines.join('\n')
}

/**
 * Remove per-edit counters (`v=`, `modules=`, `symbols=`) from the `<canvas-map>` header so
 * `<canvas-map>` runtime context only changes when block-level topology or summaries change.
 * @param mapText - rendered L0/L1 map from `ctx.canvas.getSnapshot`.
 * @returns prompt-stable map text.
 */
export function stableMapText(mapText: string): string {
  return mapText.replace(/^[^\n]*/u, head => head.replaceAll(/ (?:v|modules|symbols)=\d+/gu, ''))
}

/** Candidate surface replacement contributing token savings at a Session sequence. */
export interface AmortizedSurfaceCandidate {
  readonly seq: number
  readonly saved: number
}

/** Chosen suffix cut sequence for Epoch `SurfaceOp.replace` sweeps. */
export interface AmortizedSurfaceCut {
  readonly minSeq: number
  readonly batchSaved: number
  readonly invalidatedTailTokens: number
}

/**
 * Select the prefix-KV-cache-optimal suffix cut for Epoch `SurfaceOp.replace` rewrites.
 * Below `3 * epochTriggerTokens`, defers low-yield sweeps until suffix savings exceed both
 * `0.15 * budgetTokens` and `0.08 * invalidatedTailTokens`, then picks the cut maximizing
 * net token gain (`suffixSaved - floor(invalidatedTail * 0.08)`). At `>= 3 * epochTriggerTokens`,
 * trims negligible early outliers only when doing so retains `>= 85%` of total savings.
 * @param surfaceNodes - active surface nodes with their token counts.
 * @param candidates - candidate `SurfaceOp.replace` entries and estimated savings.
 * @param options - current budget, total Session tokens, and Epoch trigger threshold.
 * @returns chosen suffix cut, or `undefined` when the sweep should be deferred.
 */
export function selectAmortizedSurfaceCut(
  surfaceNodes: ReadonlyArray<{ readonly seq: number; readonly tokens: number }>,
  candidates: readonly AmortizedSurfaceCandidate[],
  options: {
    readonly budgetTokens: number
    readonly totalSessionTokens: number
    readonly epochTriggerTokens: number
    readonly cutAmortizationFactor?: number
  },
): AmortizedSurfaceCut | undefined {
  const amortization = options.cutAmortizationFactor ?? 0.08
  const savingsBySeq = new Map<number, number>()
  for (const cand of candidates) {
    savingsBySeq.set(cand.seq, (savingsBySeq.get(cand.seq) ?? 0) + cand.saved)
  }
  const sortedSeqs = [...savingsBySeq.keys()].sort((a, b) => a - b)
  if (sortedSeqs.length === 0) return undefined

  let isSorted = true
  for (let i = 1; i < surfaceNodes.length; i += 1) {
    if ((surfaceNodes[i] as { readonly seq: number }).seq < (surfaceNodes[i - 1] as { readonly seq: number }).seq) {
      isSorted = false
      break
    }
  }
  const sortedNodes = isSorted ? surfaceNodes : [...surfaceNodes].sort((a, b) => a.seq - b.seq)
  let nodeIdx = sortedNodes.length - 1
  let runningTailTokens = 0
  let suffixSaved = 0
  const cuts: AmortizedSurfaceCut[] = []

  for (let i = sortedSeqs.length - 1; i >= 0; i -= 1) {
    const seq = sortedSeqs[i] as number
    while (nodeIdx >= 0 && (sortedNodes[nodeIdx] as { readonly seq: number }).seq > seq) {
      runningTailTokens += (sortedNodes[nodeIdx] as { readonly tokens: number }).tokens
      nodeIdx -= 1
    }
    const savedHere = savingsBySeq.get(seq) as number
    const invalidatedTailTokens = Math.max(0, runningTailTokens - suffixSaved)
    suffixSaved += savedHere
    cuts.push({ minSeq: seq, batchSaved: suffixSaved, invalidatedTailTokens })
  }
  cuts.reverse()

  if (options.totalSessionTokens >= options.epochTriggerTokens * 3) {
    let chosen = cuts[0] as AmortizedSurfaceCut
    const totalSaved = chosen.batchSaved
    for (let i = 0; i < cuts.length - 1; i += 1) {
      const cur = cuts[i] as AmortizedSurfaceCut
      const next = cuts[i + 1] as AmortizedSurfaceCut
      const marginalSaved = cur.batchSaved - next.batchSaved
      const gapTokens = Math.max(0, cur.invalidatedTailTokens - next.invalidatedTailTokens - next.batchSaved + marginalSaved)
      if (marginalSaved >= Math.floor(gapTokens * amortization) || next.batchSaved < totalSaved * 0.85) break
      chosen = next
    }
    return chosen
  }

  let best: AmortizedSurfaceCut | undefined
  let bestNetGain = Number.NEGATIVE_INFINITY
  for (const cut of cuts) {
    const minBatchSavings = Math.max(
      Math.floor(options.budgetTokens * 0.15),
      Math.floor(cut.invalidatedTailTokens * amortization),
    )
    if (cut.batchSaved < minBatchSavings) continue
    const netGain = cut.batchSaved - Math.floor(cut.invalidatedTailTokens * amortization)
    if (netGain > bestNetGain) {
      bestNetGain = netGain
      best = cut
    }
  }
  return best
}
