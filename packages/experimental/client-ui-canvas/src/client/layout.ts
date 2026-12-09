/**
 * Deterministic Sugiyama-style hierarchical directed acyclic graph (DAG) layout engine for
 * `@deepseek-ai/dsh-client-ui-canvas`.
 *
 * Breaks cycles by net outgoing weight, assigns topological layers, orders nodes within each layer
 * by precomputed neighbor barycenter to minimize crossings, and emits cubic Bezier arrow paths.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/layout
 */

import type { CanvasPanelGraphEdge, CanvasPanelGraphNode } from '../types.ts'

/** Positioned node card in SVG user coordinates. */
export interface PositionedCanvasNode {
  /** Underlying subgraph node metadata. */
  readonly node: CanvasPanelGraphNode
  /** Topological layer index (`>= 0`). */
  readonly layer: number
  /** Left coordinate in SVG units. */
  readonly x: number
  /** Top coordinate in SVG units. */
  readonly y: number
  /** Card width in SVG units. */
  readonly width: number
  /** Card height in SVG units. */
  readonly height: number
}

/** Positioned directed Bezier edge in SVG user coordinates. */
export interface PositionedCanvasEdge {
  /** Stable React key (`from->to:type`). */
  readonly key: string
  /** Underlying directed weighted edge. */
  readonly edge: CanvasPanelGraphEdge
  /** SVG cubic Bezier `d` path attribute. */
  readonly path: string
  /** Midpoint X coordinate for edge badge placement. */
  readonly labelX: number
  /** Midpoint Y coordinate for edge badge placement. */
  readonly labelY: number
  /** Scaled stroke width (`1.2`..`3.6`) reflecting `edge.weight`. */
  readonly strokeWidth: number
  /** Whether this edge was reversed during cycle breaking (back-edge). */
  readonly isBackEdge: boolean
}

/** Complete positioned DAG layout ready for SVG rendering. */
export interface CanvasDagLayout {
  /** Positioned node cards. */
  readonly nodes: readonly PositionedCanvasNode[]
  /** Positioned directed edges. */
  readonly edges: readonly PositionedCanvasEdge[]
  /** Total layout canvas width in SVG units. */
  readonly width: number
  /** Total layout canvas height in SVG units. */
  readonly height: number
}

const CARD_W = 216
const CARD_H = 74
const GAP_X = 28
const GAP_Y = 44
const PAD = 20
const MAX_COLS_PER_ROW = 3
const MAX_LAYER = 8

interface IndexedEdge {
  readonly edge: CanvasPanelGraphEdge
  readonly fromIdx: number
  readonly toIdx: number
  readonly weight: number
}

function at<T>(arr: ArrayLike<T>, index: number): T {
  return arr[index] as T
}

/**
 * Compute a deterministic hierarchical layered DAG layout for `nodes` and `edges`.
 * Uses dense integer indexing and typed arrays for O(V + E + L log L) layout performance.
 * @param nodes - scoped subgraph nodes.
 * @param edges - directed weighted edges connecting `nodes`.
 * @returns positioned node cards, cubic Bezier edges, and bounding dimensions.
 */
export function layoutCanvasGraph(
  nodes: readonly CanvasPanelGraphNode[],
  edges: readonly CanvasPanelGraphEdge[],
): CanvasDagLayout {
  const n = nodes.length
  if (n === 0) {
    return { nodes: [], edges: [], width: CARD_W + PAD * 2, height: CARD_H + PAD * 2 }
  }

  const idToIdx = new Map<string, number>()
  for (let i = 0; i < n; i += 1) idToIdx.set(at(nodes, i).id, i)

  // Compute net outflow (`outWeight - inWeight`) to orient edges into a DAG deterministically.
  const netFlow = new Float64Array(n)
  const validEdges: IndexedEdge[] = []
  for (const e of edges) {
    if (e.from === e.to) continue
    const fromIdx = idToIdx.get(e.from)
    const toIdx = idToIdx.get(e.to)
    if (fromIdx === undefined || toIdx === undefined) continue
    const weight = Number.isFinite(e.weight) && e.weight > 0 ? e.weight : 1
    netFlow[fromIdx] = at(netFlow, fromIdx) + weight
    netFlow[toIdx] = at(netFlow, toIdx) - weight
    validEdges.push({ edge: e, fromIdx, toIdx, weight })
  }

  const sortedIndices = Array.from({ length: n }, (_, i) => i)
  sortedIndices.sort((a, b) =>
    at(netFlow, b) - at(netFlow, a)
    || at(nodes, b).attention - at(nodes, a).attention
    || at(nodes, a).id.localeCompare(at(nodes, b).id),
  )

  const orderRank = new Int32Array(n)
  for (let rank = 0; rank < n; rank += 1) orderRank[at(sortedIndices, rank)] = rank

  // Assign longest-path topological layers over forward-oriented edges using dense adjacency arrays.
  const forwardAdj: number[][] = Array.from({ length: n }, () => [])
  const neighbors: number[][] = Array.from({ length: n }, () => [])
  const inDegree = new Int32Array(n)
  for (const { fromIdx, toIdx } of validEdges) {
    at(neighbors, fromIdx).push(toIdx)
    at(neighbors, toIdx).push(fromIdx)
    if (at(orderRank, fromIdx) < at(orderRank, toIdx)) {
      at(forwardAdj, fromIdx).push(toIdx)
      inDegree[toIdx] = at(inDegree, toIdx) + 1
    } else {
      at(forwardAdj, toIdx).push(fromIdx)
      inDegree[fromIdx] = at(inDegree, fromIdx) + 1
    }
  }

  const layerOf = new Int32Array(n)
  const queue = new Int32Array(n)
  let qHead = 0
  let qTail = 0
  for (const idx of sortedIndices) {
    if (at(inDegree, idx) === 0) {
      queue[qTail] = idx
      qTail += 1
    }
  }

  let maxLayerUsed = 0
  while (qHead < qTail) {
    const u = at(queue, qHead)
    qHead += 1
    const nextLayer = Math.min(MAX_LAYER, at(layerOf, u) + 1)
    for (const v of at(forwardAdj, u)) {
      if (nextLayer > at(layerOf, v)) {
        layerOf[v] = nextLayer
        if (nextLayer > maxLayerUsed) maxLayerUsed = nextLayer
      }
      const rem = at(inDegree, v) - 1
      inDegree[v] = rem
      if (rem === 0) {
        queue[qTail] = v
        qTail += 1
      }
    }
  }

  const buckets: number[][] = Array.from({ length: maxLayerUsed + 1 }, () => [])
  for (const idx of sortedIndices) {
    at(buckets, at(layerOf, idx)).push(idx)
  }

  const colIndex = new Int32Array(n)
  for (let layer = 0; layer <= maxLayerUsed; layer += 1) {
    const list = at(buckets, layer)
    for (let col = 0; col < list.length; col += 1) colIndex[at(list, col)] = col
  }

  // Precompute barycenters per pass in O(deg) before sorting so comparator is O(1).
  const baryScores = new Float64Array(n)
  const sortLayerByNeighbors = (layer: number): void => {
    const layerIndices = at(buckets, layer)
    for (const idx of layerIndices) {
      const peers = at(neighbors, idx)
      if (peers.length === 0) {
        baryScores[idx] = Number.MAX_SAFE_INTEGER
      } else {
        let sum = 0
        for (const peer of peers) sum += at(colIndex, peer)
        baryScores[idx] = sum / peers.length
      }
    }
    layerIndices.sort(
      (a, b) => at(baryScores, a) - at(baryScores, b)
        || at(nodes, b).attention - at(nodes, a).attention
        || at(nodes, a).id.localeCompare(at(nodes, b).id),
    )
    for (let col = 0; col < layerIndices.length; col += 1) colIndex[at(layerIndices, col)] = col
  }

  // Downward + upward barycenter passes reduce cross-layer edge crossings without changing layer rank.
  for (let layer = 1; layer <= maxLayerUsed; layer += 1) {
    sortLayerByNeighbors(layer)
  }
  for (let layer = maxLayerUsed - 1; layer >= 0; layer -= 1) {
    sortLayerByNeighbors(layer)
  }

  // Convert layers (wrapping wide layers > MAX_COLS_PER_ROW) into concrete visual rows.
  const visualRows: Array<{ readonly layer: number; readonly items: readonly number[] }> = []
  let maxColsUsed = 1
  for (let layer = 0; layer <= maxLayerUsed; layer += 1) {
    const layerIndices = at(buckets, layer)
    for (let offset = 0; offset < layerIndices.length; offset += MAX_COLS_PER_ROW) {
      const slice = layerIndices.slice(offset, offset + MAX_COLS_PER_ROW)
      if (slice.length > maxColsUsed) maxColsUsed = slice.length
      visualRows.push({ layer, items: slice })
    }
  }

  const totalWidth = PAD * 2 + maxColsUsed * CARD_W + Math.max(0, maxColsUsed - 1) * GAP_X
  const totalHeight = PAD * 2 + visualRows.length * CARD_H + Math.max(0, visualRows.length - 1) * GAP_Y

  const positionedNodes: PositionedCanvasNode[] = []
  const posByIdx = new Array<PositionedCanvasNode>(n)

  for (let rIdx = 0; rIdx < visualRows.length; rIdx += 1) {
    const row = at(visualRows, rIdx)
    const rowLen = row.items.length
    const rowWidth = rowLen * CARD_W + Math.max(0, rowLen - 1) * GAP_X
    const startX = Math.round((totalWidth - rowWidth) / 2)
    const y = PAD + rIdx * (CARD_H + GAP_Y)
    for (let cIdx = 0; cIdx < rowLen; cIdx += 1) {
      const idx = at(row.items, cIdx)
      const item: PositionedCanvasNode = {
        node: at(nodes, idx),
        layer: row.layer,
        x: startX + cIdx * (CARD_W + GAP_X),
        y,
        width: CARD_W,
        height: CARD_H,
      }
      positionedNodes.push(item)
      posByIdx[idx] = item
    }
  }

  const positionedEdges: PositionedCanvasEdge[] = new Array<PositionedCanvasEdge>(validEdges.length)
  for (let i = 0; i < validEdges.length; i += 1) {
    const { edge, fromIdx, toIdx, weight } = at(validEdges, i)
    const src = at(posByIdx, fromIdx)
    const dst = at(posByIdx, toIdx)
    const isSameRow = src.y === dst.y
    const isDownward = src.y < dst.y
    const isBackEdge = src.y > dst.y

    let x1: number
    let y1: number
    let x2: number
    let y2: number
    let path: string
    let labelX: number
    let labelY: number

    if (isSameRow) {
      const leftToRight = src.x < dst.x
      x1 = leftToRight ? src.x + src.width : src.x
      y1 = src.y + src.height / 2
      x2 = leftToRight ? dst.x : dst.x + dst.width
      y2 = dst.y + dst.height / 2
      const arcY = y1 - 24
      path = `M ${String(x1)} ${String(y1)} Q ${String((x1 + x2) / 2)} ${String(arcY)} ${String(x2)} ${String(y2)}`
      labelX = Math.round((x1 + x2) / 2)
      labelY = Math.round(arcY + 8)
    } else if (isDownward) {
      x1 = src.x + src.width / 2
      y1 = src.y + src.height
      x2 = dst.x + dst.width / 2
      y2 = dst.y
      const midY = (y1 + y2) / 2
      path = `M ${String(x1)} ${String(y1)} C ${String(x1)} ${String(midY)}, ${String(x2)} ${String(midY)}, ${String(x2)} ${String(y2)}`
      labelX = Math.round((x1 + x2) / 2)
      labelY = Math.round(midY)
    } else {
      x1 = src.x + src.width / 2
      y1 = src.y
      x2 = dst.x + dst.width / 2
      y2 = dst.y + dst.height
      const offsetCurve = src.x <= dst.x ? -28 : 28
      const midY = (y1 + y2) / 2
      path = `M ${String(x1)} ${String(y1)} C ${String(x1 + offsetCurve)} ${String(midY)}, ${String(x2 + offsetCurve)} ${String(midY)}, ${String(x2)} ${String(y2)}`
      labelX = Math.round((x1 + x2) / 2 + offsetCurve * 0.6)
      labelY = Math.round(midY)
    }

    const strokeWidth = Math.round((1.2 + Math.min(2.4, Math.log2(weight + 1) * 0.7)) * 100) / 100
    positionedEdges[i] = {
      key: `${edge.from}->${edge.to}:${edge.type}`,
      edge,
      path,
      labelX,
      labelY,
      strokeWidth,
      isBackEdge,
    }
  }

  return {
    nodes: positionedNodes,
    edges: positionedEdges,
    width: totalWidth,
    height: totalHeight,
  }
}
