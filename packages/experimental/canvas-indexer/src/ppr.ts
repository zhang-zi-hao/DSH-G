/**
 * Personalized PageRank (PPR) spreading-activation attention engine and 1-step multi-resolution
 * frustum slice assembler (`canvas_focus`) for `@deepseek-ai/dsh-canvas-indexer`.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/ppr
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type {
  CanvasEdgeType,
  CanvasFocusResult,
  CanvasFocusSeed,
  CanvasFocusSliceItem,
  CanvasFocusSpec,
  CanvasNode,
  CanvasNodeId,
  CanvasSearchResult,
  CanvasSearchSpec,
  CanvasUnfoldLevel,
} from '@deepseek-ai/dsh-canvas'
import { defined, estimateTokens } from './facts.ts'
import { executeUnfold, type GraphReadView } from './render.ts'

/**
 * Precomputed Compressed Sparse Row (CSR) Personalized PageRank transition graph for a workspace
 * index version, enabling allocation-free TypedArray power iteration across repeated queries.
 */
export interface PprCsrGraph {
  readonly nodeIds: readonly CanvasNodeId[]
  readonly idxById: ReadonlyMap<CanvasNodeId, number>
  readonly parentIdx: Int32Array
  readonly bottomUpOrder: Int32Array
  readonly rowPtr: Int32Array
  readonly colIdx: Int32Array
  readonly normWeight: Float64Array
  readonly danglingIndices: Int32Array
  /** Reusable scratch vector for allocation-free synchronous power iteration. */
  readonly scoresBuf: Float64Array
  /** Reusable scratch vector for allocation-free synchronous power iteration. */
  readonly nextBuf: Float64Array
}

/** Graph view extended with lexical/symbol search and optional cached CSR transition structure. */
export interface SearchableGraphView extends GraphReadView {
  allNodes(): readonly CanvasNode[]
  allEdges(): readonly { readonly from: CanvasNodeId; readonly to: CanvasNodeId; readonly type: CanvasEdgeType; readonly weight: number }[]
  search(spec: CanvasSearchSpec): CanvasSearchResult
  getPprCsr?(): PprCsrGraph
}

const EDGE_FLOW_WEIGHT: Readonly<Record<CanvasEdgeType, number>> = {
  calls: 1.0,
  inherits: 0.9,
  dataflow: 0.85,
  imports: 0.75,
  tests: 0.55,
  contains: 0.35,
}

const LEVEL_RANK: Readonly<Record<CanvasUnfoldLevel, number>> = {
  block: 1,
  boundary: 2,
  module: 3,
  symbol: 4,
  source: 5,
}

function hierarchyRollDepth(node: CanvasNode): number {
  switch (node.kind) {
    case 'segment':
      return 5
    case 'function':
      return node.parent?.startsWith('sym:') ? 4 : 3
    case 'class':
      return 2
    case 'module':
      return 1
    case 'block':
    case 'system':
      return 0
  }
}

/**
 * Compile non-system workspace nodes, directed edges, and hyperedges into a flat CSR TypedArray graph
 * with normalized outgoing transition probabilities and bottom-up parent-roll ordering.
 * @param allNodes - workspace nodes (may include `sys:`, which is excluded).
 * @param allEdges - directed weighted edges.
 * @param hyperedges - shared-resource hyperedges.
 * @returns compiled {@link PprCsrGraph}.
 */
export function buildPprCsrGraph(
  allNodes: readonly CanvasNode[],
  allEdges: readonly { readonly from: CanvasNodeId; readonly to: CanvasNodeId; readonly type: CanvasEdgeType; readonly weight: number }[],
  hyperedges: readonly { readonly members: ReadonlyArray<{ readonly node: CanvasNodeId }> }[],
): PprCsrGraph {
  const nodes = allNodes.filter(n => n.kind !== 'system')
  const n = nodes.length
  const nodeIds = new Array<CanvasNodeId>(n)
  const idxById = new Map<CanvasNodeId, number>()
  for (let i = 0; i < n; i += 1) {
    const id = defined(nodes[i]).id
    nodeIds[i] = id
    idxById.set(id, i)
  }

  const parentIdx = new Int32Array(n).fill(-1)
  const orderPairs: Array<{ readonly idx: number; readonly depth: number }> = []
  for (let i = 0; i < n; i += 1) {
    const node = defined(nodes[i])
    if (node.parent !== null) {
      const p = idxById.get(node.parent)
      if (p !== undefined) parentIdx[i] = p
    }
    orderPairs.push({ idx: i, depth: hierarchyRollDepth(node) })
  }
  orderPairs.sort((a, b) => b.depth - a.depth || a.idx - b.idx)
  const bottomUpOrder = new Int32Array(n)
  for (let i = 0; i < n; i += 1) {
    bottomUpOrder[i] = defined(orderPairs[i]).idx
  }

  const outCounts = new Int32Array(n)
  const outTotals = new Float64Array(n)
  const validEdges: Array<{ readonly u: number; readonly v: number; readonly fwd: number; readonly rev: number }> = []
  for (const edge of allEdges) {
    const u = idxById.get(edge.from)
    const v = idxById.get(edge.to)
    if (u === undefined || v === undefined) continue
    const baseW = EDGE_FLOW_WEIGHT[edge.type] * Math.log2(edge.weight + 1)
    const revW = edge.type === 'contains' ? baseW * 0.8 : baseW * 0.65
    validEdges.push({ u, v, fwd: baseW, rev: revW })
    outCounts[u] = defined(outCounts[u]) + 1
    outCounts[v] = defined(outCounts[v]) + 1
    outTotals[u] = defined(outTotals[u]) + baseW
    outTotals[v] = defined(outTotals[v]) + revW
  }

  const validHyperGroups: number[][] = []
  for (const he of hyperedges) {
    const members = he.members
      .map(m => idxById.get(m.node))
      .filter((idx): idx is number => idx !== undefined)
    if (members.length < 2) continue
    validHyperGroups.push(members)
    if (members.length <= 16) {
      const degDelta = members.length - 1
      for (const mIdx of members) {
        outCounts[mIdx] = defined(outCounts[mIdx]) + degDelta
        outTotals[mIdx] = defined(outTotals[mIdx]) + degDelta * 0.6
      }
    } else {
      // Bound large hyperedge cliques to a star+ring backbone (O(K) instead of O(K^2)).
      const scaled = (0.6 * 16) / members.length
      const anchor = defined(members[0])
      for (let i = 1; i < members.length; i += 1) {
        const cur = defined(members[i])
        const prev = defined(members[i - 1])
        outCounts[anchor] = defined(outCounts[anchor]) + 1
        outCounts[cur] = defined(outCounts[cur]) + 1
        outTotals[anchor] = defined(outTotals[anchor]) + scaled
        outTotals[cur] = defined(outTotals[cur]) + scaled
        if (prev !== anchor) {
          outCounts[prev] = defined(outCounts[prev]) + 1
          outCounts[cur] = defined(outCounts[cur]) + 1
          outTotals[prev] = defined(outTotals[prev]) + scaled
          outTotals[cur] = defined(outTotals[cur]) + scaled
        }
      }
    }
  }

  const rowPtr = new Int32Array(n + 1)
  const dangling: number[] = []
  for (let u = 0; u < n; u += 1) {
    rowPtr[u + 1] = defined(rowPtr[u]) + defined(outCounts[u])
    if (defined(outTotals[u]) === 0) dangling.push(u)
  }
  const totalTransitions = defined(rowPtr[n])
  const colIdx = new Int32Array(totalTransitions)
  const normWeight = new Float64Array(totalTransitions)
  const cursor = new Int32Array(rowPtr.subarray(0, n))

  const pushCsr = (u: number, v: number, rawW: number): void => {
    const pos = defined(cursor[u])
    cursor[u] = pos + 1
    colIdx[pos] = v
    normWeight[pos] = rawW / defined(outTotals[u])
  }

  for (const edge of validEdges) {
    pushCsr(edge.u, edge.v, edge.fwd)
    pushCsr(edge.v, edge.u, edge.rev)
  }
  for (const group of validHyperGroups) {
    if (group.length <= 16) {
      for (let i = 0; i < group.length; i += 1) {
        const a = defined(group[i])
        for (let j = i + 1; j < group.length; j += 1) {
          const b = defined(group[j])
          pushCsr(a, b, 0.6)
          pushCsr(b, a, 0.6)
        }
      }
    } else {
      const scaled = (0.6 * 16) / group.length
      const anchor = defined(group[0])
      for (let i = 1; i < group.length; i += 1) {
        const cur = defined(group[i])
        const prev = defined(group[i - 1])
        pushCsr(anchor, cur, scaled)
        pushCsr(cur, anchor, scaled)
        if (prev !== anchor) {
          pushCsr(prev, cur, scaled)
          pushCsr(cur, prev, scaled)
        }
      }
    }
  }

  return {
    nodeIds,
    idxById,
    parentIdx,
    bottomUpOrder,
    rowPtr,
    colIdx,
    normWeight,
    danglingIndices: Int32Array.from(dangling),
    scoresBuf: new Float64Array(n),
    nextBuf: new Float64Array(n),
  }
}

function clampLevel(desired: CanvasUnfoldLevel, ceiling: CanvasUnfoldLevel): CanvasUnfoldLevel {
  return LEVEL_RANK[desired] <= LEVEL_RANK[ceiling] ? desired : ceiling
}

/**
 * Compute Personalized PageRank (PPR) attention scores $a_t(v) \in [0, 1]$ across all nodes in
 * `view` from weighted node and query seeds.
 * @param view - searchable workspace graph view.
 * @param workspaceRoot - canonical workspace root path.
 * @param seeds - weighted node or free-text seeds.
 * @param options - optional damping factor (`(0, 1)`), iteration count, output cap, and signal.
 * @returns normalized attention score map (`nodeId -> score in [0, 1]`) for non-system nodes.
 */
export function computeGraphAttention(
  view: SearchableGraphView,
  workspaceRoot: string,
  seeds: readonly CanvasFocusSeed[],
  options?: {
    readonly damping?: number
    readonly iterations?: number
    readonly limit?: number
    readonly signal?: AbortSignal
  },
): Readonly<Record<string, number>> {
  options?.signal?.throwIfAborted()
  const seedWeights = new Map<CanvasNodeId, number>()
  const addSeed = (id: CanvasNodeId, weight: number): void => {
    if (weight <= 0 || id === 'sys:') return
    if (view.getNode(id) === undefined) return
    seedWeights.set(id, (seedWeights.get(id) ?? 0) + weight)
  }

  for (const seed of seeds) {
    const baseWeight = seed.weight ?? 1
    if (!Number.isFinite(baseWeight) || baseWeight <= 0) continue
    if (seed.node !== undefined) {
      addSeed(seed.node, baseWeight)
    }
    if (seed.query !== undefined && seed.query.trim().length > 0) {
      const hits = view.search({
        workspaceRoot,
        query: seed.query.trim(),
        kinds: [],
        limit: 8,
        mode: 'hybrid',
      }).hits
      const rawTop = hits[0]?.score ?? 1
      const topScore = rawTop > 0 ? rawTop : 1
      for (let i = 0; i < hits.length; i += 1) {
        const hit = defined(hits[i])
        addSeed(hit.id, baseWeight * (hit.score / topScore) * Math.pow(0.8, i))
      }
    }
  }

  if (seedWeights.size === 0) return {}

  const csr = view.getPprCsr !== undefined
    ? view.getPprCsr()
    : buildPprCsrGraph(view.allNodes(), view.allEdges(), view.getHyperedges())
  const {
    nodeIds, idxById, parentIdx, bottomUpOrder, rowPtr, colIdx, normWeight, danglingIndices, scoresBuf, nextBuf,
  } = csr
  const n = nodeIds.length
  /* v8 ignore next -- seedWeights non-empty already guarantees non-system nodes exist in the graph. */
  if (n === 0) return {}

  const seedIdxList = new Int32Array(seedWeights.size)
  const seedProbList = new Float64Array(seedWeights.size)
  let seedSum = 0
  let sPos = 0
  for (const [id, w] of seedWeights) {
    seedIdxList[sPos] = defined(idxById.get(id))
    seedProbList[sPos] = w
    seedSum += w
    sPos += 1
  }

  let scores = scoresBuf
  let next = nextBuf
  scores.fill(0)
  for (let k = 0; k < seedIdxList.length; k += 1) {
    const prob = defined(seedProbList[k]) / seedSum
    seedProbList[k] = prob
    scores[defined(seedIdxList[k])] = prob
  }

  const rawDamping = options?.damping
  const damping = rawDamping !== undefined && Number.isFinite(rawDamping)
    ? Math.min(0.95, Math.max(0.1, rawDamping))
    : 0.85
  const rawIterations = options?.iterations
  const iterations = rawIterations !== undefined && Number.isFinite(rawIterations)
    ? Math.max(4, Math.min(40, Math.trunc(rawIterations)))
    : 20

  for (let iter = 0; iter < iterations; iter += 1) {
    options?.signal?.throwIfAborted()
    let danglingMass = 0
    for (let d = 0; d < danglingIndices.length; d += 1) {
      danglingMass += defined(scores[defined(danglingIndices[d])])
    }
    const baseFactor = 1 - damping + damping * danglingMass
    next.fill(0)
    for (let k = 0; k < seedIdxList.length; k += 1) {
      const sIdx = defined(seedIdxList[k])
      next[sIdx] = defined(next[sIdx]) + baseFactor * defined(seedProbList[k])
    }
    for (let u = 0; u < n; u += 1) {
      const su = defined(scores[u])
      if (su <= 1e-12) continue
      const start = defined(rowPtr[u])
      const end = defined(rowPtr[u + 1])
      if (start === end) continue
      const share = damping * su
      for (let e = start; e < end; e += 1) {
        const v = defined(colIdx[e])
        next[v] = defined(next[v]) + share * defined(normWeight[e])
      }
    }
    let diff = 0
    for (let i = 0; i < n; i += 1) {
      diff += Math.abs(defined(next[i]) - defined(scores[i]))
    }
    const swap = scores
    scores = next
    next = swap
    if (diff < 1e-6) break
  }

  // Roll child activation upward in-place in bottom-up hierarchy order (`segment -> method -> class -> module -> block`)
  // so deep function segments propagate to their enclosing symbols, modules, and blocks in one pass.
  for (let k = 0; k < bottomUpOrder.length; k += 1) {
    const i = defined(bottomUpOrder[k])
    const pIdx = defined(parentIdx[i])
    if (pIdx >= 0) {
      const propagated = defined(scores[i]) * 0.85
      if (propagated > defined(scores[pIdx])) scores[pIdx] = propagated
    }
  }

  let maxScore = 0
  for (let i = 0; i < n; i += 1) {
    const val = defined(scores[i])
    if (val > maxScore) maxScore = val
  }
  /* v8 ignore next -- defensive guard against underflow to all-zero activation weights. */
  if (maxScore <= 0) return {}

  const limit = options?.limit ?? 96
  const minRawScore = maxScore * 0.00995
  const ranked: Array<{ id: CanvasNodeId; norm: number }> = []
  for (let i = 0; i < n; i += 1) {
    const val = defined(scores[i])
    if (val < minRawScore) continue
    const norm = Math.round((val / maxScore) * 10_000) / 10_000
    ranked.push({ id: defined(nodeIds[i]), norm })
  }
  ranked.sort((a, b) => b.norm - a.norm || a.id.localeCompare(b.id))

  const out: Record<string, number> = {}
  for (const item of ranked.slice(0, limit)) {
    out[item.id] = item.norm
  }
  return out
}

function desiredLevelForCandidate(
  node: CanvasNode,
  hop: number,
  attention: number,
  ceiling: CanvasUnfoldLevel,
): CanvasUnfoldLevel {
  if (node.kind === 'block' || node.kind === 'system') {
    return clampLevel(hop === 0 ? 'boundary' : 'block', ceiling)
  }
  if (hop === 0 && attention >= 0.6) {
    return clampLevel('source', ceiling)
  }
  if (hop <= 1 && attention >= 0.25) {
    return clampLevel(node.kind === 'module' ? 'module' : 'symbol', ceiling)
  }
  return clampLevel('module', ceiling)
}

/**
 * Assemble a 1-step query-conditioned multi-resolution focus slice (`canvas_focus`) combining
 * hybrid search, Personalized PageRank attention diffusion, and bounded L4->L1 rendering.
 * @param spec - validated focus specification.
 * @param view - searchable workspace graph view.
 * @param signal - optional cooperative cancellation signal.
 * @returns canonical focus slice result.
 */
export async function executeFocus(
  spec: CanvasFocusSpec,
  view: SearchableGraphView,
  signal?: AbortSignal,
): Promise<CanvasFocusResult> {
  signal?.throwIfAborted()

  // Allow direct node ID queries (`sym:src/a.ts#foo`, `mod:src/a.ts`, `blk:core`).
  const directCandidate = brandString<CanvasNodeId>(spec.query)
  const directNode = view.getNode(directCandidate)
  const searchHits = directNode !== undefined
    ? [{ id: directNode.id, kind: directNode.kind, score: 100, why: 'exact id', preview: directNode.name }]
    : view.search({
      workspaceRoot: spec.workspaceRoot,
      query: spec.query,
      kinds: [],
      limit: 10,
      mode: 'hybrid',
    }).hits

  const topHitScore = searchHits[0]?.score ?? 1
  const combinedSeeds: CanvasFocusSeed[] = [
    ...spec.seeds,
    ...searchHits.slice(0, 6).map((h, idx) => ({
      node: h.id,
      weight: Math.max(0.2, (h.score / topHitScore) * Math.pow(0.85, idx) * 2),
    })),
  ]

  if (combinedSeeds.length === 0) {
    const emptyText = `No canvas nodes matched focus query "${spec.query}" (index v=${String(view.version)}).`
    return {
      indexVersion: view.version,
      query: spec.query,
      focusNodes: [],
      attention: {},
      items: [],
      text: emptyText,
      estimatedTokens: estimateTokens(emptyText),
      truncated: false,
    }
  }

  const attention = computeGraphAttention(view, spec.workspaceRoot, combinedSeeds, {
    limit: 96,
    ...(signal === undefined ? {} : { signal }),
  })

  // Compute shortest structural hop distance from focal seed roots (`hop = 0`).
  const focalRoots: CanvasNodeId[] = []
  for (const seed of spec.seeds) {
    if (seed.node !== undefined && view.getNode(seed.node) !== undefined && !focalRoots.includes(seed.node)) {
      focalRoots.push(seed.node)
    }
  }
  for (const hit of searchHits.slice(0, 3)) {
    if (!focalRoots.includes(hit.id)) focalRoots.push(hit.id)
  }

  const hopById = new Map<CanvasNodeId, number>()
  const queue: CanvasNodeId[] = []
  for (const r of focalRoots) {
    hopById.set(r, 0)
    queue.push(r)
  }
  for (const cur of queue) {
    const d = defined(hopById.get(cur))
    if (d >= spec.hops) continue
    for (const edge of view.getEdges(cur)) {
      const peer = edge.from === cur ? edge.to : edge.from
      if (peer === 'sys:') continue
      if (!hopById.has(peer)) {
        hopById.set(peer, d + 1)
        queue.push(peer)
      }
    }
  }

  const candidates = Object.entries(attention)
    .map(([rawId, score]) => {
      const id = brandString<CanvasNodeId>(rawId)
      const node = defined(view.getNode(id))
      const hop = hopById.get(id) ?? spec.hops
      return { node, score, hop }
    })
    .sort((a, b) => a.hop - b.hop || b.score - a.score || a.node.id.localeCompare(b.node.id))

  const items: CanvasFocusSliceItem[] = []
  let consumedTokens = 0
  let truncated = false
  const coveredSourcePaths = new Set<string>()

  for (const { node, score, hop } of candidates) {
    signal?.throwIfAborted()
    // Skip redundant module skeleton if a symbol inside the same file was already unfolded at L4 source,
    // or vice-versa skip child symbol if the whole module was already unfolded at L4 source.
    if (node.span !== undefined && coveredSourcePaths.has(`${node.span.path}#full`)) continue

    const targetLevel = desiredLevelForCandidate(node, hop, score, spec.maxLevel)
    const perNodeSourceCap = Math.max(200, Math.min(spec.maxSourceTokens, Math.floor(spec.budgetTokens * 0.6)))
    const useExplicitLines = hop === 0 && items.length === 0 && spec.lines !== undefined ? spec.lines : undefined

    let unfolded = await executeUnfold(
      {
        workspaceRoot: spec.workspaceRoot,
        node: node.id,
        to: targetLevel,
        reason: `focus: ${spec.query}`,
        maxSourceTokens: perNodeSourceCap,
        ...(useExplicitLines === undefined ? {} : { lines: useExplicitLines }),
      },
      view,
      signal,
    )

    // When a focal node exceeds `perNodeSourceCap` and falls back to `symbol`, keep its compact outline!
    if (items.length > 0 && consumedTokens + unfolded.estimatedTokens > spec.budgetTokens) {
      // Try coarsening once (`source` -> `symbol` or `module`) before truncating.
      if (unfolded.resolvedLevel === 'source' && node.kind !== 'segment') {
        const coarser: CanvasUnfoldLevel = node.kind === 'module' ? 'module' : 'symbol'
        const downgraded = await executeUnfold(
          {
            workspaceRoot: spec.workspaceRoot,
            node: node.id,
            to: clampLevel(coarser, spec.maxLevel),
            reason: `focus neighbor: ${spec.query}`,
            maxSourceTokens: perNodeSourceCap,
          },
          view,
          signal,
        )
        if (consumedTokens + downgraded.estimatedTokens <= spec.budgetTokens) {
          unfolded = downgraded
        } else {
          truncated = true
          continue
        }
      } else {
        truncated = true
        continue
      }
    }

    if (unfolded.resolvedLevel === 'source' && node.kind === 'module' && node.span !== undefined && useExplicitLines === undefined) {
      coveredSourcePaths.add(`${node.span.path}#full`)
    }

    consumedTokens += unfolded.estimatedTokens
    items.push({
      node: node.id,
      kind: node.kind,
      level: unfolded.resolvedLevel,
      hop,
      attention: score,
      estimatedTokens: unfolded.estimatedTokens,
      text: unfolded.text,
      ...(unfolded.span === undefined ? {} : { span: unfolded.span }),
    })

    if (items.length >= 12) {
      if (candidates.length > items.length) truncated = true
      break
    }
  }

  const focusNodes = items.slice(0, 6).map(item => item.node)
  const header = `<canvas-focus query=${JSON.stringify(spec.query)} v=${String(view.version)} items=${String(items.length)} tokens=${String(consumedTokens)}/${String(spec.budgetTokens)}${truncated ? ' truncated=true' : ''}>`
  const sections = items.map(
    item => `[${item.node}] (${item.level}, hop=${String(item.hop)}, a=${item.attention.toFixed(2)})\n${item.text}`,
  )
  const text = `${header}\n${sections.join('\n\n')}\n</canvas-focus>`

  return {
    indexVersion: view.version,
    query: spec.query,
    focusNodes,
    attention,
    items,
    text,
    estimatedTokens: estimateTokens(text),
    truncated,
  }
}
