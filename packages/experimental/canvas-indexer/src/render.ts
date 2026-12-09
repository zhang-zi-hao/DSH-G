/**
 * Deterministic multi-resolution text renderers for attention- and centrality-ranked L0/L1 system maps,
 * L1–L4 node unfolds (including ILM `boundary` unfolds and large-function segment guidance), and traces.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/render
 */

import { readFile, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  CanvasError,
  type CanvasBlockLink,
  type CanvasEdge,
  type CanvasHyperedge,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasProjectCheck,
  type CanvasTraceLevel,
  type CanvasTraceNeighbor,
  type CanvasTraceResult,
  type CanvasTraceSpec,
  type CanvasUnfoldLevel,
  type CanvasUnfoldResult,
  type CanvasUnfoldSpec,
} from '@deepseek-ai/dsh-canvas'
import { defined, estimateTokens, splitSourceLines } from './facts.ts'
import { isPathOutsideRoot } from './project-checks.ts'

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

function formatCheckCommand(check: CanvasProjectCheck): string {
  const cmd = check.argv.join(' ')
  return check.cwd === '.' ? cmd : `(${check.cwd}) ${cmd}`
}

function checkPriority(check: CanvasProjectCheck): number {
  const last = defined(check.argv[check.argv.length - 1])
  if (last === 'test' || last.startsWith('test:') || last === 'pytest') return 0
  if (last === 'typecheck' || last.startsWith('typecheck:')) return 1
  if (last === 'lint' || last.startsWith('lint:')) return 2
  if (last === 'check' || last.startsWith('check:')) return 3
  return 4
}

function formatCompactChecks(checks: readonly CanvasProjectCheck[] | undefined, maxCount: number): string {
  if (checks === undefined || checks.length === 0) return ''
  const ordered = [...checks].sort((a, b) => checkPriority(a) - checkPriority(b))
  const shown = ordered.slice(0, maxCount).map(formatCheckCommand).join(', ')
  const extra = ordered.length > maxCount ? ` (+${String(ordered.length - maxCount)})` : ''
  return `${shown}${extra}`
}

function shortSymbolLabel(id: CanvasNodeId): string {
  const hashIdx = id.indexOf('#')
  return hashIdx >= 0 ? id.slice(hashIdx + 1) : id
}

/** Default maximum number of `blk:*` lines emitted in a rendered `<canvas-map>`. */
export const DEFAULT_MAX_MAP_BLOCKS = 64

/** Options controlling `<canvas-map>` rendering. */
export interface RenderSystemMapOptions {
  /** Maximum number of `blk:*` lines included before emitting a rollup line. Defaults to `64`. */
  readonly maxMapBlocks?: number
  /** Optional PPR attention map (`nodeId -> [0, 1]`) used to prioritize active blocks over cold ones. */
  readonly attention?: Readonly<Record<string, number>>
}

function blockPriorityScore(blk: CanvasNode, attention?: Readonly<Record<string, number>>): number {
  const attn = attention?.[blk.id] ?? 0
  const c = blk.repr.contract
  if (c === undefined) return attn * 1000 + blk.members.length
  return attn * 1000
    + c.dependedBy.length * 8
    + c.dependsOn.length * 4
    + c.boundarySymbols.length * 2
    + c.publicApi.length
}

/**
 * Render the L0/L1 workspace map ranked by query-conditioned attention and topological centrality
 * (never blind ASCII order). Identical graph versions and attention inputs yield byte-identical strings.
 * @param view - read-only workspace graph view.
 * @param options - optional map rendering limits and attention weights.
 * @returns formatted L0/L1 map text.
 */
export function renderSystemMap(view: GraphReadView, options?: RenderSystemMapOptions): string {
  const { blocks, modules, symbols } = view.counts()
  const lines = [
    `<canvas-map v=${String(view.version)} blocks=${String(blocks)} modules=${String(modules)} symbols=${String(symbols)}>`,
  ]
  const sysNode = view.getNode('sys:' as CanvasNodeId)
  if (sysNode?.repr.summary !== undefined) {
    const staleTag = sysNode.stale ? ' ~stale' : ''
    lines.push(`summary${staleTag}: ${sysNode.repr.summary}`)
  }

  const allBlocks = view.getBlockNodes()
  const maxMapBlocks = options?.maxMapBlocks ?? DEFAULT_MAX_MAP_BLOCKS
  const rankedBlocks = [...allBlocks].sort(
    (a, b) => blockPriorityScore(b, options?.attention) - blockPriorityScore(a, options?.attention)
      || a.id.localeCompare(b.id),
  )
  const visibleBlocks = rankedBlocks.slice(0, maxMapBlocks)
  const omittedBlocks = rankedBlocks.length - visibleBlocks.length

  for (const blk of visibleBlocks) {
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
    const compactChecks = formatCompactChecks(c.checks, 2)
    const checksText = compactChecks.length > 0
      ? ` | checks: ${compactChecks}`
      : c.checkIssues !== undefined && c.checkIssues.length > 0
        ? ` | check-issues: ${String(c.checkIssues.length)}`
        : ''
    lines.push(`${stalePrefix}[${blk.id}] ${c.responsibility} | api: ${apiText}${fxText}${depsText}${checksText}`)
  }
  if (omittedBlocks > 0) {
    lines.push(
      `... (${String(omittedBlocks)} lower-centrality blocks omitted; cap=${String(maxMapBlocks)}; use canvas_focus(query) to inspect any block or symbol)`,
    )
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
  if (c.checks !== undefined && c.checks.length > 0) {
    lines.push(`checks: ${c.checks.map(formatCheckCommand).join('; ')}`)
  }
  if (c.checkIssues !== undefined && c.checkIssues.length > 0) {
    lines.push(`checkIssues: ${c.checkIssues.join('; ')}`)
  }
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
    const boundaryChecks = formatCompactChecks(c.checks, 4)
    if (boundaryChecks.length > 0) {
      lines.push(`checks: ${boundaryChecks}`)
    }
    if (c.checkIssues !== undefined && c.checkIssues.length > 0) {
      lines.push(`checkIssues: ${c.checkIssues.join('; ')}`)
    }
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
  if (isPathOutsideRoot(rootResolved, candidate)) {
    throw new CanvasError(
      `source path "${relFilePath}" resolves outside workspace "${rootResolved}"`,
      'CANVAS_SOURCE_OUT_OF_WORKSPACE',
    )
  }

  let raw: string
  try {
    const canonicalRoot = await realpath(rootResolved)
    const canonicalTarget = await realpath(candidate)
    if (isPathOutsideRoot(canonicalRoot, canonicalTarget)) {
      throw new CanvasError(
        `source path "${relFilePath}" resolves outside workspace "${canonicalRoot}"`,
        'CANVAS_SOURCE_OUT_OF_WORKSPACE',
      )
    }
    raw = await readFile(canonicalTarget, { encoding: 'utf8', ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    if (error instanceof CanvasError || (error as Error).name === 'AbortError') throw error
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
 * @param mapOptions - optional map rendering limits used when unfolding `sys:`.
 * @returns canonical unfold result.
 */
export async function executeUnfold(
  spec: CanvasUnfoldSpec,
  view: GraphReadView,
  signal?: AbortSignal,
  mapOptions?: RenderSystemMapOptions,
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

  const reply = (
    resolvedLevel: CanvasUnfoldLevel,
    text: string,
    stale: boolean,
    span?: CanvasNode['span'],
  ): CanvasUnfoldResult => ({
    indexVersion: view.version,
    node: node.id,
    kind: node.kind,
    resolvedLevel,
    text,
    estimatedTokens: estimateTokens(text),
    stale,
    budgetExceeded: false,
    ...(span === undefined ? {} : { span }),
  })

  if (node.kind === 'system') return reply('block', renderSystemMap(view, mapOptions), node.stale)

  if (requested === 'block') {
    const targetBlock = node.kind === 'block' ? node : findAncestorOfKind(node, 'block', view)
    return reply(
      'block',
      targetBlock !== undefined ? renderBlockDetail(targetBlock) : nodeFirstLine(node),
      targetBlock?.stale ?? node.stale,
    )
  }

  if (requested === 'boundary') {
    const targetBlock = node.kind === 'block' ? node : findAncestorOfKind(node, 'block', view) ?? node
    return reply('boundary', renderBlockBoundary(targetBlock, view), targetBlock.stale)
  }

  if (requested === 'module') {
    if (node.kind === 'block') {
      const modSummaries = node.members
        .map(id => view.getNode(id))
        .filter((m): m is CanvasNode => m !== undefined)
        .map(m => `[${m.id}] ${nodeFirstLine(m)}`)
        .join('\n')
      return reply('module', `<block-modules ${node.id}>\n${modSummaries}\n</block-modules>`, node.stale)
    }
    const modNode = node.kind === 'module' ? node : findAncestorOfKind(node, 'module', view) ?? node
    return reply('module', modNode.repr.skeleton ?? modNode.name, modNode.stale, modNode.span)
  }

  if (requested === 'symbol') {
    return reply(
      'symbol',
      node.repr.outline ?? renderBlockBoundary(node, view),
      node.kind === 'segment' ? false : node.stale,
      node.span,
    )
  }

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
        + 'focus a specific segment or pass a narrow `lines` range.'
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
  view: Pick<GraphReadView, 'getNode'>,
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

function summarizeNeighborAt(node: CanvasNode, at: CanvasTraceLevel, view: Pick<GraphReadView, 'getNode'>): string {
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
  view: Pick<GraphReadView, 'version' | 'getNode' | 'getEdges' | 'getBlockLinks' | 'getHyperedges'>,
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
