import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { ToolsService, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it } from 'vitest'
import * as ToolCanvas from '../src/index.ts'
import {
  locationsFromNodeId,
  presentSearchCall,
  presentSearchResult,
  presentTraceCall,
  presentTraceResult,
  presentUnfoldCall,
  presentUnfoldResult,
  projectUnfoldMeta,
} from '../src/presentation.ts'

type CallId = Parameters<typeof executeModelToolFixture>[1]['callId']
const cid = (raw: string): CallId => brandString<CallId>(raw)
const nid = (raw: string): CanvasNodeId => brandString<CanvasNodeId>(raw)

const tempDirs: string[] = []

async function createFixtureWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-canvas-'))
  tempDirs.push(root)
  const files: Record<string, string> = {
    'src/math.ts': [
      '/** Arithmetic helpers with {{template}} literal in doc. */',
      'let sharedCalls = 0',
      'export function multiply(a: number, b: number): number {',
      '  sharedCalls += 1',
      '  if (a === 0 || b === 0) return 0',
      '  return a * b',
      '}',
      'export function getSharedCalls(): number {',
      '  return sharedCalls',
      '}',
    ].join('\n'),
    'src/calc.ts': [
      'import { multiply } from "./math.ts"',
      'export function area(width: number, height: number): number {',
      '  return multiply(width, height)',
      '}',
    ].join('\n'),
    'src/big.ts': [
      'export function bigRoutine(n: number): number {',
      ...Array.from({ length: 50 }, (_, i) => `  if (n === ${String(i)}) return ${String(i * 2)}`),
      '  return n',
      '}',
    ].join('\n'),
    'pkg/consumer.ts': [
      'import { multiply } from "../src/math.ts"',
      'export function doubleIt(v: number): number {',
      '  return multiply(v, 2)',
      '}',
    ].join('\n'),
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return root
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('@deepseek-ai/dsh-tool-canvas', () => {
  it('validates plugin configuration and assembles prefix-stable prompt guidance with interpolate: false', async () => {
    const workspace = await createFixtureWorkspace()
    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
    await ctx.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      minBlockSymbols: 1,
      segmentFunctionOverLines: 30,
      maxSourceTokens: 100,
    })

    expect(() => {
      ToolCanvas.apply(ctx, { timeoutMs: 0 })
    }).toThrow(RangeError)

    const fiber = await ctx.plugin(ToolCanvas, { defaultWorkspaceRoot: workspace })
    const assembly = await ctx.systemPrompt.assemble({})
    const section = assembly.sections.find(s => s.name === 'tool:canvas')
    expect(section?.interpolate).toBe(false)
    expect(section?.text).toContain('canvas_search')
    expect(assembly.tools.map(t => t.name)).toEqual(
      expect.arrayContaining(['canvas_search', 'canvas_unfold', 'canvas_trace']),
    )

    // Execute with a Session-backed Agent (`ctx.workingDirectory.get(agent.session)`) and without Agent (`defaultWorkspaceRoot`).
    const session = ctx.sessions.create(brandString<SessionId>('canvas-tool-session'))
    const agentStub: Pick<Agent, 'id' | 'session'> = { id: session.id, session }
    const fakeAgent = agentStub as Agent

    const searchOut = await executeModelToolFixture(ctx, {
      callId: cid('call-1'),
      name: 'canvas_search',
      arguments: { query: 'multiply', kinds: ['function'], within: 'blk:src', limit: 5, mode: 'hybrid' },
      signal: new AbortController().signal,
      agent: fakeAgent,
    })
    expect(searchOut.isError).toBe(false)
    expect((searchOut.content[0] as { type: string; text: string }).text).toContain('sym:src/math.ts#multiply')

    // Capped search formatting (`limit: 1` when multiple functions match) & zero-hit formatting.
    const cappedSearch = await executeModelToolFixture(ctx, {
      callId: cid('call-1b'),
      name: 'canvas_search',
      arguments: { query: 'src/', limit: 1 },
      signal: new AbortController().signal,
    })
    expect(cappedSearch.isError).toBe(false)
    expect((cappedSearch.content[0] as { text: string }).text).toContain('truncated=true')

    const emptySearch = await executeModelToolFixture(ctx, {
      callId: cid('call-1c'),
      name: 'canvas_search',
      arguments: { query: 'nonexistentSymbolXyz' },
      signal: new AbortController().signal,
    })
    expect((emptySearch.content[0] as { text: string }).text).toContain('No canvas nodes matched')

    // Unfold L4 source with `lines: [2, 6]`, block unfold (no span), and oversized function segment refusal.
    const unfoldSource = await executeModelToolFixture(ctx, {
      callId: cid('call-2'),
      name: 'canvas_unfold',
      arguments: { node: 'sym:src/math.ts#multiply', to: 'source', lines: [2, 6], reason: 'verify multiply logic' },
      signal: new AbortController().signal,
      agent: fakeAgent,
    })
    expect(unfoldSource.isError).toBe(false)
    expect((unfoldSource.content[0] as { text: string }).text).toContain('<source src/math.ts L2-6')

    const unfoldBlock = await executeModelToolFixture(ctx, {
      callId: cid('call-2-blk'),
      name: 'canvas_unfold',
      arguments: { node: 'blk:src', reason: 'inspect block boundary' },
      signal: new AbortController().signal,
    })
    expect(unfoldBlock.isError).toBe(false)

    const unfoldCapped = await executeModelToolFixture(ctx, {
      callId: cid('call-2b'),
      name: 'canvas_unfold',
      arguments: { node: 'sym:src/big.ts#bigRoutine', to: 'source', reason: 'inspect whole routine' },
      signal: new AbortController().signal,
    })
    expect(unfoldCapped.isError).toBe(false)
    expect((unfoldCapped.content[0] as { text: string }).text).toContain('seg:src/big.ts#bigRoutine@1')

    // Trace callers of `multiply`, default trace args, hyperedge trace, and block-level trace.
    const traceOut = await executeModelToolFixture(ctx, {
      callId: cid('call-3'),
      name: 'canvas_trace',
      arguments: { node: 'sym:src/math.ts#multiply', edge: 'calls', dir: 'in', hops: 1, at: 'symbol' },
      signal: new AbortController().signal,
      agent: fakeAgent,
    })
    expect(traceOut.isError).toBe(false)
    expect((traceOut.content[0] as { text: string }).text).toContain('sym:src/calc.ts#area')

    const traceDefaults = await executeModelToolFixture(ctx, {
      callId: cid('call-3b'),
      name: 'canvas_trace',
      arguments: { node: 'sym:src/math.ts#multiply' },
      signal: new AbortController().signal,
    })
    expect(traceDefaults.isError).toBe(false)
    expect((traceDefaults.content[0] as { text: string }).text).toContain('hyper:')

    await ctx.canvas.setSummary(workspace, nid('blk:src'), 'Source block')
    const sysNeighbors = await executeModelToolFixture(ctx, {
      callId: cid('call-3c'),
      name: 'canvas_trace',
      arguments: { node: 'blk:src' },
      signal: new AbortController().signal,
    })
    expect(sysNeighbors.isError).toBe(false)

    // Structured failure assertions (`error.info.name` and `error.info.code`).
    const badSearch = await executeModelToolFixture(ctx, {
      callId: cid('err-1'),
      name: 'canvas_search',
      arguments: { query: '   ' },
      signal: new AbortController().signal,
    })
    expect(badSearch.isError).toBe(true)
    expect(badSearch.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    const badSearchLimit = await executeModelToolFixture(ctx, {
      callId: cid('err-1b'),
      name: 'canvas_search',
      arguments: { query: 'multiply', limit: 0 },
      signal: new AbortController().signal,
    })
    expect(badSearchLimit.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })

    for (const badUnfoldArgs of [
      { node: '  ', reason: 'ok' },
      { node: 'sys:', reason: '  ' },
      { node: 'sym:src/math.ts#multiply', lines: [1], reason: 'bad tuple length' },
      { node: 'sym:src/math.ts#multiply', lines: [5, 2], reason: 'reversed lines' },
    ]) {
      const res = await executeModelToolFixture(ctx, {
        callId: cid('err-unfold'),
        name: 'canvas_unfold',
        arguments: badUnfoldArgs,
        signal: new AbortController().signal,
      })
      expect(res.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    }

    const missingNode = await executeModelToolFixture(ctx, {
      callId: cid('err-missing'),
      name: 'canvas_unfold',
      arguments: { node: 'sym:src/math.ts#missing', reason: 'missing target' },
      signal: new AbortController().signal,
    })
    expect(missingNode.error?.info).toMatchObject({ name: 'CanvasError', code: 'CANVAS_NODE_NOT_FOUND' })

    for (const badTraceArgs of [
      { node: '   ' },
      { node: 'sym:src/math.ts#multiply', hops: 9 },
    ]) {
      const res = await executeModelToolFixture(ctx, {
        callId: cid('err-trace'),
        name: 'canvas_trace',
        arguments: badTraceArgs,
        signal: new AbortController().signal,
      })
      expect(res.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    }

    // Cancellation propagates `AbortError` (`ABORTED` / `ABORTED_BEFORE_DISPATCH`).
    const abortedController = new AbortController()
    abortedController.abort()
    const abortedCall = await executeModelToolFixture(ctx, {
      callId: cid('err-abort'),
      name: 'canvas_search',
      arguments: { query: 'multiply' },
      signal: abortedController.signal,
    })
    expect(abortedCall.isError).toBe(true)
    expect(abortedCall.error?.info?.name).toBe('AbortError')
    expect([TOOL_ABORTED, 'ABORTED_BEFORE_DISPATCH']).toContain(abortedCall.error?.info?.code)

    await fiber.dispose()

    // Fallback path using `ctx.workingDirectory.defaultDirectory` when neither `agent` nor `defaultWorkspaceRoot` is set,
    // and direct `apply(ctx, {})` default `timeoutMs` fallback.
    ToolCanvas.apply(ctx, {})
    const fallbackOut = await executeModelToolFixture(ctx, {
      callId: cid('call-fallback'),
      name: 'canvas_search',
      arguments: { query: 'area', within: '   ' },
      signal: new AbortController().signal,
    })
    expect(fallbackOut.isError).toBe(false)
  })

  it('throws ToolContextUnavailableError when invoked without workingDirectory or fallback root', async () => {
    const bareCtx = new Context()
    await bareCtx.plugin(SessionStore)
    await bareCtx.plugin(SessionProjectionRegistry)
    await bareCtx.plugin(SystemPrompt)
    await bareCtx.plugin(ToolsService)
    await bareCtx.plugin(NativeToolExecutor)
    await bareCtx.plugin(CanvasIndexerService, { storeDir: ':memory:' })
    ToolCanvas.apply(bareCtx, {})
    const missingWd = await executeModelToolFixture(bareCtx, {
      callId: cid('c1'),
      name: 'canvas_search',
      arguments: { query: 'multiply' },
      signal: new AbortController().signal,
    })
    expect(missingWd.isError).toBe(true)
    expect(missingWd.error?.info).toMatchObject({
      name: 'ToolContextUnavailableError',
      code: 'TOOL_CONTEXT_UNAVAILABLE',
    })
  })

  it('presents pure pending and completed Host cards for search, unfold, and trace', () => {
    expect(locationsFromNodeId('blk:payments')).toBeUndefined()
    expect(locationsFromNodeId('mod:src/a.ts')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('sym:src/a.ts')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('sym:src/a.ts#fn', [12, 20])).toEqual([{ path: 'src/a.ts', line: 12 }])
    expect(locationsFromNodeId('seg:src/a.ts')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('seg:src/a.ts#fn@2')).toEqual([{ path: 'src/a.ts' }])

    expect(presentSearchCall(null)).toBeUndefined()
    expect(presentSearchCall({ query: 'refund' })).toEqual({
      card: 'generic',
      title: 'Search code canvas: refund',
      kind: 'search',
    })
    expect(presentSearchResult({ query: 'refund' }, { content: [], isError: true })).toBeUndefined()
    expect(presentSearchResult({ query: 'refund' }, { content: [], isError: false })).toBeUndefined()
    expect(presentSearchResult({ query: 'refund' }, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentSearchResult({ query: 'refund' }, {
      content: [],
      isError: false,
      meta: { hitCount: 1, total: 1, truncated: false },
    })).toEqual({ card: 'generic', title: 'Canvas search: 1 hit for "refund"' })
    expect(presentSearchResult({ query: 'refund' }, {
      content: [],
      isError: false,
      meta: { hitCount: 5, total: 12, truncated: true },
    })).toEqual({ card: 'generic', title: 'Canvas search: 5 of 12 hits for "refund"' })

    expect(projectUnfoldMeta({
      resolvedLevel: 'source',
      text: '<source src/data.customext L1-2>\nnot-numbered\n   1| hello\n</source>',
      estimatedTokens: 10,
      budgetExceeded: false,
      span: { path: 'src/data.customext', startLine: 1, endLine: 2 },
    })).toEqual({
      resolvedLevel: 'source',
      path: 'src/data.customext',
      offset: 1,
      totalLines: 2,
      lines: [{ number: 1, text: 'hello' }],
    })

    expect(presentUnfoldCall({})).toBeUndefined()
    expect(presentUnfoldCall({ node: 'blk:payments', to: 'boundary' })).toEqual({
      card: 'generic',
      title: 'Unfold blk:payments (boundary)',
      kind: 'read',
    })
    expect(presentUnfoldCall({ node: 'sym:src/a.ts#fn', lines: [3, 9] })).toEqual({
      card: 'generic',
      title: 'Unfold sym:src/a.ts#fn (auto)',
      kind: 'read',
      locations: [{ path: 'src/a.ts', line: 3 }],
    })
    expect(presentUnfoldResult({ node: 'sym:src/a.ts#fn' }, { content: [], isError: true })).toBeUndefined()
    expect(presentUnfoldResult({ node: 'sym:src/a.ts#fn' }, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentUnfoldResult({ node: 'sym:src/a.ts#fn' }, {
      content: [{ type: 'text', text: 'raw' }],
      isError: false,
      meta: {
        resolvedLevel: 'source',
        path: 'src/a.ts',
        offset: 10,
        totalLines: 50,
        lang: 'ts',
        lines: [{ number: 10, text: 'return 1' }, 'malformed-ignored'],
      },
    })).toEqual({
      card: 'read',
      title: 'Unfolded sym:src/a.ts#fn (source)',
      path: 'src/a.ts',
      offset: 10,
      lines: [{ number: 10, text: 'return 1' }],
      totalLines: 50,
      lang: 'ts',
      content: [{ type: 'text', text: 'raw' }],
    })
    expect(presentUnfoldResult({ node: 'mod:src/a.unknown' }, {
      content: [{ type: 'text', text: 'raw' }],
      isError: false,
      meta: {
        resolvedLevel: 'source',
        path: 'src/a.unknown',
        offset: 1,
        totalLines: 1,
        lines: [{ number: 1, text: 'x' }],
      },
    })).toEqual({
      card: 'read',
      title: 'Unfolded mod:src/a.unknown (source)',
      path: 'src/a.unknown',
      offset: 1,
      lines: [{ number: 1, text: 'x' }],
      totalLines: 1,
      content: [{ type: 'text', text: 'raw' }],
    })
    expect(presentUnfoldResult({ node: 'sym:src/a.ts#fn' }, {
      content: [],
      isError: false,
      meta: { resolvedLevel: 'symbol', budgetExceeded: false },
    })).toEqual({
      card: 'generic',
      title: 'Unfolded sym:src/a.ts#fn (symbol)',
    })
    expect(presentUnfoldResult({ node: 'sym:src/a.ts#fn' }, {
      content: [],
      isError: false,
      meta: { resolvedLevel: 'symbol', budgetExceeded: true },
    })).toEqual({
      card: 'generic',
      title: 'Unfolded sym:src/a.ts#fn (symbol) [segment cap]',
    })

    expect(presentTraceCall({})).toBeUndefined()
    expect(presentTraceCall({ node: 'blk:payments' })).toEqual({
      card: 'generic',
      title: 'Trace blk:payments',
      kind: 'search',
    })
    expect(presentTraceCall({ node: 'sym:src/a.ts#fn' })).toEqual({
      card: 'generic',
      title: 'Trace sym:src/a.ts#fn',
      kind: 'search',
      locations: [{ path: 'src/a.ts' }],
    })
    expect(presentTraceResult({ node: 'sym:src/a.ts#fn' }, { content: [], isError: true })).toBeUndefined()
    expect(presentTraceResult({ node: 'sym:src/a.ts#fn' }, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentTraceResult({ node: 'sym:src/a.ts#fn' }, {
      content: [],
      isError: false,
      meta: { neighborCount: 1 },
    })).toEqual({
      card: 'generic',
      title: 'Canvas trace: 1 neighbor from sym:src/a.ts#fn',
    })
    expect(presentTraceResult({ node: 'sym:src/a.ts#fn' }, {
      content: [],
      isError: false,
      meta: { neighborCount: 3 },
    })).toEqual({
      card: 'generic',
      title: 'Canvas trace: 3 neighbors from sym:src/a.ts#fn',
    })
  })

  it('executes canvas_fold and canvas_view with canvasContext, fails cleanly without it, and tests fold/view presenters', async () => {
    const { default: CanvasContextServiceImpl } = await import('@deepseek-ai/dsh-canvas-context')
    const { default: TokenMeter } = await import('@deepseek-ai/dsh-token-meter')
    const {
      presentFoldCall,
      presentFoldResult,
      presentViewCall,
      presentViewResult,
    } = await import('../src/presentation.ts')

    // Pure presenters for canvas_fold and canvas_view.
    expect(presentFoldCall({})).toBeUndefined()
    expect(presentFoldCall({ node: 'mod:src/a.ts' })).toEqual({
      card: 'generic',
      title: 'Fold mod:src/a.ts -> map',
      kind: 'other',
    })
    expect(presentFoldCall({ node: 'mod:src/a.ts', to: 'module' })).toEqual({
      card: 'generic',
      title: 'Fold mod:src/a.ts -> module',
      kind: 'other',
    })
    expect(presentFoldResult({ node: 'mod:src/a.ts' }, { content: [], isError: true })).toBeUndefined()
    expect(presentFoldResult({ node: 'mod:src/a.ts' }, {
      content: [],
      isError: false,
      meta: { to: 'symbol', reclaimedTokens: 120 },
    })).toEqual({
      card: 'generic',
      title: 'Folded mod:src/a.ts -> symbol (-120 tok)',
    })
    expect(presentFoldResult({ node: 'mod:src/a.ts' }, {
      content: [],
      isError: false,
      meta: {},
    })).toEqual({
      card: 'generic',
      title: 'Folded mod:src/a.ts -> map (-0 tok)',
    })

    expect(presentViewCall({})).toEqual({
      card: 'generic',
      title: 'Canvas view (inspect)',
      kind: 'read',
    })
    expect(presentViewCall({ action: 'pin', node: 'mod:src/a.ts' })).toEqual({
      card: 'generic',
      title: 'Canvas view (pin) mod:src/a.ts',
      kind: 'read',
    })
    expect(presentViewResult({}, { content: [], isError: true })).toBeUndefined()
    expect(presentViewResult({}, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentViewResult({}, {
      content: [],
      isError: false,
      meta: { usedTokens: 400, budgetTokens: 12000, entryCount: 2 },
    })).toEqual({
      card: 'generic',
      title: 'Canvas view: 2 opened (400/12000 tok)',
    })

    // Without canvasContext mounted, canvas_fold and canvas_view throw ToolContextUnavailableError.
    const noCtx = new Context()
    await noCtx.plugin(LocalFileSystem)
    await noCtx.plugin(SessionStore)
    await noCtx.plugin(SessionProjectionRegistry)
    await noCtx.plugin(SystemPrompt)
    await noCtx.plugin(ToolsService)
    await noCtx.plugin(NativeToolExecutor)
    await noCtx.plugin(WorkingDirectoryService)
    await noCtx.plugin(CanvasIndexerService, { storeDir: ':memory:' })
    ToolCanvas.apply(noCtx, {})
    const noCtxFold = await executeModelToolFixture(noCtx, {
      callId: cid('no-ctx-fold'),
      name: 'canvas_fold',
      arguments: { node: 'mod:src/math.ts' },
      signal: new AbortController().signal,
    })
    expect(noCtxFold.isError).toBe(true)
    expect(noCtxFold.error?.info?.name).toBe('ToolContextUnavailableError')
    await noCtx.fiber.dispose()

    // Full integration with canvasContext mounted.
    const workspace = await createFixtureWorkspace()
    const fullCtx = new Context()
    await fullCtx.plugin(LocalFileSystem)
    await fullCtx.plugin(SessionStore)
    await fullCtx.plugin(SessionProjectionRegistry)
    await fullCtx.plugin(SystemPrompt)
    await fullCtx.plugin(TokenMeter)
    await fullCtx.plugin(ToolsService)
    await fullCtx.plugin(NativeToolExecutor)
    await fullCtx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
    await fullCtx.plugin(CanvasIndexerService, { storeDir: ':memory:' })
    await fullCtx.plugin(CanvasContextServiceImpl, { budgetTokens: 8000 })
    await fullCtx.plugin(ToolCanvas, {})
    try {
      const session = fullCtx.sessions.create(brandString<SessionId>('tool-canvas-ctx-s1'))
      const fakeAgent = { id: session.id, session } as Agent

      // Missing agent session fails explicitly.
      const noAgentView = await executeModelToolFixture(fullCtx, {
        callId: cid('no-agent-view'),
        name: 'canvas_view',
        arguments: {},
        signal: new AbortController().signal,
      })
      expect(noAgentView.isError).toBe(true)
      expect(noAgentView.error?.info?.name).toBe('ToolContextUnavailableError')

      // Unfold records into canvasContext automatically.
      const unfolded = await executeModelToolFixture(fullCtx, {
        callId: cid('u-1'),
        name: 'canvas_unfold',
        arguments: { node: 'mod:src/math.ts', to: 'source', reason: 'inspect math' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(unfolded.isError).toBe(false)
      expect(fullCtx.canvasContext.getView(session).entries['mod:src/math.ts']).toBeDefined()
      // The tool records its call id so the context can later replace this tool/result in model context.
      expect(fullCtx.canvasContext.getView(session).entries['mod:src/math.ts']?.callId).toBe('u-1')

      // Pin, unpin, note, and inspect via canvas_view.
      const pinned = await executeModelToolFixture(fullCtx, {
        callId: cid('v-pin'),
        name: 'canvas_view',
        arguments: { action: 'pin', node: 'mod:src/math.ts' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(pinned.isError).toBe(false)
      expect((pinned.content[0] as { text: string }).text).toContain('[pinned]')

      const noted = await executeModelToolFixture(fullCtx, {
        callId: cid('v-note'),
        name: 'canvas_view',
        arguments: { action: 'note', node: 'mod:src/math.ts', note: 'multiply is pure' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(noted.isError).toBe(false)

      const globalNote = await executeModelToolFixture(fullCtx, {
        callId: cid('v-note-2'),
        name: 'canvas_view',
        arguments: { action: 'note', note: 'session wide note' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(globalNote.isError).toBe(false)

      const unpinned = await executeModelToolFixture(fullCtx, {
        callId: cid('v-unpin'),
        name: 'canvas_view',
        arguments: { action: 'unpin', node: 'mod:src/math.ts' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(unpinned.isError).toBe(false)

      const inspected = await executeModelToolFixture(fullCtx, {
        callId: cid('v-inspect'),
        name: 'canvas_view',
        arguments: {},
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(inspected.isError).toBe(false)

      const inspectedExplicit = await executeModelToolFixture(fullCtx, {
        callId: cid('v-inspect-2'),
        name: 'canvas_view',
        arguments: { action: 'inspect' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(inspectedExplicit.isError).toBe(false)
      const viewTool = fullCtx.tools.executable('canvas_view')
      expect(viewTool).toBeDefined()
      expect(viewTool?.isConcurrencySafe?.({})).toBe(true)
      expect(viewTool?.isConcurrencySafe?.({ action: 'inspect' })).toBe(true)
      expect(viewTool?.isConcurrencySafe?.({ action: 'pin', node: 'mod:src/math.ts' })).toBe(false)

      // Validation errors for canvas_fold and canvas_view.
      for (const bad of [
        { name: 'canvas_fold', args: { node: '   ' } },
        { name: 'canvas_view', args: { action: 'pin' } },
        { name: 'canvas_view', args: { action: 'note' } },
        { name: 'canvas_view', args: { action: 'note', note: '   ' } },
      ]) {
        const res = await executeModelToolFixture(fullCtx, {
          callId: cid('v-bad'),
          name: bad.name,
          arguments: bad.args,
          signal: new AbortController().signal,
          agent: fakeAgent,
        })
        expect(res.isError).toBe(true)
        expect(res.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
      }

      // Fold to coarser level, then fold back to map.
      const foldModule = await executeModelToolFixture(fullCtx, {
        callId: cid('f-1'),
        name: 'canvas_fold',
        arguments: { node: 'mod:src/math.ts', to: 'module', note: 'done reading source' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(foldModule.isError).toBe(false)
      expect(fullCtx.canvasContext.getView(session).entries['mod:src/math.ts']?.level).toBe('module')

      const foldMap = await executeModelToolFixture(fullCtx, {
        callId: cid('f-2'),
        name: 'canvas_fold',
        arguments: { node: 'mod:src/math.ts' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(foldMap.isError).toBe(false)
      expect(fullCtx.canvasContext.getView(session).entries['mod:src/math.ts']).toBeUndefined()
    } finally {
      await fullCtx.fiber.dispose()
    }
  })

  it('replays a recorded multi-step canvas session and shrinks the model-visible tool payloads', async () => {
    const { default: CanvasContextServiceImpl } = await import('@deepseek-ai/dsh-canvas-context')
    const { default: TokenMeter } = await import('@deepseek-ai/dsh-token-meter')
    const { createToolResultMessage } = await import('@deepseek-ai/dsh-llm')
    const workspace = await createFixtureWorkspace()
    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
    await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 1 })
    await ctx.plugin(CanvasContextServiceImpl, { budgetTokens: 200, enableSystemMap: false })
    await ctx.plugin(ToolCanvas, {})
    try {
      const session = ctx.sessions.create(brandString<SessionId>('tool-canvas-recorded'))
      const agent = { id: session.id, session } as Agent
      let step = 0
      const rawTokens: number[] = []
      // Drive each call through the real tool pipeline, then commit its result the way the agent loop does.
      const run = async (id: string, name: string, args: Record<string, unknown>) => {
        step += 1
        const result = await executeModelToolFixture(ctx, {
          callId: cid(id), name, arguments: args, signal: new AbortController().signal, agent,
        })
        expect(result.isError).toBe(false)
        const message = createToolResultMessage({ callId: cid(id), content: result.content, isError: false })
        rawTokens.push(ctx.tokenMeter.estimateMessage(message))
        session.append('tool/result', { turn: 1, step, message }, { surfaceOp: 'append' })
      }

      await run('r-1', 'canvas_unfold', { node: 'mod:src/math.ts', to: 'source', reason: 'inspect multiply' })
      await run('r-2', 'canvas_unfold', { node: 'sym:src/big.ts#bigRoutine', to: 'source', reason: 'inspect big routine' })
      await run('r-3', 'canvas_view', {})
      const eviction = await ctx.canvasContext.enforceBudget(session, workspace)
      expect(eviction.evicted.length).toBeGreaterThan(0)
      await run('r-4', 'canvas_unfold', { node: 'mod:src/calc.ts', to: 'source', reason: 'inspect caller' })
      await run('r-5', 'canvas_fold', { node: 'mod:src/calc.ts', note: 'area delegates to multiply' })

      const surfaceResults = () => session.surface.nodes
        .map(seq => session.eventAt(seq))
        .filter(event => event?.type === 'tool/result')
        .map(event => (event as Extract<NonNullable<typeof event>, { type: 'tool/result' }>).data.message)
      const visible = surfaceResults()
      const visibleTokens = visible.reduce((sum, m) => sum + ctx.tokenMeter.estimateMessage(m), 0)
      const totalRaw = rawTokens.reduce((a, b) => a + b, 0)
      expect(visible).toHaveLength(5)
      expect(visibleTokens).toBeLessThan(totalRaw)
      const view = ctx.canvasContext.getView(session)
      expect(view.usedTokens).toBeLessThanOrEqual(200)
      expect(view.entries['mod:src/calc.ts']).toBeUndefined()

      // Golden: the model-visible tool payloads after replacement (workspace path normalized).
      const normalize = (text: string) => text.replaceAll(workspace.replaceAll('\\', '/'), '<ws>').replaceAll(workspace, '<ws>')
      const golden = visible.map(m => ({
        callId: String(m.toolCallId),
        text: normalize(m.content.map(b => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n')),
      }))
      expect(golden).toMatchSnapshot()

      // Replaying the committed log rebuilds the same view and the same model-visible surface.
      const seed = Array.from({ length: session.seq }, (_, i) => session.eventAt(i as Parameters<typeof session.eventAt>[0])!)
      const replayed = ctx.sessions.create(brandString<SessionId>('tool-canvas-recorded-replay'), { seed })
      expect(ctx.canvasContext.getView(replayed)).toEqual(view)
      expect(replayed.surface.nodes).toEqual(session.surface.nodes)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('registers the bundled canvas-navigation skill when ctx.skills is mounted', async () => {
    const { default: SkillRegistry } = await import('@deepseek-ai/dsh-skill')
    const { registerCanvasNavigationSkill } = await import('../src/skill.ts')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    registerCanvasNavigationSkill(ctx)
    await new Promise(resolve => setTimeout(resolve, 0))
    try {
      const listed = await ctx.skills.list()
      expect(listed).toHaveLength(1)
      expect(listed[0]?.name).toBe('canvas-navigation')
      const loaded = await ctx.skills.get('canvas-navigation')
      expect(loaded?.content).toContain('canvas_fold')
      expect(loaded?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
