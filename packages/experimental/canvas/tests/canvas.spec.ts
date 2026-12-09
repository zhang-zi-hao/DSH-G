import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, vi } from 'vitest'
import CanvasService, {
  CANVAS_NOTE_RECORD,
  CANVAS_SNAPSHOT_RECORD,
  CanvasError,
  type CanvasEdge,
  type CanvasFocusResult,
  type CanvasFocusSpec,
  type CanvasIndexReport,
  type CanvasNode,
  type CanvasNodeId,
  type CanvasSearchRequest,
  type CanvasSearchResult,
  type CanvasSearchSpec,
  type CanvasSummaryRefreshReport,
  type CanvasTraceRequest,
  type CanvasTraceResult,
  type CanvasTraceSpec,
  type CanvasUnfoldRequest,
  type CanvasUnfoldResult,
  type CanvasUnfoldSpec,
  type CanvasWorkspaceSnapshot,
} from '../src/index.ts'

class StubCanvasProvider extends CanvasService {
  readonly storedNodes = new Map<CanvasNodeId, CanvasNode>()
  searchHits: CanvasSearchResult['hits'] = []

  override ensureIndexed(workspaceRoot: string): Promise<CanvasIndexReport> {
    return Promise.resolve({
      workspaceRoot,
      version: 1,
      nodes: 1,
      edges: 0,
      blocks: 0,
      modules: 0,
      symbols: 0,
      segments: 0,
      hyperedges: 0,
      parsedFiles: 0,
      invalidatedFiles: 0,
      staleSummaries: 0,
      durationMs: 1,
    })
  }

  override updatePaths(workspaceRoot: string): Promise<CanvasIndexReport> {
    return this.ensureIndexed(workspaceRoot)
  }

  override getSnapshot(workspaceRoot: string): Promise<CanvasWorkspaceSnapshot> {
    return Promise.resolve({
      workspaceRoot,
      version: 1,
      mapText: '<canvas-map v=1>',
      mapTokens: 5,
      staleNodes: [],
    })
  }

  override getNode(_workspaceRoot: string, id: CanvasNodeId): Promise<CanvasNode | undefined> {
    return Promise.resolve(this.storedNodes.get(id))
  }

  override getEdges(): Promise<readonly CanvasEdge[]> {
    return Promise.resolve([])
  }

  override distance(): Promise<number> {
    return Promise.resolve(Infinity)
  }

  override focus(spec: CanvasFocusSpec): Promise<CanvasFocusResult> {
    return Promise.resolve({
      indexVersion: 1,
      query: spec.query,
      focusNodes: [],
      attention: {},
      items: [],
      text: '<canvas-focus>',
      estimatedTokens: 4,
      truncated: false,
    })
  }

  override resolveSearch(request: CanvasSearchRequest): CanvasSearchSpec {
    return {
      workspaceRoot: request.workspaceRoot,
      query: request.query,
      kinds: request.kinds ?? [],
      limit: request.limit ?? 10,
      mode: request.mode ?? 'hybrid',
      ...(request.within === undefined ? {} : { within: request.within }),
    }
  }

  override search(): Promise<CanvasSearchResult> {
    return Promise.resolve({
      indexVersion: 1,
      hits: this.searchHits,
      truncated: false,
      total: this.searchHits.length,
    })
  }

  override resolveUnfold(request: CanvasUnfoldRequest): CanvasUnfoldSpec {
    return {
      workspaceRoot: request.workspaceRoot,
      node: request.node,
      reason: request.reason,
      maxSourceTokens: 3000,
      ...(request.to === undefined ? {} : { to: request.to }),
      ...(request.lines === undefined ? {} : { lines: request.lines }),
    }
  }

  override unfold(spec: CanvasUnfoldSpec): Promise<CanvasUnfoldResult> {
    return Promise.resolve({
      indexVersion: 1,
      node: spec.node,
      kind: 'module',
      resolvedLevel: 'module',
      text: '# stub',
      estimatedTokens: 2,
      stale: false,
      budgetExceeded: false,
    })
  }

  override resolveTrace(request: CanvasTraceRequest): CanvasTraceSpec {
    return {
      workspaceRoot: request.workspaceRoot,
      node: request.node,
      dir: request.dir ?? 'both',
      hops: request.hops ?? 1,
      at: request.at ?? 'symbol',
      maxNeighbors: 20,
      ...(request.edge === undefined ? {} : { edge: request.edge }),
    }
  }

  override trace(spec: CanvasTraceSpec): Promise<CanvasTraceResult> {
    return Promise.resolve({
      indexVersion: 1,
      root: spec.node,
      neighbors: [],
      edges: [],
      hyperedges: [],
      text: '<trace>',
      truncated: false,
    })
  }

  override setSummary(_workspaceRoot: string, node: CanvasNodeId, summary: string): Promise<CanvasNode> {
    return Promise.resolve({
      id: node,
      kind: 'block',
      level: 1,
      name: 'stub',
      parent: brandString<CanvasNodeId>('sys:'),
      members: [],
      repr: { summary },
      tokens: { l1: 4 },
      contentHash: 'abc',
      subtreeHash: 'abc',
      summaryBasis: 'abc',
      stale: false,
      notes: [],
    })
  }

  override refreshSummaries(workspaceRoot: string): Promise<CanvasSummaryRefreshReport> {
    return Promise.resolve({ workspaceRoot, version: 1, updated: 0, skipped: 0, updatedNodes: [] })
  }
}

describe('@deepseek-ai/dsh-canvas', () => {
  it('constructs CanvasError and exports canonical plugin record constants', () => {
    expect(CANVAS_SNAPSHOT_RECORD).toBe('plugin:canvas/snapshot')
    expect(CANVAS_NOTE_RECORD).toBe('plugin:canvas/note')

    const rootCause = new Error('sqlite busy')
    const error = new CanvasError('index failed', 'CANVAS_INDEX_FAILED', { cause: rootCause })
    expect(error).toBeInstanceOf(HarnessError)
    expect(error).toBeInstanceOf(CanvasError)
    expect(error.name).toBe('CanvasError')
    expect(error.code).toBe('CANVAS_INDEX_FAILED')
    expect(error.message).toBe('index failed')
    expect(error.cause).toBe(rootCause)
  })

  it('registers a concrete CanvasService subclass and exercises default base methods', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(StubCanvasProvider)
    const provider = ctx.canvas as StubCanvasProvider
    expect(ctx.canvas).toBeInstanceOf(CanvasService)

    const report = await ctx.canvas.ensureIndexed('/workspace')
    expect(report.version).toBe(1)

    const nodeA = brandString<CanvasNodeId>('mod:a.ts')
    const nodeB = brandString<CanvasNodeId>('mod:b.ts')
    const nodeC = brandString<CanvasNodeId>('mod:c.ts')
    const dists = await ctx.canvas.distancesFrom('/workspace', [nodeA], [nodeA, nodeB])
    expect([...dists.values()]).toEqual([Infinity, Infinity])
    const noRoots = await ctx.canvas.distancesFrom('/workspace', [], [nodeB], 2)
    expect(noRoots.get(nodeB)).toBe(Infinity)

    let callCount = 0
    const stubDistances = [3, 1]
    vi.spyOn(ctx.canvas, 'distance').mockImplementation(async () => stubDistances[callCount++] ?? Infinity)
    const multiRoots = await ctx.canvas.distancesFrom('/workspace', [nodeA, nodeB], [nodeC], 6)
    expect(multiRoots.get(nodeC)).toBe(1)
    vi.restoreAllMocks()

    // Base `getSubgraph` handles missing and populated roots.
    const emptySub = await ctx.canvas.getSubgraph('/workspace')
    expect(emptySub.nodes).toEqual([])
    const sysId = brandString<CanvasNodeId>('sys:')
    provider.storedNodes.set(sysId, {
      id: sysId,
      kind: 'system',
      level: 0,
      name: 'system',
      parent: null,
      members: [nodeA, nodeB],
      repr: {},
      tokens: {},
      contentHash: 'h',
      subtreeHash: 'h',
      stale: false,
      notes: [],
    })
    provider.storedNodes.set(nodeA, {
      id: nodeA,
      kind: 'module',
      level: 2,
      name: 'a.ts',
      parent: sysId,
      members: [],
      repr: {},
      tokens: {},
      contentHash: 'ha',
      subtreeHash: 'ha',
      stale: false,
      notes: [],
    })
    const populatedSub = await ctx.canvas.getSubgraph('/workspace', sysId)
    expect(populatedSub.nodes.map(n => n.id)).toEqual([nodeA])
    expect(populatedSub.breadcrumbs).toHaveLength(1)

    // Base `computeAttention` and `resolveFocus`.
    expect(await ctx.canvas.computeAttention('/workspace', [{ query: '   ' }])).toEqual({})
    provider.searchHits = [
      { id: nodeB, kind: 'module', score: 2, why: 'symbol', preview: 'b.ts' },
      { id: nodeA, kind: 'module', score: 0.5, why: 'fts', preview: 'a.ts' },
    ]
    const attn = await ctx.canvas.computeAttention(
      '/workspace',
      [
        { node: nodeA },
        { node: nodeA, weight: 2 },
        { query: 'b' },
        { query: 'b', weight: 0.5 },
      ],
      { signal: new AbortController().signal },
    )
    expect(attn[nodeA]).toBe(1)
    expect(attn[nodeB]).toBe(0.8)
    expect(await ctx.canvas.computeAttention('/workspace', [{ node: nodeA, weight: 0 }])).toEqual({})

    const defaultFocus = ctx.canvas.resolveFocus({ workspaceRoot: ' /workspace ', query: ' target ' })
    expect(defaultFocus.workspaceRoot).toBe('/workspace')
    expect(defaultFocus.query).toBe('target')
    expect(defaultFocus.hops).toBe(2)
    expect(defaultFocus.maxLevel).toBe('source')
    expect(defaultFocus.lines).toBeUndefined()

    const customFocus = ctx.canvas.resolveFocus({
      workspaceRoot: '/workspace',
      query: 'target',
      seeds: [{ node: nodeA }],
      budgetTokens: 1200,
      hops: 9,
      maxLevel: 'symbol',
      lines: [10, 20],
    })
    expect(customFocus.hops).toBe(3)
    expect(customFocus.lines).toEqual([10, 20])
    const focusRes = await ctx.canvas.focus(customFocus)
    expect(focusRes.query).toBe('target')

    const spec = ctx.canvas.resolveSearch({ workspaceRoot: '/workspace', query: 'stub' })
    const search = await ctx.canvas.search(spec)
    expect(search.total).toBe(2)

    const releaseLease = ctx.canvas.retainConsumer()
    releaseLease()

    await fiber.dispose()
    expect(ctx.get('canvas')).toBeUndefined()
  })
})
