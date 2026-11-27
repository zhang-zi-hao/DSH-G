/**
 * Deterministic multi-resolution text renderers for L0/L1 system maps, L1–L4 node unfolds
 * (including ILM `boundary` unfolds and large-function segment guidance), and multi-hop traces.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/render
 */

import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  CanvasError,
  type CanvasBlockLink,
  type CanvasEdge,
  type CanvasHyperedge,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasTraceLevel,
  type CanvasTraceNeighbor,
  type CanvasTraceResult,
  type CanvasTraceSpec,
  type CanvasUnfoldLevel,
  type CanvasUnfoldResult,
  type CanvasUnfoldSpec,
} from '@deepseek-ai/dsh-canvas'
import { defined, estimateTokens, splitSourceLines } from './facts.ts'

/** Read-only graph lookup interface consumed by renderers. */
export interface GraphReadView {
  readonly version: number
  getNode(id: CanvasNodeId): CanvasNode | undefined
  getBlockNodes(): readonly CanvasNode[]
  getEdges(id: CanvasNodeId): readonly CanvasEdge[]
  getBlockLinks(blockId?: CanvasNodeId): readonly CanvasBlockLink[]
  getHyperedges(nodeId?: CanvasNodeId): readonly CanvasHyperedge[]
  counts(): { blocks: number; modules: number; symbols: number }
}

function shortSymbolLabel(id: CanvasNodeId): string {
  const hashIdx = id.indexOf('#')
  return hashIdx >= 0 ? id.slice(hashIdx + 1) : id
}

/**
 * Render the deterministic L0/L1 workspace map. Identical graph versions yield byte-identical strings.
 * @param view - read-only workspace graph view.
 * @returns formatted L0/L1 map text.
 */
export function renderSystemMap(view: GraphReadView): string {
  const { blocks, modules, symbols } = view.counts()
  const lines = [
    `<canvas-map v=${String(view.version)} blocks=${String(blocks)} modules=${String(modules)} symbols=${String(symbols)}>`,
  ]
  const sysNode = view.getNode('sys:' as CanvasNodeId)
  if (sysNode?.repr.summary !== undefined) {
    const staleTag = sysNode.stale ? ' ~stale' : ''
    lines.push(`summary${staleTag}: ${sysNode.repr.summary}`)
  }

  for (const blk of view.getBlockNodes()) {
    const c = blk.repr.contract
    const stalePrefix = blk.stale ? '~stale ' : ''
    if (c === undefined) {
      lines.push(`${stalePrefix}[${blk.id}] ${blk.name}`)
      continue
    }
    const apiText = c.publicApi.slice(0, 5).map(shortSymbolLabel).join(', ') || '-'
    const fxText = c.sideEffects.length > 0 ? ` | fx: ${c.sideEffects.join(',')}` : ''
    const depsText = c.dependsOn.length > 0
      ? ` | deps: ${c.dependsOn.slice(0, 5).join(', ')}${c.dependsOn.length > 5 ? ` (+${String(c.dependsOn.length - 5)})` : ''}`
      : ''
    lines.push(`${stalePrefix}[${blk.id}] ${c.responsibility} | api: ${apiText}${fxText}${depsText}`)
  }

  const hyperedges = view.getHyperedges().slice(0, 12)
  for (const he of hyperedges) {
    const writers = he.members.filter(m => m.role === 'write').map(m => shortSymbolLabel(m.node))
    const readers = he.members.filter(m => m.role !== 'write').map(m => shortSymbolLabel(m.node))
    const writePart = writers.length > 0 ? ` write<-${writers.slice(0, 4).join(',')}` : ''
    const readPart = readers.length > 0 ? ` read<-${readers.slice(0, 4).join(',')}` : ''
    lines.push(`hyper: ${he.id} (${he.label})${writePart}${readPart}`)
  }

  lines.push('</canvas-map>')
  return lines.join('\n')
}

function defaultLevelForKind(kind: CanvasNode['kind'], hasLines: boolean): CanvasUnfoldLevel {
  if (hasLines) return 'source'
  switch (kind) {
    case 'system':
    case 'block':
      return 'boundary'
    case 'module':
      return 'module'
    case 'class':
    case 'function':
      return 'symbol'
    case 'segment':
      return 'source'
  }
}

function nodeFirstLine(node: CanvasNode): string {
  return defined((node.repr.skeleton ?? node.name).split('\n')[0])
}

function renderBlockDetail(node: CanvasNode): string {
  const c = node.repr.contract
  const staleBanner = node.stale ? '\n~stale: summary basis predates current subtree edits; verify against L3/L4 before editing.' : ''
  if (c === undefined) return `[${node.id}] ${nodeFirstLine(node)}${staleBanner}`
  const lines = [
    `<block ${node.id}${node.stale ? ' ~stale' : ''}>`,
    `responsibility: ${c.responsibility}`,
    `modules (${String(node.members.length)}): ${node.members.slice(0, 16).join(', ')}${node.members.length > 16 ? ` (+${String(node.members.length - 16)})` : ''}`,
    `publicApi: ${c.publicApi.join(', ') || '(none)'}`,
    `dependsOn: ${c.dependsOn.join(', ') || '(none)'}`,
    `dependedBy: ${c.dependedBy.join(', ') || '(none)'}`,
    `sideEffects: ${c.sideEffects.join(', ') || '(none)'}`,
    `externalPackages: ${c.externalPackages.join(', ') || '(none)'}`,
  ]
  if (staleBanner.length > 0) lines.push(staleBanner.trim())
  lines.push('</block>')
  return lines.join('\n')
}

function renderBlockBoundary(node: CanvasNode, view: GraphReadView): string {
  const c = node.repr.contract
  const links = view.getBlockLinks(node.id)
  const lines = [
    `<boundary ${node.id}${node.stale ? ' ~stale' : ''}>`,
  ]
  if (c !== undefined) {
    lines.push(`responsibility: ${c.responsibility}`)
    if (c.boundarySymbols.length === 0) {
      lines.push('boundarySymbols: (no cross-block edges; publicApi listed below)')
      for (const apiId of c.publicApi) {
        const sym = defined(view.getNode(apiId))
        lines.push(`  [${sym.id}] ${nodeFirstLine(sym)}`)
      }
    } else {
      for (const symId of c.boundarySymbols) {
        const sym = defined(view.getNode(symId))
        lines.push(`  [${sym.id}] ${nodeFirstLine(sym)}`)
      }
    }
  }
  for (const link of links.slice(0, 16)) {
    const counts = Object.entries(link.byType).map(([k, v]) => `${k}:${String(v)}`).join(', ')
    const witnessPreview = link.witnesses
      .slice(0, 3)
      .map(([a, b]) => `${shortSymbolLabel(a)}->${shortSymbolLabel(b)}`)
      .join('; ')
    lines.push(`  net ${link.from} -> ${link.to} (${counts}) [${witnessPreview}]`)
  }
  lines.push('</boundary>')
  return lines.join('\n')
}

async function readWorkspaceSourceWindow(
  workspaceRoot: string,
  relFilePath: string,
  startLine: number,
  endLine: number,
  signal?: AbortSignal,
): Promise<{ numberedText: string; actualStart: number; actualEnd: number; totalLines: number }> {
  const rootResolved = resolve(workspaceRoot)
  const candidate = resolve(rootResolved, relFilePath)
  const rel = relative(rootResolved, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new CanvasError(
      `source path "${relFilePath}" resolves outside workspace "${rootResolved}"`,
      'CANVAS_SOURCE_OUT_OF_WORKSPACE',
    )
  }

  let raw: string
  try {
    raw = await readFile(candidate, { encoding: 'utf8', ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new CanvasError(`source file "${relFilePath}" does not exist on disk`, 'CANVAS_SOURCE_NOT_FOUND', { cause: error })
    }
    throw new CanvasError(`cannot read source file "${relFilePath}": ${(error as Error).message}`, 'CANVAS_INDEX_FAILED', { cause: error })
  }

  const allLines = splitSourceLines(raw)
  const totalLines = allLines.length
  if (totalLines === 0) {
    return { numberedText: `<source ${relFilePath} empty>`, actualStart: 1, actualEnd: 1, totalLines: 0 }
  }
  const actualStart = Math.max(1, Math.min(startLine, totalLines))
  const actualEnd = Math.max(actualStart, Math.min(endLine, totalLines))
  const padWidth = String(actualEnd).length
  const body = allLines
    .slice(actualStart - 1, actualEnd)
    .map((line, offset) => `${String(actualStart + offset).padStart(padWidth, ' ')}| ${line}`)
    .join('\n')
  const numberedText = `<source ${relFilePath} L${String(actualStart)}-${String(actualEnd)} of ${String(totalLines)}>\n${body}\n</source>`
  return { numberedText, actualStart, actualEnd, totalLines }
}

/**
 * Execute a resolved unfold specification against a workspace graph and live disk files.
 * @param spec - resolved unfold specification.
 * @param view - read-only graph view for `spec.workspaceRoot`.
 * @param signal - optional cancellation signal.
 * @returns canonical unfold result.
 */
export async function executeUnfold(
  spec: CanvasUnfoldSpec,
  view: GraphReadView,
  signal?: AbortSignal,
): Promise<CanvasUnfoldResult> {
  const node = view.getNode(spec.node)
  if (node === undefined) {
    signal?.throwIfAborted()
    throw new CanvasError(`canvas node "${spec.node}" does not exist in the workspace index`, 'CANVAS_NODE_NOT_FOUND')
  }

  const requested = spec.to ?? defaultLevelForKind(node.kind, spec.lines !== undefined)
  if (requested !== 'source') {
    signal?.throwIfAborted()
  }

  if (node.kind === 'system') {
    const mapText = renderSystemMap(view)
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'block',
      text: mapText,
      estimatedTokens: estimateTokens(mapText),
      stale: node.stale,
      budgetExceeded: false,
    }
  }

  if (requested === 'block') {
    const targetBlock = node.kind === 'block'
      ? node
      : findAncestorOfKind(node, 'block', view)
    const text = targetBlock !== undefined ? renderBlockDetail(targetBlock) : nodeFirstLine(node)
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'block',
      text,
      estimatedTokens: estimateTokens(text),
      stale: targetBlock?.stale ?? node.stale,
      budgetExceeded: false,
    }
  }

  if (requested === 'boundary') {
    const targetBlock = node.kind === 'block'
      ? node
      : findAncestorOfKind(node, 'block', view) ?? node
    const text = renderBlockBoundary(targetBlock, view)
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'boundary',
      text,
      estimatedTokens: estimateTokens(text),
      stale: targetBlock.stale,
      budgetExceeded: false,
    }
  }

  if (requested === 'module') {
    if (node.kind === 'block') {
      const modSummaries = node.members
        .map(id => view.getNode(id))
        .filter((m): m is CanvasNode => m !== undefined)
        .map(m => `[${m.id}] ${nodeFirstLine(m)}`)
        .join('\n')
      const text = `<block-modules ${node.id}>\n${modSummaries}\n</block-modules>`
      return {
        indexVersion: view.version,
        node: node.id,
        kind: node.kind,
        resolvedLevel: 'module',
        text,
        estimatedTokens: estimateTokens(text),
        stale: node.stale,
        budgetExceeded: false,
      }
    }
    const modNode = node.kind === 'module' ? node : findAncestorOfKind(node, 'module', view) ?? node
    const text = modNode.repr.skeleton ?? modNode.name
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'module',
      text,
      estimatedTokens: estimateTokens(text),
      stale: modNode.stale,
      budgetExceeded: false,
      ...(modNode.span === undefined ? {} : { span: modNode.span }),
    }
  }

  if (requested === 'symbol') {
    const text = node.repr.outline ?? renderBlockBoundary(node, view)
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'symbol',
      text,
      estimatedTokens: estimateTokens(text),
      stale: node.kind === 'segment' ? false : node.stale,
      budgetExceeded: false,
      ...(node.span === undefined ? {} : { span: node.span }),
    }
  }

  // `source` (L4) unfold.
  if (node.span === undefined) {
    throw new CanvasError(
      `node "${node.id}" (${node.kind}) has no backing file span; unfold a module, symbol, or segment for source`,
      'CANVAS_INVALID_ARGUMENT',
    )
  }

  const segChildren = node.members.filter(id => id.startsWith('seg:'))
  const reqStart = spec.lines !== undefined ? spec.lines[0] : node.span.startLine
  const reqEnd = spec.lines !== undefined ? spec.lines[1] : node.span.endLine
  const windowRead = await readWorkspaceSourceWindow(
    spec.workspaceRoot,
    node.span.path,
    reqStart,
    reqEnd,
    signal,
  )
  const actualTokens = estimateTokens(windowRead.numberedText)

  if (spec.lines === undefined && actualTokens > spec.maxSourceTokens) {
    const guidance = segChildren.length > 0
      ? `Unfolding ${node.id} to source requires ~${String(actualTokens)} tokens, exceeding the single-unfold cap of ${String(spec.maxSourceTokens)}. `
        + `This symbol is partitioned into ${String(segChildren.length)} segments (${segChildren.slice(0, 5).join(', ')}${segChildren.length > 5 ? ', …' : ''}); `
        + 'unfold a specific segment or pass a narrow `lines` range.'
      : `Unfolding ${node.id} to source requires ~${String(actualTokens)} tokens, exceeding the single-unfold cap of ${String(spec.maxSourceTokens)}. `
        + `Pass an explicit \`lines: [start, end]\` window within L${String(node.span.startLine)}-${String(node.span.endLine)}.`
    return {
      indexVersion: view.version,
      node: node.id,
      kind: node.kind,
      resolvedLevel: 'symbol',
      text: `${guidance}\n\n${node.repr.outline ?? nodeFirstLine(node)}`.trim(),
      estimatedTokens: estimateTokens(guidance),
      stale: node.stale,
      span: node.span,
      totalFileLines: windowRead.totalLines,
      budgetExceeded: true,
      ...(segChildren.length === 0 ? {} : { suggestedSegments: segChildren }),
    }
  }

  return {
    indexVersion: view.version,
    node: node.id,
    kind: node.kind,
    resolvedLevel: 'source',
    text: windowRead.numberedText,
    estimatedTokens: actualTokens,
    stale: node.stale,
    span: {
      path: node.span.path,
      startLine: windowRead.actualStart,
      endLine: windowRead.actualEnd,
    },
    totalFileLines: windowRead.totalLines,
    budgetExceeded: false,
  }
}

function findAncestorOfKind(
  start: CanvasNode,
  kind: CanvasNode['kind'],
  view: GraphReadView,
): CanvasNode | undefined {
  let current: CanvasNode | undefined = start
  const visited = new Set<CanvasNodeId>()
  while (current?.parent !== null && current?.parent !== undefined && !visited.has(current.id)) {
    visited.add(current.id)
    current = view.getNode(current.parent)
    if (current?.kind === kind) return current
  }
  return undefined
}

function summarizeNeighborAt(node: CanvasNode, at: CanvasTraceLevel, view: GraphReadView): string {
  if (at === 'block') {
    const blk = node.kind === 'block' ? node : findAncestorOfKind(node, 'block', view)
    if (blk !== undefined) return nodeFirstLine(blk)
  }
  if (at === 'module') {
    const mod = node.kind === 'module' ? node : findAncestorOfKind(node, 'module', view)
    if (mod !== undefined) return nodeFirstLine(mod)
  }
  return nodeFirstLine(node)
}

/**
 * Execute a resolved multi-hop graph trace without mutating session state.
 * @param spec - resolved trace specification.
 * @param view - read-only workspace graph view.
 * @param signal - optional cancellation signal.
 * @returns canonical trace result.
 */
export function executeTrace(
  spec: CanvasTraceSpec,
  view: GraphReadView,
  signal?: AbortSignal,
): CanvasTraceResult {
  signal?.throwIfAborted()
  const origin = view.getNode(spec.node)
  if (origin === undefined) {
    throw new CanvasError(`canvas node "${spec.node}" does not exist in the workspace index`, 'CANVAS_NODE_NOT_FOUND')
  }

  const incidentHyperedges = spec.edge === undefined || spec.edge === 'hyper'
    ? view.getHyperedges(origin.id)
    : []

  const distances = new Map<CanvasNodeId, number>([[origin.id, 0]])
  const collectedEdges = new Map<string, CanvasEdge>()
  const queue: CanvasNodeId[] = [origin.id]

  if (spec.edge === 'hyper') {
    for (const he of incidentHyperedges) {
      for (const member of he.members) {
        if (!distances.has(member.node)) {
          distances.set(member.node, 1)
        }
      }
    }
  } else {
    for (const current of queue) {
      signal?.throwIfAborted()
      const depth = defined(distances.get(current))
      if (depth >= spec.hops) continue

      for (const edge of view.getEdges(current)) {
        if (edge.type === 'contains') continue
        if (spec.edge !== undefined && edge.type !== spec.edge) continue
        const isOutgoing = edge.from === current
        const isIncoming = edge.to === current
        if (spec.dir === 'out' && !isOutgoing) continue
        if (spec.dir === 'in' && !isIncoming) continue

        const edgeKey = `${edge.from}\0${edge.to}\0${edge.type}`
        collectedEdges.set(edgeKey, edge)
        const nextId = isOutgoing ? edge.to : edge.from
        if (!distances.has(nextId)) {
          distances.set(nextId, depth + 1)
          queue.push(nextId)
        }
      }

      if (current.startsWith('blk:')) {
        for (const link of view.getBlockLinks(current)) {
          const isOutgoing = link.from === current
          const isIncoming = link.to === current
          if (spec.dir === 'out' && !isOutgoing) continue
          if (spec.dir === 'in' && !isIncoming) continue
          for (const [edgeType, weight] of Object.entries(link.byType) as Array<[CanvasEdge['type'], number]>) {
            if (spec.edge !== undefined && edgeType !== spec.edge) continue
            const synthEdge: CanvasEdge = { from: link.from, to: link.to, type: edgeType, weight }
            collectedEdges.set(`${link.from}\0${link.to}\0${edgeType}`, synthEdge)
            const nextBlk = isOutgoing ? link.to : link.from
            if (!distances.has(nextBlk)) {
              distances.set(nextBlk, depth + 1)
              queue.push(nextBlk)
            }
          }
        }
      }
    }
  }

  const allNeighborIds = [...distances.entries()]
    .filter(([id, hop]) => id !== origin.id && hop > 0)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))

  const truncated = allNeighborIds.length > spec.maxNeighbors
  const retained = allNeighborIds.slice(0, spec.maxNeighbors)

  const neighbors: CanvasTraceNeighbor[] = retained
    .map(([id, hop]) => {
      const n = view.getNode(id)
      if (n === undefined) return undefined
      return {
        id,
        kind: n.kind,
        hop,
        summary: summarizeNeighborAt(n, spec.at, view),
        ...(n.span === undefined ? {} : { path: n.span.path, startLine: n.span.startLine }),
      }
    })
    .filter((entry): entry is CanvasTraceNeighbor => entry !== undefined)

  const retainedSet = new Set<CanvasNodeId>([origin.id, ...neighbors.map(n => n.id)])
  const edges = [...collectedEdges.values()]
    .filter(e => retainedSet.has(e.from) && retainedSet.has(e.to))
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.type.localeCompare(b.type))

  const lines = [
    `<trace root=${origin.id} dir=${spec.dir} hops=${String(spec.hops)} neighbors=${String(neighbors.length)}${truncated ? ' truncated=true' : ''}>`,
  ]
  for (const nb of neighbors) {
    lines.push(`  [hop ${String(nb.hop)}] [${nb.id}] ${nb.summary}`)
  }
  for (const e of edges.slice(0, 40)) {
    lines.push(`  edge: ${e.from} --${e.type}(${String(e.weight)})--> ${e.to}`)
  }
  for (const he of incidentHyperedges) {
    const membersText = he.members.map(m => `${shortSymbolLabel(m.node)}:${m.role}`).join(', ')
    lines.push(`  hyper: ${he.id} (${he.label}) [${membersText}]`)
  }
  if (neighbors.length === 0 && incidentHyperedges.length === 0) {
    lines.push('  (no matching neighbors)')
  }
  lines.push('</trace>')

  return {
    indexVersion: view.version,
    root: origin.id,
    neighbors,
    edges,
    hyperedges: incidentHyperedges,
    text: lines.join('\n'),
    truncated,
  }
}
