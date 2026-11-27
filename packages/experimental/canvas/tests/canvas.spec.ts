import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { describe, expect, it, vi } from 'vitest'
import CanvasService, {
  CanvasError,
  type CanvasEdge,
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

  override getNode(): Promise<CanvasNode | undefined> {
    return Promise.resolve(undefined)
  }

  override getEdges(): Promise<readonly CanvasEdge[]> {
    return Promise.resolve([])
  }

  override distance(): Promise<number> {
    return Promise.resolve(Infinity)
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
    return Promise.resolve({ indexVersion: 1, hits: [], truncated: false, total: 0 })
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
  it('constructs CanvasError with stable code, name, and chained cause', () => {
    const rootCause = new Error('sqlite busy')
    const error = new CanvasError('index failed', 'CANVAS_INDEX_FAILED', { cause: rootCause })
    expect(error).toBeInstanceOf(HarnessError)
    expect(error).toBeInstanceOf(CanvasError)
    expect(error.name).toBe('CanvasError')
    expect(error.code).toBe('CANVAS_INDEX_FAILED')
    expect(error.message).toBe('index failed')
    expect(error.cause).toBe(rootCause)
  })

  it('registers a concrete CanvasService subclass on ctx.canvas and unwinds on disposal', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(StubCanvasProvider)
    expect(ctx.canvas).toBeInstanceOf(CanvasService)

    const report = await ctx.canvas.ensureIndexed('/workspace')
    expect(report.version).toBe(1)
    // Default multi-root distance falls back to pairwise `distance` (stub: always unreachable).
    const nodeA = 'mod:a.ts' as CanvasNodeId
    const nodeB = 'mod:b.ts' as CanvasNodeId
    const nodeC = 'mod:c.ts' as CanvasNodeId
    const dists = await ctx.canvas.distancesFrom('/workspace', [nodeA], [nodeA, nodeB])
    expect([...dists.values()]).toEqual([Infinity, Infinity])
    const noRoots = await ctx.canvas.distancesFrom('/workspace', [], [nodeB], 2)
    expect(noRoots.get(nodeB)).toBe(Infinity)

    // Multi-root: second root is closer; covers the `d < best` branch.
    let callCount = 0
    const stubDistances = [3, 1] // first root → 3, second root → 1 (closer)
    vi.spyOn(ctx.canvas, 'distance').mockImplementation(async () => {
      return stubDistances[callCount++] ?? Infinity
    })
    const multiRoots = await ctx.canvas.distancesFrom('/workspace', [nodeA, nodeB], [nodeC], 6)
    expect(multiRoots.get(nodeC)).toBe(1) // minimum of 3 and 1
    vi.restoreAllMocks()
    const spec = ctx.canvas.resolveSearch({ workspaceRoot: '/workspace', query: 'stub' })
    const search = await ctx.canvas.search(spec)
    expect(search.total).toBe(0)

    await fiber.dispose()
    expect(ctx.get('canvas')).toBeUndefined()
  })
})
