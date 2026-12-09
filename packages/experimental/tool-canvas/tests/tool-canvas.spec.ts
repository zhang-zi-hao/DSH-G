import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas'
import CanvasContextService from '@deepseek-ai/dsh-canvas-context'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { ToolsService, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it } from 'vitest'
import * as ToolCanvas from '../src/index.ts'
import {
  locationsFromNodeId,
  presentFocusCall,
  presentFocusResult,
  presentNoteCall,
  presentNoteResult,
  projectFocusMeta,
  projectNoteMeta,
} from '../src/presentation.ts'
import { registerCanvasNavigationSkill } from '../src/skill.ts'

type CallId = Parameters<typeof executeModelToolFixture>[1]['callId']
const cid = (raw: string): CallId => brandString<CallId>(raw)

const tempDirs: string[] = []

async function createFixtureWorkspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-canvas-v2-'))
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

describe('@deepseek-ai/dsh-tool-canvas v2', () => {
  it('validates plugin configuration, keeps systemPrompt section static, and executes canvas_focus across seeds and levels', async () => {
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
    })

    expect(() => {
      ToolCanvas.apply(ctx, { timeoutMs: 0 })
    }).toThrow(RangeError)
    expect(() => {
      ToolCanvas.apply(ctx, { defaultBudgetTokens: 50 })
    }).toThrow(RangeError)
    expect(() => {
      ToolCanvas.apply(ctx, { maxFocusLevel: 'invalid' as CanvasUnfoldLevel })
    }).toThrow(RangeError)

    const fiber = await ctx.plugin(ToolCanvas, { defaultWorkspaceRoot: workspace })
    const assembly = await ctx.systemPrompt.assemble({})
    const section = assembly.sections.find(s => s.name === 'tool:canvas')
    expect(section?.interpolate).toBe(false)
    expect(section?.text).toContain('canvas_focus')
    expect(section?.text).toContain('canvas_note')
    expect(assembly.tools.map(t => t.name).sort()).toEqual(['canvas_focus', 'canvas_note'])

    const focusTool = ctx.tools.executable('canvas_focus')
    expect(focusTool?.isConcurrencySafe?.({ query: 'multiply' })).toBe(true)

    const session = ctx.sessions.create(brandString<SessionId>('canvas-tool-s1'))
    const fakeAgent = { id: session.id, session } as Agent

    // Symbol query with session agent + explicit window.
    const focusSymbol = await executeModelToolFixture(ctx, {
      callId: cid('focus-1'),
      name: 'canvas_focus',
      arguments: { query: 'multiply', hops: 2, budgetTokens: 2400, lines: [2, 7] },
      signal: new AbortController().signal,
      agent: fakeAgent,
    })
    expect(focusSymbol.isError).toBe(false)
    const text1 = (focusSymbol.content[0] as { text: string }).text
    expect(text1).toContain('<canvas-focus')
    expect(text1).toContain('sym:src/math.ts#multiply')

    // Explicit node ID prefixes (`blk:`, `mod:`, `sym:`, `seg:`) without session agent (`defaultWorkspaceRoot`).
    for (const explicitNode of [
      'blk:src',
      'mod:src/math.ts',
      'sym:src/math.ts#multiply',
      'seg:src/big.ts#bigRoutine@1',
    ]) {
      const res = await executeModelToolFixture(ctx, {
        callId: cid(`focus-${explicitNode}`),
        name: 'canvas_focus',
        arguments: { query: explicitNode },
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
    }

    // Argument validation failures.
    for (const badArgs of [
      { query: '   ' },
      { query: 'multiply', hops: 0 },
      { query: 'multiply', hops: 5 },
      { query: 'multiply', budgetTokens: 20 },
      { query: 'multiply', lines: [1] },
      { query: 'multiply', lines: [8, 3] },
    ]) {
      const bad = await executeModelToolFixture(ctx, {
        callId: cid('err-focus'),
        name: 'canvas_focus',
        arguments: badArgs,
        signal: new AbortController().signal,
      })
      expect(bad.isError).toBe(true)
      expect(bad.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
    }

    // Cooperative cancellation.
    const aborted = new AbortController()
    aborted.abort()
    const abortedRes = await executeModelToolFixture(ctx, {
      callId: cid('err-abort'),
      name: 'canvas_focus',
      arguments: { query: 'multiply' },
      signal: aborted.signal,
    })
    expect(abortedRes.isError).toBe(true)
    expect(abortedRes.error?.info?.name).toBe('AbortError')
    expect([TOOL_ABORTED, 'ABORTED_BEFORE_DISPATCH']).toContain(abortedRes.error?.info?.code)

    await fiber.dispose()

    // Re-apply with `maxFocusLevel: 'symbol'` (Ablation Variant E) and fallback `workingDirectory.defaultDirectory`.
    ToolCanvas.apply(ctx, { maxFocusLevel: 'symbol' })
    const cappedLevel = await executeModelToolFixture(ctx, {
      callId: cid('focus-symbol-cap'),
      name: 'canvas_focus',
      arguments: { query: 'multiply' },
      signal: new AbortController().signal,
    })
    expect(cappedLevel.isError).toBe(false)
    expect((cappedLevel.content[0] as { text: string }).text).not.toContain('<source ')

    await ctx.fiber.dispose()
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
    try {
      const missingWd = await executeModelToolFixture(bareCtx, {
        callId: cid('c1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        signal: new AbortController().signal,
      })
      expect(missingWd.isError).toBe(true)
      expect(missingWd.error?.info).toMatchObject({
        name: 'ToolContextUnavailableError',
        code: 'TOOL_CONTEXT_UNAVAILABLE',
      })

      const missingCtxNote = await executeModelToolFixture(bareCtx, {
        callId: cid('c2'),
        name: 'canvas_note',
        arguments: { text: 'invariant' },
        signal: new AbortController().signal,
      })
      expect(missingCtxNote.isError).toBe(true)
      expect(missingCtxNote.error?.info?.name).toBe('ToolContextUnavailableError')
    } finally {
      await bareCtx.fiber.dispose()
    }
  })

  it('records focus slices, hash-anchored notes, and pin states into canvasContext', async () => {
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
    await ctx.plugin(CanvasContextService, { budgetTokens: 8000 })
    await ctx.plugin(ToolCanvas, {})

    try {
      const session = ctx.sessions.create(brandString<SessionId>('tool-canvas-ctx-s2'))
      const fakeAgent = { id: session.id, session } as Agent

      // Missing agent session on canvas_note fails cleanly.
      const noAgentNote = await executeModelToolFixture(ctx, {
        callId: cid('no-agent-note'),
        name: 'canvas_note',
        arguments: { text: 'note without session' },
        signal: new AbortController().signal,
      })
      expect(noAgentNote.isError).toBe(true)
      expect(noAgentNote.error?.info?.name).toBe('ToolContextUnavailableError')

      // `canvas_focus` records focus items and PPR attention into `canvasContext`.
      const focused = await executeModelToolFixture(ctx, {
        callId: cid('f-1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(focused.isError).toBe(false)
      const viewAfterFocus = ctx.canvasContext.getView(session)
      expect(Object.keys(viewAfterFocus.entries).length).toBeGreaterThan(0)
      expect(Object.keys(viewAfterFocus.attention ?? {}).length).toBeGreaterThan(0)

      // Anchored `canvas_note` with `pin: true` records `contentHash` and pins the node.
      const anchoredPin = await executeModelToolFixture(ctx, {
        callId: cid('n-1'),
        name: 'canvas_note',
        arguments: {
          text: 'multiply increments sharedCalls before zero short-circuit',
          node: 'sym:src/math.ts#multiply',
          pin: true,
        },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(anchoredPin.isError).toBe(false)
      expect((anchoredPin.content[0] as { text: string }).text).toContain('[pinned]')
      const viewAfterPin = ctx.canvasContext.getView(session)
      expect(viewAfterPin.entries['sym:src/math.ts#multiply']?.pinned).toBe(true)
      expect(viewAfterPin.notes[0]?.contentHash).toBeDefined()

      // Unpin via `canvas_note(..., pin: false)`.
      const unpinned = await executeModelToolFixture(ctx, {
        callId: cid('n-2'),
        name: 'canvas_note',
        arguments: {
          text: 'done editing multiply',
          node: 'sym:src/math.ts#multiply',
          pin: false,
        },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(unpinned.isError).toBe(false)
      expect((unpinned.content[0] as { text: string }).text).toContain('[unpinned]')
      expect(ctx.canvasContext.getView(session).entries['sym:src/math.ts#multiply']?.pinned).toBe(false)

      // Note on unknown node (`contentHash` omitted) and session-wide note (`node` omitted).
      const unknownNodeNote = await executeModelToolFixture(ctx, {
        callId: cid('n-3'),
        name: 'canvas_note',
        arguments: { text: 'pending module to create', node: 'mod:src/future.ts' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(unknownNodeNote.isError).toBe(false)

      const sessionNote = await executeModelToolFixture(ctx, {
        callId: cid('n-4'),
        name: 'canvas_note',
        arguments: { text: 'workspace uses strict ESM imports' },
        signal: new AbortController().signal,
        agent: fakeAgent,
      })
      expect(sessionNote.isError).toBe(false)
      expect((sessionNote.content[0] as { text: string }).text).toContain('on session:')

      // Validation errors for `canvas_note`.
      for (const badNote of [
        { text: '   ' },
        { text: 'pin without node', pin: true },
      ]) {
        const bad = await executeModelToolFixture(ctx, {
          callId: cid('n-bad'),
          name: 'canvas_note',
          arguments: badNote,
          signal: new AbortController().signal,
          agent: fakeAgent,
        })
        expect(bad.isError).toBe(true)
        expect(bad.error?.info).toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('presents pure Host UI cards and metadata for canvas_focus and canvas_note', () => {
    expect(locationsFromNodeId('blk:payments')).toBeUndefined()
    expect(locationsFromNodeId('multiply logic')).toBeUndefined()
    expect(locationsFromNodeId('mod:src/a.ts')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('sym:src/a.ts')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('sym:src/a.ts#fn', [12, 20])).toEqual([{ path: 'src/a.ts', line: 12 }])
    expect(locationsFromNodeId('seg:src/a.ts#fn@2')).toEqual([{ path: 'src/a.ts' }])
    expect(locationsFromNodeId('src/math.ts', [4, 10])).toEqual([{ path: 'src/math.ts', line: 4 }])

    expect(projectFocusMeta({
      indexVersion: 1,
      query: 'multiply',
      usedTokens: 420,
      budgetTokens: 3200,
      truncated: false,
      items: [
        {
          node: 'sym:src/math.ts#multiply',
          kind: 'function',
          resolvedLevel: 'source',
          attention: 1,
          estimatedTokens: 200,
          path: 'src/math.ts',
          startLine: 3,
        },
        {
          node: 'blk:src',
          kind: 'block',
          resolvedLevel: 'block',
          attention: 0.4,
          estimatedTokens: 80,
        },
      ],
    })).toEqual({
      itemCount: 2,
      sourceCount: 1,
      usedTokens: 420,
      budgetTokens: 3200,
      truncated: false,
      topPath: 'src/math.ts',
    })

    expect(projectFocusMeta({
      indexVersion: 1,
      query: 'blk:src',
      usedTokens: 80,
      budgetTokens: 3200,
      truncated: true,
      items: [
        {
          node: 'blk:src',
          kind: 'block',
          resolvedLevel: 'block',
          attention: 1,
          estimatedTokens: 80,
        },
      ],
    })).toEqual({
      itemCount: 1,
      sourceCount: 0,
      usedTokens: 80,
      budgetTokens: 3200,
      truncated: true,
    })

    expect(presentFocusCall(null)).toBeUndefined()
    expect(presentFocusCall({ query: '   ' })).toBeUndefined()
    expect(presentFocusCall({ query: 'multiply helper' })).toEqual({
      card: 'generic',
      title: 'Focus code canvas: multiply helper',
      kind: 'read',
    })
    expect(presentFocusCall({ query: 'src/math.ts', lines: [2, 8] })).toEqual({
      card: 'generic',
      title: 'Focus code canvas: src/math.ts',
      kind: 'read',
      locations: [{ path: 'src/math.ts', line: 2 }],
    })

    expect(presentFocusResult({ query: 'multiply' }, { content: [], isError: true })).toBeUndefined()
    expect(presentFocusResult({ query: 'multiply' }, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentFocusResult({ query: 'multiply' }, {
      content: [],
      isError: false,
      meta: { itemCount: 1, usedTokens: 180, budgetTokens: 3200, truncated: false },
    })).toEqual({
      card: 'generic',
      title: 'Canvas focus: 1 node (180/3200 tok) for "multiply"',
    })
    expect(presentFocusResult({ query: 'multiply' }, {
      content: [],
      isError: false,
      meta: { itemCount: 4, usedTokens: 3100, budgetTokens: 3200, truncated: true },
    })).toEqual({
      card: 'generic',
      title: 'Canvas focus: 4 nodes (3100/3200 tok) [capped] for "multiply"',
    })

    expect(projectNoteMeta({
      noteId: 'note:1',
      usedTokens: 100,
      budgetTokens: 8000,
    })).toEqual({
      noteId: 'note:1',
      usedTokens: 100,
      budgetTokens: 8000,
    })
    expect(projectNoteMeta({
      noteId: 'note:2',
      node: 'mod:src/a.ts',
      contentHash: 'deadbeef1234',
      pinned: true,
      usedTokens: 250,
      budgetTokens: 8000,
    })).toEqual({
      noteId: 'note:2',
      node: 'mod:src/a.ts',
      contentHash: 'deadbeef1234',
      pinned: true,
      usedTokens: 250,
      budgetTokens: 8000,
    })

    expect(presentNoteCall({})).toBeUndefined()
    expect(presentNoteCall({ text: '  ' })).toBeUndefined()
    expect(presentNoteCall({ text: 'global contract' })).toEqual({
      card: 'generic',
      title: 'Canvas note (session)',
      kind: 'other',
    })
    expect(presentNoteCall({ text: 'module contract', node: 'mod:src/a.ts' })).toEqual({
      card: 'generic',
      title: 'Canvas note (mod:src/a.ts)',
      kind: 'other',
      locations: [{ path: 'src/a.ts' }],
    })
    expect(presentNoteCall({ text: 'block contract', node: 'blk:src' })).toEqual({
      card: 'generic',
      title: 'Canvas note (blk:src)',
      kind: 'other',
    })

    expect(presentNoteResult({}, { content: [], isError: true })).toBeUndefined()
    expect(presentNoteResult({}, { content: [], isError: false, meta: {} })).toBeUndefined()
    expect(presentNoteResult({}, {
      content: [],
      isError: false,
      meta: { noteId: 'note:1' },
    })).toEqual({
      card: 'generic',
      title: 'Saved canvas note note:1 on session',
    })
    expect(presentNoteResult({}, {
      content: [],
      isError: false,
      meta: { noteId: 'note:2', node: 'mod:src/a.ts', pinned: true },
    })).toEqual({
      card: 'generic',
      title: 'Saved canvas note note:2 on mod:src/a.ts [pinned]',
    })
    expect(presentNoteResult({}, {
      content: [],
      isError: false,
      meta: { noteId: 'note:3', node: 'mod:src/a.ts', pinned: false },
    })).toEqual({
      card: 'generic',
      title: 'Saved canvas note note:3 on mod:src/a.ts [unpinned]',
    })
  })

  it('registers the bundled canvas-navigation skill when ctx.skills is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    registerCanvasNavigationSkill(ctx)
    await new Promise(resolve => setTimeout(resolve, 0))
    try {
      const listed = await ctx.skills.list()
      expect(listed).toHaveLength(1)
      expect(listed[0]?.name).toBe('canvas-navigation')
      const loaded = await ctx.skills.get('canvas-navigation')
      expect(loaded?.content).toContain('canvas_focus')
      expect(loaded?.content).toContain('canvas_note')
      expect(loaded?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('supports <70B small-model profile schema compaction and tightened focus budgets', async () => {
    const workspace = await createFixtureWorkspace()
    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: workspace })
    await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 1 })

    expect(() => {
      ToolCanvas.apply(ctx, { smallBudgetTokens: 50 })
    }).toThrow(RangeError)
    expect(() => {
      ToolCanvas.apply(ctx, { modelProfile: 'invalid' as 'auto' })
    }).toThrow(RangeError)
    expect(() => {
      ToolCanvas.apply(ctx, { modelParameterCountB: 0 })
    }).toThrow(RangeError)

    const fiberSmall = await ctx.plugin(ToolCanvas, {
      defaultWorkspaceRoot: workspace,
      modelProfile: 'small',
      defaultBudgetTokens: 3_200,
      smallBudgetTokens: 1_200,
    })
    try {
      const focusTool = ctx.tools.get('canvas_focus')
      const noteTool = ctx.tools.get('canvas_note')
      expect(focusTool?.description.length).toBeLessThan(120)
      expect(noteTool?.description.length).toBeLessThan(120)

      const session = ctx.sessions.create(brandString<SessionId>('small-model-sess'))
      const res = await executeModelToolFixture(ctx, {
        callId: cid('sm-1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        agent: { session, model: { current: () => ({ provider: 'local', model: 'qwen-32b' }) } } as Agent,
        signal: new AbortController().signal,
      })
      expect(res.isError).toBe(false)
      expect((res.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_200)
    } finally {
      await fiberSmall.dispose()
    }

    // Auto mode detects <70B, MoE 8x7b, mini hint, and keeps 70B/standard at defaultBudgetTokens
    const fiberAuto = await ctx.plugin(ToolCanvas, {
      defaultWorkspaceRoot: workspace,
      modelProfile: 'auto',
      defaultBudgetTokens: 3_200,
      smallBudgetTokens: 1_400,
    })
    try {
      const session = ctx.sessions.create(brandString<SessionId>('auto-model-sess'))
      const runWithModel = async (model: string, id: string) => executeModelToolFixture(ctx, {
        callId: cid(id),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        agent: { session, model: { current: () => ({ provider: 'p', model }) } } as Agent,
        signal: new AbortController().signal,
      })

      const r32 = await runWithModel('qwen2.5-32b-instruct', 'auto-1')
      expect((r32.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_400)

      const rMoe = await runWithModel('mixtral-8x7b', 'auto-2')
      expect((rMoe.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_400)

      const rMini = await runWithModel('gpt-4o-mini', 'auto-3')
      expect((rMini.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_400)

      const r70 = await runWithModel('llama-70b', 'auto-4')
      expect((r70.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(3_200)

      const rZeroAndMulti = await runWithModel('model-0b-32b-7b', 'auto-5')
      expect((rZeroAndMulti.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_400)
    } finally {
      await fiberAuto.dispose()
    }

    // Explicit standard mode and explicit modelParameterCountB override
    const fiberStd = await ctx.plugin(ToolCanvas, {
      defaultWorkspaceRoot: workspace,
      modelProfile: 'standard',
      defaultBudgetTokens: 3_200,
    })
    try {
      const session = ctx.sessions.create(brandString<SessionId>('std-model-sess'))
      const rStd = await executeModelToolFixture(ctx, {
        callId: cid('std-1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        agent: { session, model: { current: () => ({ provider: 'p', model: 'qwen-7b' }) } } as Agent,
        signal: new AbortController().signal,
      })
      expect((rStd.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(3_200)
    } finally {
      await fiberStd.dispose()
    }

    const fiberParam = await ctx.plugin(ToolCanvas, {
      defaultWorkspaceRoot: workspace,
      modelProfile: 'auto',
      modelParameterCountB: 14,
      defaultBudgetTokens: 3_200,
    })
    try {
      const session = ctx.sessions.create(brandString<SessionId>('param-model-sess'))
      const rParam = await executeModelToolFixture(ctx, {
        callId: cid('param-1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        agent: { session, model: { current: () => ({ provider: 'p', model: 'custom-alias' }) } } as Agent,
        signal: new AbortController().signal,
      })
      expect((rParam.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_600)
    } finally {
      await fiberParam.dispose()
    }

    // Direct createCanvasFocusTool without explicit modelProfile or smallBudgetTokens uses defaults
    const { createCanvasFocusTool } = await import('../src/tools.ts')
    const disposeDirect = ctx.tools.register(createCanvasFocusTool(ctx, {
      timeoutMs: 5_000,
      defaultBudgetTokens: 3_200,
      maxFocusLevel: 'source',
      defaultWorkspaceRoot: workspace,
    }))
    try {
      const directSession = ctx.sessions.create(brandString<SessionId>('direct-tool-sess'))
      const directRes = await executeModelToolFixture(ctx, {
        callId: cid('dir-1'),
        name: 'canvas_focus',
        arguments: { query: 'multiply' },
        agent: { session: directSession, model: { current: () => ({ provider: 'p', model: 'qwen-7b' }) } } as Agent,
        signal: new AbortController().signal,
      })
      expect((directRes.meta as { readonly budgetTokens?: number }).budgetTokens).toBe(1_600)
    } finally {
      disposeDirect()
      await ctx.fiber.dispose()
    }
  })
})
