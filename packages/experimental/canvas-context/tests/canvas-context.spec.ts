import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CanvasError, type CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createToolResultMessage, createUserMessage, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type {} from '@deepseek-ai/dsh-tool-executor-ptc'
import { defineTool, ToolsService, type ToolExecution } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CanvasContextServiceImpl, { type Config } from '../src/index.ts'
import {
  extractReadLineSpan,
  extractToolTargetPaths,
  hasSourceCoverage,
  hasSourceUnfoldForPath,
  lineRangeOfLiteral,
  locateEditLines,
  maybeRewriteOversizedReadOutput,
  normalizeWorkspaceRelPath,
} from '../src/guards.ts'
import { canvasViewStateSchema, createCanvasViewProjectionDefinition } from '../src/projection.ts'
import { formatCanvasView, formatEvictionNotice, planBudgetEvictions, stableMapText } from '../src/scheduler.ts'

async function createSampleWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-canvas-context-'))
  await mkdir(join(dir, 'src', 'auth'), { recursive: true })
  await mkdir(join(dir, 'src', 'billing'), { recursive: true })
  await writeFile(
    join(dir, 'src', 'auth', 'session.ts'),
    [
      '/** Authentication session verification helpers. */',
      'export interface AuthSession { id: string; userId: string }',
      'export function verifyToken(token: string): AuthSession {',
      '  if (!token.startsWith("tok_")) {',
      '    throw new Error("invalid token")',
      '  }',
      '  return { id: token, userId: "u1" }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await writeFile(
    join(dir, 'src', 'billing', 'invoice.ts'),
    [
      '/** Billing invoice calculations. */',
      'import { verifyToken } from "../auth/session.ts"',
      'export function createInvoice(token: string, amount: number): string {',
      '  const session = verifyToken(token)',
      '  return `${session.userId}:${String(amount)}`',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await writeFile(
    join(dir, 'src', 'billing', 'ledger.ts'),
    [
      '/** Detached billing ledger helper. */',
      ...Array.from({ length: 60 }, (_, idx) => `export const LEDGER_LINE_${String(idx)} = "${'x'.repeat(80)}"`),
      '',
    ].join('\n'),
    'utf8',
  )
  return dir
}

async function createTestHarness(
  config: Config = {},
  defaultDirectory?: string,
  indexerConfig: { readonly maxSourceTokens?: number } = {},
) {
  const ctx = new Context()
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(WorkingDirectoryService, defaultDirectory === undefined ? {} : { defaultDirectory })
  await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', ...indexerConfig })
  await ctx.plugin(CanvasContextServiceImpl, config)
  return {
    ctx,
    cleanup: async () => {
      await ctx.fiber.dispose()
    },
  }
}

describe('@deepseek-ai/dsh-canvas-context', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates configuration strictly at load time', () => {
    expect(() => new CanvasContextServiceImpl(new Context(), { budgetTokens: 0 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { rewriteThresholdTokens: -1 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { maxFocusHistory: 0 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { editGuardMode: 'invalid' as 'off' })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { evictHighWatermark: 0.5, evictLowWatermark: 0.8 })).toThrow(CanvasError)
    expect(() => new CanvasContextServiceImpl(new Context(), { evictCooldownSteps: -1 })).toThrow(CanvasError)
  })

  it('extracts target paths and checks source unfolds cleanly', () => {
    const root = join(tmpdir(), 'ws-sample')
    expect(normalizeWorkspaceRelPath(root, '   ')).toBeUndefined()
    expect(normalizeWorkspaceRelPath(root, '../outside.ts')).toBeUndefined()
    expect(normalizeWorkspaceRelPath(root, 'src/a.ts')).toBe('src/a.ts')

    expect(extractToolTargetPaths('edit', null, root)).toEqual([])
    expect(extractToolTargetPaths('edit', { file_path: 'src/a.ts' }, root)).toEqual(['src/a.ts'])
    expect(extractToolTargetPaths('write', { path: 'src/b.ts', filePath: '../bad.ts' }, root)).toEqual(['src/b.ts'])
    expect(
      extractToolTargetPaths(
        'apply_patch',
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: src/a.ts',
            '+++ b/src/c.ts',
            '*** Update File: ../escape.ts',
            '+++ b/../escape2.ts',
          ].join('\n'),
        },
        root,
      ),
    ).toEqual(['src/a.ts', 'src/c.ts'])
    expect(
      extractToolTargetPaths('apply_patch', { input: '*** Add File: src/new.ts\n' }, root),
    ).toEqual(['src/new.ts'])
    expect(extractToolTargetPaths('apply_patch', {}, root)).toEqual([])

    const view = {
      indexVersion: 1,
      budgetTokens: 5000,
      usedTokens: 100,
      entries: {
        'mod:src/a.ts': {
          node: brandString<CanvasNodeId>('mod:src/a.ts'),
          level: 'module' as const,
          tokens: 50,
          pinned: false,
          lastAccessStep: 1,
          reason: 'r',
        },
        'sym:src/b.ts#fn': {
          node: brandString<CanvasNodeId>('sym:src/b.ts#fn'),
          level: 'source' as const,
          tokens: 50,
          pinned: false,
          lastAccessStep: 2,
          reason: 'r',
        },
      },
      focus: [],
      notes: [],
    }
    expect(hasSourceUnfoldForPath(view, 'src/a.ts')).toBe(false)
    expect(hasSourceUnfoldForPath(view, 'src/b.ts')).toBe(true)
    expect(hasSourceUnfoldForPath(view, 'src/c.ts')).toBe(false)
    expect(formatEvictionNotice([])).toBeUndefined()
  })

  it('registers canvasView projection, injects prefix-stable canvas:map, and replays identically from disk', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ budgetTokens: 6000, compactSupersededOnUnfold: true }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-s1'))

      // Before indexing, system prompt section contributes empty text.
      const beforeAssembly = await ctx.systemPrompt.assemble({ session })
      expect(beforeAssembly.sections.some(s => s.name === 'canvas:map' && s.text.includes('<canvas-map'))).toBe(false)
      const noSessionAssembly = await ctx.systemPrompt.assemble({})
      expect(noSessionAssembly.sections.some(s => s.name === 'canvas:map' && s.text.includes('<canvas-map'))).toBe(false)
      const otherSession = ctx.sessions.create(brandString<SessionId>('ctx-s2'))
      const noWdAssembly = await ctx.systemPrompt.assemble({ session: otherSession })
      expect(noWdAssembly.sections.some(s => s.name === 'canvas:map' && s.text.includes('<canvas-map'))).toBe(false)

      // Simulate agent/pre-step to populate snapshot cache.
      const fakeAgent = { id: session.id, session } as Agent
      const selection: ModelSelection = { provider: 'mock', model: 'mock-1' }
      const preStepDecision = await ctx.waterfall(
        scopeTarget(fakeAgent, fakeAgent),
        'agent/pre-step',
        { agent: fakeAgent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection },
        () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
      )
      expect(preStepDecision.kind).toBe('enter')

      // System prompt now includes deterministic canvas:map.
      const firstAssembly = await ctx.systemPrompt.assemble({ session })
      const secondAssembly = await ctx.systemPrompt.assemble({ session })
      const firstMap = firstAssembly.sections.find(s => s.name === 'canvas:map')
      const secondMap = secondAssembly.sections.find(s => s.name === 'canvas:map')
      expect(firstMap?.text).toContain('<canvas-map')
      expect(firstMap?.text).toBe(secondMap?.text)

      // Unfold, pin, note, and inspect via ctx.canvasContext.
      const modAuth = brandString<CanvasNodeId>('mod:src/auth/session.ts')
      const unfoldSpec = ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'source', reason: 'inspect auth' })
      const unfoldRes = await ctx.canvas.unfold(unfoldSpec)
      const toolResultEvent = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('call-1'),
          content: [{ type: 'text', text: unfoldRes.text }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: unfoldRes,
        reason: 'inspect auth',
        surfaceSeq: toolResultEvent.seq,
      })

      ctx.canvasContext.setPinned(session, modAuth, true)
      ctx.canvasContext.addNote(session, { node: modAuth, text: 'verifyToken checks tok_ prefix', author: 'agent' })
      ctx.canvasContext.addNote(session, { text: 'global note', author: 'user' })

      const liveView = ctx.canvasContext.getView(session)
      expect(liveView.entries[modAuth]?.pinned).toBe(true)
      expect(liveView.notes).toHaveLength(2)
      expect(ctx.canvasContext.formatView(session)).toContain('[pinned]')
      expect(ctx.canvasContext.formatView(session)).toContain('verifyToken checks tok_ prefix')

      // Superseded unfold compacts the previous surfaceSeq via compaction/prune + SurfaceOp.replace.
      const modAuthOutline = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'module', reason: 'refresh outline' }),
      )
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: modAuthOutline,
        reason: 'refresh outline',
      })
      expect(session.surface.nodes).not.toContain(toolResultEvent.seq)

      // Error cases on setPinned & addNote.
      expect(() => ctx.canvasContext.setPinned(session, brandString<CanvasNodeId>('mod:missing.ts'), true)).toThrow(CanvasError)
      expect(() => ctx.canvasContext.addNote(session, { text: '   ', author: 'agent' })).toThrow(CanvasError)

      // Replay the exact committed Session log into a fresh Session and verify projection equivalence.
      const expectedView = ctx.canvasContext.getView(session)
      const seed = Array.from({ length: session.seq }, (_, idx) => {
        return session.eventAt(idx as Parameters<typeof session.eventAt>[0])!
      })
      const replayed = ctx.sessions.create(brandString<SessionId>('ctx-s1-replay'), { seed })
      expect(ctx.canvasContext.getView(replayed)).toEqual(expectedView)
    } finally {
      await harness.cleanup()
    }
  })

  it('folds nodes with shadow-price surface compaction and runs soft budget eviction', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ budgetTokens: 250, enableSystemMap: false }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-fold'))

      const modAuth = brandString<CanvasNodeId>('mod:src/auth/session.ts')
      const modBilling = brandString<CanvasNodeId>('mod:src/billing/invoice.ts')
      const modLedger = brandString<CanvasNodeId>('mod:src/billing/ledger.ts')

      const authSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'source', reason: 'auth' }),
      )
      const billingSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modBilling, to: 'source', reason: 'billing' }),
      )
      const ledgerSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modLedger, to: 'source', lines: [1, 25], reason: 'ledger' }),
      )

      const evLedger = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('call-ledger'),
          content: [{ type: 'text', text: ledgerSrc.text }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      const evBilling = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('call-billing'),
          content: [{ type: 'text', text: billingSrc.text }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })

      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: ledgerSrc, reason: 'ledger', surfaceSeq: evLedger.seq })
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: billingSrc, reason: 'billing', surfaceSeq: evBilling.seq })
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: authSrc, reason: 'auth' })
      ctx.canvasContext.setPinned(session, modAuth, true)
      ctx.canvasContext.addNote(session, { text: 'keep invoice flow warm', author: 'agent' })

      // Enforce soft budget: ledger is unpinned & farthest/oldest -> demoted first; pinned modAuth untouched.
      const eviction = await ctx.canvasContext.enforceBudget(session, ws)
      expect(eviction.evicted.length).toBeGreaterThan(0)
      expect(eviction.notice).toContain('<canvas-eviction')
      expect(eviction.state.entries[modAuth]?.pinned).toBe(true)
      expect(eviction.state.entries[modAuth]?.level).toBe('source')

      // The eviction may have folded billing back to the map; re-open it at source before folding coarser.
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: billingSrc, reason: 'billing again' })

      // Fold billing to module, then fold auth back to map with a note.
      const foldCoarser = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: modBilling,
        to: 'module',
        note: 'billing calls verifyToken',
      })
      expect(foldCoarser.state.entries[modBilling]?.level).toBe('module')
      expect(foldCoarser.reclaimedTokens).toBeGreaterThanOrEqual(0)

      const foldMap = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: modAuth,
      })
      expect(foldMap.state.entries[modAuth]).toBeUndefined()

      // Folding an already-closed node is a safe no-op.
      const foldMissing = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: modAuth,
      })
      expect(foldMissing.reclaimedTokens).toBe(0)

      // Pure planner edge case: all entries pinned -> empty plan.
      const pinnedView = {
        indexVersion: 1,
        budgetTokens: 10,
        usedTokens: 500,
        entries: {
          [modAuth]: {
            node: modAuth,
            level: 'module' as const,
            tokens: 500,
            pinned: true,
            lastAccessStep: 1,
            reason: 'pinned',
          },
        },
        focus: [],
        notes: [],
      }
      expect(planBudgetEvictions(pinnedView, new Map(), [])).toEqual([])
      expect(formatCanvasView({ indexVersion: 1, budgetTokens: 100, usedTokens: 0, entries: {}, focus: [], notes: [] })).toContain('opened: (none)')
    } finally {
      await harness.cleanup()
    }
  })

  it('enforces L4 edit guard (auto-unfold, reject, off), rewrites oversized read/grep, and invalidates after edits', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)

    // 1) auto-unfold mode + oversized read rewrite + post-edit invalidation.
    const harness = await createTestHarness({ editGuardMode: 'auto-unfold', rewriteThresholdTokens: 200 }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-guard-1'))
      await ctx.canvas.ensureIndexed(ws)

      let editExecutions = 0
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock edit tool',
        parameters: {
          file_path: { type: 'string', required: true },
          content: { type: 'string', required: true },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
          render: () => [{ type: 'text', text: 'edited' }],
        },
        async execute(args) {
          editExecutions += 1
          await writeFile(join(ws, args.file_path), args.content, 'utf8')
          return { ok: true }
        },
      }))

      ctx.tools.register(defineTool({
        name: 'read',
        description: 'mock read tool',
        parameters: { path: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_a, v) => [{ type: 'text', text: v.text }],
        },
        execute(args) {
          const big = Array.from({ length: 80 }, (_, i) => `line ${String(i)} ${'a'.repeat(30)}`).join('\n')
          return Promise.resolve({ text: args.path === 'src/billing/ledger.ts' ? big : 'small' })
        },
      }))

      const fakeAgent = { id: session.id, session } as Agent
      const callTool = async (name: string, args: Record<string, unknown>, id: string) => {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(id), name, arguments: JSON.stringify(args) }],
          agent: fakeAgent,
          signal: new AbortController().signal,
        })
        return batch.results[0]!.result
      }

      // Oversized read on indexed file rewrites to L2 skeleton.
      const bigRead = await callTool('read', { path: 'src/billing/ledger.ts' }, 'read-big')
      expect(bigRead.isError).toBe(false)
      expect((bigRead.content[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('Rewrote oversized read output')
      expect((bigRead.content[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('Detached billing ledger helper')

      // Small read passes untouched.
      const smallRead = await callTool('read', { path: 'src/auth/session.ts' }, 'read-small')
      expect((smallRead.content[0] as Extract<ContentBlock, { type: 'text' }>).text).toBe('small')

      // Blind edit on indexed file is intercepted in auto-unfold mode, populating source unfold.
      const firstEdit = await callTool(
        'edit',
        { file_path: 'src/auth/session.ts', content: 'export function verifyToken(t: string) { return t }\n' },
        'edit-1',
      )
      expect(firstEdit.isError).toBe(true)
      expect(editExecutions).toBe(0)
      expect(hasSourceUnfoldForPath(ctx.canvasContext.getView(session), 'src/auth/session.ts')).toBe(true)

      // Retry edit now passes and triggers post-edit incremental index invalidation.
      const versionBefore = (await ctx.canvas.getSnapshot(ws)).version
      const retryEdit = await callTool(
        'edit',
        { file_path: 'src/auth/session.ts', content: 'export function verifyToken(t: string): string { return t.trim() }\n' },
        'edit-2',
      )
      expect(retryEdit.isError).toBe(false)
      expect(editExecutions).toBe(1)
      // Re-indexing is deferred to the next index read; a read on the workspace flushes it.
      expect((await ctx.canvas.getSnapshot(ws)).version).toBe(versionBefore)
      await callTool('read', { path: 'src/auth/session.ts' }, 'read-after-edit')
      const versionAfter = (await ctx.canvas.getSnapshot(ws)).version
      expect(versionAfter).toBeGreaterThan(versionBefore)

      // Editing a brand-new unindexed file bypasses the guard cleanly.
      const newFileEdit = await callTool(
        'edit',
        { file_path: 'src/auth/fresh.ts', content: 'export const FRESH = 1\n' },
        'edit-new',
      )
      expect(newFileEdit.isError).toBe(false)
    } finally {
      await harness.cleanup()
    }

    // 2) reject mode blocks without unfolding.
    const rejectHarness = await createTestHarness({ editGuardMode: 'reject' }, ws)
    try {
      const { ctx } = rejectHarness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-guard-2'))
      await ctx.canvas.ensureIndexed(ws)
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock edit',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => Promise.resolve({}),
      }))
      const fakeAgent = { id: session.id, session } as Agent
      const deniedBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('edit-deny'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/billing/invoice.ts' }) }],
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      const denied = deniedBatch.results[0]!.result
      expect(denied.isError).toBe(true)
      expect((denied.content[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('Call canvas_unfold')
      expect(hasSourceUnfoldForPath(ctx.canvasContext.getView(session), 'src/billing/invoice.ts')).toBe(false)
    } finally {
      await rejectHarness.cleanup()
    }

    // 3) off mode allows direct edits.
    const offHarness = await createTestHarness({ editGuardMode: 'off' }, ws)
    try {
      const { ctx } = offHarness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-guard-3'))
      await ctx.canvas.ensureIndexed(ws)
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock edit',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => Promise.resolve({}),
      }))
      const fakeAgent = { id: session.id, session } as Agent
      const allowedBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('edit-off'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/billing/invoice.ts' }) }],
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(allowedBatch.results[0]?.result.isError).toBe(false)
    } finally {
      await offHarness.cleanup()
    }
  })

  it('simulates multi-turn M2 workflow with budget eviction and Session replay equivalence', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ budgetTokens: 8000 }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-sim'))
      await ctx.canvas.ensureIndexed(ws)

      const modAuth = brandString<CanvasNodeId>('mod:src/auth/session.ts')
      const authSrc = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'source', reason: 'inspect auth' }),
      )
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: authSrc, reason: 'inspect auth' })
      ctx.canvasContext.setPinned(session, modAuth, true)
      ctx.canvasContext.addNote(session, { node: modAuth, text: 'tok_ prefix invariant', author: 'agent' })

      const fold = await ctx.canvasContext.fold(session, {
        workspaceRoot: ws,
        node: modAuth,
        note: 'done checking auth',
      })
      expect(fold.state.entries[modAuth]).toBeUndefined()
      expect(fold.state.notes).toHaveLength(2)

      // Unpinned no-op eviction when under budget.
      const underBudget = await ctx.canvasContext.enforceBudget(session, ws)
      expect(underBudget.evicted).toEqual([])

      // Lossless CanvasTrajectory extraction and edited-file context hit rate.
      const traj = ctx.canvasContext.exportTrajectory(session, ['src/auth/session.ts', 'src/unopened.ts', '  '])
      expect(traj.sessionId).toBe(session.id)
      expect(traj.unfoldCount).toBe(1)
      expect(traj.foldCount).toBe(1)
      expect(traj.pinCount).toBe(1)
      expect(traj.noteCount).toBe(2)
      expect(traj.editedFiles).toEqual(['src/auth/session.ts', 'src/unopened.ts'])
      expect(traj.editedFilesHitInView).toEqual(['src/auth/session.ts'])
      expect(traj.contextHitRate).toBe(0.5)
      expect(traj.steps.length).toBeGreaterThanOrEqual(5)

      const defaultHitRate = ctx.canvasContext.exportTrajectory(session)
      expect(defaultHitRate.contextHitRate).toBe(1)

      // Also cover symbol/segment nodeId path extraction and eviction counting in trajectory.
      const symVerify = brandString<CanvasNodeId>('sym:src/auth/session.ts#verifyToken')
      const symRes = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: symVerify, to: 'source', reason: 'sym source' }),
      )
      const { span: _removedSpan, ...symResNoSpan } = symRes
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: symResNoSpan,
        reason: 'sym source without span',
      })
      const blkRes = await ctx.canvas.unfold(
        ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: brandString<CanvasNodeId>('blk:root'), to: 'block', reason: 'blk' }),
      )
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: blkRes, reason: 'blk' })
      ctx.canvasContext.addNote(session, { text: 'global trajectory note', author: 'user' })
      const traj2 = ctx.canvasContext.exportTrajectory(session, ['src/auth/session.ts'])
      expect(traj2.contextHitRate).toBe(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('exercises projection schema/wire, scheduler ties/demotions, guard edge cases, and uninitialized fallback', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)

    // 1) Projection schema & wire.view coverage.
    const def = createCanvasViewProjectionDefinition(4000)
    const parsed = canvasViewStateSchema.parse({
      indexVersion: 2,
      budgetTokens: 4000,
      usedTokens: 100,
      entries: {
        'mod:src/a.ts': {
          node: 'mod:src/a.ts',
          level: 'module',
          tokens: 100,
          pinned: false,
          lastAccessStep: 1,
          reason: 'r',
          surfaceSeq: 3,
        },
      },
      focus: ['mod:src/a.ts'],
      notes: [{ seq: 2, node: 'mod:src/a.ts', text: 'note', author: 'agent' }],
    })
    expect(def.wire?.view(parsed)).toEqual(parsed)

    // 2) Pure scheduler edge cases (under budget, no protectedTerms, no span, tied scores, break, module->map, tiny source->map).
    const n1 = brandString<CanvasNodeId>('mod:a.ts')
    const n2 = brandString<CanvasNodeId>('mod:b.ts')
    const n3 = brandString<CanvasNodeId>('mod:c.ts')
    const n4 = brandString<CanvasNodeId>('mod:d.ts')
    expect(planBudgetEvictions(parsed, new Map(), [])).toEqual([])

    const overView = {
      indexVersion: 1,
      budgetTokens: 180,
      usedTokens: 320,
      entries: {
        [n1]: { node: n1, level: 'module' as const, tokens: 120, pinned: false, lastAccessStep: 1, reason: 'r1' },
        [n2]: { node: n2, level: 'source' as const, tokens: 30, pinned: false, lastAccessStep: 1, reason: 'r2' },
        [n3]: { node: n3, level: 'module' as const, tokens: 100, pinned: false, lastAccessStep: 2, reason: 'r3' },
        [n4]: { node: n4, level: 'source' as const, tokens: 70, pinned: false, lastAccessStep: 2, reason: 'r4', span: { path: 'd.ts', startLine: 1, endLine: 5 } },
      },
      focus: [n3, n4],
      notes: [],
    }
    const plan = planBudgetEvictions(overView, new Map([[n3, 0], [n4, 1]]), [])
    expect(plan.some(p => p.nextLevel === 'map')).toBe(true)
    const formattedMulti = formatCanvasView(overView)
    expect(formattedMulti).toContain('mod:a.ts [module]')
    expect(formattedMulti).toContain('(d.ts:1-5)')

    // 3) Uninitialized service getView fallback.
    const rawSvc = new CanvasContextServiceImpl(new Context(), { budgetTokens: 3000 })
    const dummyHarness = await createTestHarness({ budgetTokens: 200, rewriteThresholdTokens: 200 }, ws)
    try {
      const { ctx } = dummyHarness
      const session = ctx.sessions.create(brandString<SessionId>('edge-s1'))
      expect(rawSvc.getView(session).budgetTokens).toBe(3000)

      await ctx.canvas.ensureIndexed(ws)

      // Guard helper edge cases: non-text content, 0 paths, unindexed file, file with symbols.
      const nonTextContent: ContentBlock[] = [{ type: 'reasoning', text: 'internal reasoning' }]
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', { path: 'src/auth/session.ts' }, nonTextContent, 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', {}, [{ type: 'text', text: 'x'.repeat(2000) }], 10)).toBeUndefined()
      expect(await maybeRewriteOversizedReadOutput(ctx.canvas, ws, 'read', { path: 'src/unindexed.ts' }, [{ type: 'text', text: 'x'.repeat(2000) }], 10)).toBeUndefined()
      const withSymbols = await maybeRewriteOversizedReadOutput(
        ctx.canvas,
        ws,
        'read',
        { path: 'src/auth/session.ts' },
        [{ type: 'text', text: 'x'.repeat(2000) }],
        10,
      )
      expect((withSymbols?.[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('Symbols:')

      // tools/pre-execute & tools/post-execute & tools/ptc-dispatch-log without agent or with non-accept / empty paths.
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock edit',
        parameters: { file_path: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => Promise.resolve({}),
      }))
      const noAgentEdit = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('e-na'), name: 'edit', arguments: JSON.stringify({ file_path: 'src/auth/session.ts' }) }],
        signal: new AbortController().signal,
      })
      expect(noAgentEdit.results[0]?.result.isError).toBe(false)

      const fakeAgent = { id: session.id, session } as Agent
      const outsideEdit = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('e-out'), name: 'edit', arguments: JSON.stringify({ file_path: '../outside.ts' }) }],
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(outsideEdit.results[0]?.result.isError).toBe(false)

      // Post-execute block decision pass-through and additionalContexts preservation.
      ctx.tools.register(defineTool({
        name: 'read',
        description: 'mock read',
        parameters: { path: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: { t: { type: 'string', required: true } } }, render: (_a, v) => [{ type: 'text', text: v.t }] },
        execute: () => Promise.resolve({ t: 'y'.repeat(1200) }),
      }))
      const disposeExtra = ctx.on('tools/post-execute', async (exec, _res, next) => {
        if (exec.name === 'read' && (exec.arguments as { path?: string }).path === 'block-me') {
          return { kind: 'block', feedback: [{ type: 'text', text: 'blocked' }] }
        }
        const d = await next()
        if (d.kind === 'accept' && exec.name === 'read') {
          return { ...d, additionalContexts: [] }
        }
        return d
      })
      const blockedRead = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('r-blk'), name: 'read', arguments: JSON.stringify({ path: 'block-me' }) }],
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(blockedRead.results[0]?.result.isError).toBe(true)
      const ctxRead = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: brandString<ToolCallId>('r-ctx'), name: 'read', arguments: JSON.stringify({ path: 'src/auth/session.ts' }) }],
        agent: fakeAgent,
        signal: new AbortController().signal,
      })
      expect(ctxRead.results[0]?.result.isError).toBe(false)
      disposeExtra()

      // compactSurfaceSeq skip when seq is not on surface or not tool/result, plus fold with live surfaceSeq,
      // setPinned(false), enforceBudget when all pinned, and enforceBudget evicting module -> map.
      const modAuth = brandString<CanvasNodeId>('mod:src/auth/session.ts')
      const modBilling = brandString<CanvasNodeId>('mod:src/billing/invoice.ts')
      const blkRoot = brandString<CanvasNodeId>('blk:root')
      const authMod = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modAuth, to: 'module', reason: 'r' }))
      const billingMod = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modBilling, to: 'module', reason: 'r' }))
      const blkRes = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: blkRoot, to: 'block', reason: 'r' }))

      const evTool = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('c-fold-live'),
          content: [{ type: 'text', text: 'x'.repeat(2000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })

      // Record block (no span) + authMod (with live surfaceSeq), fold with surfaceSeq, unpin.
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: blkRes, reason: 'block view' })
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: authMod, reason: 'auth', surfaceSeq: evTool.seq })
      ctx.canvasContext.setPinned(session, modAuth, true)
      ctx.canvasContext.setPinned(session, modAuth, false)
      expect(() => ctx.canvasContext.setPinned(session, brandString<CanvasNodeId>('mod:nope.ts'), false)).toThrow(CanvasError)
      ctx.canvasContext.addNote(session, { node: modAuth, text: 'a b c auth', author: 'agent' })

      const foldedLive = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: modAuth, to: 'module' })
      expect(foldedLive.replacedSeqs).toEqual([evTool.seq])

      // Fold block (no span) to block, and fold a live surfaceSeq all the way to map.
      const foldedBlk = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: blkRoot, to: 'block' })
      expect(foldedBlk.state.entries[blkRoot]?.span).toBeUndefined()

      const evToolMap = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('c-fold-map'),
          content: [{ type: 'text', text: 'w'.repeat(2000) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: authMod, reason: 'auth2', surfaceSeq: evToolMap.seq })
      const foldedToMap = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: modAuth })
      expect(foldedToMap.replacedSeqs).toEqual([evToolMap.seq])

      // Non-tool/result surface event hits compactSurfaceSeq's type !== 'tool/result' guard.
      const userEv = session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: authMod, reason: 'auth3', surfaceSeq: userEv.seq })
      const foldedUser = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: modAuth })
      expect(foldedUser.replacedSeqs).toEqual([])

      // Record a non-existent surfaceSeq to hit compactSurfaceSeq early-return (!includes).
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: { ...billingMod, estimatedTokens: 400 },
        reason: 'billing',
        surfaceSeq: 9999 as Parameters<typeof session.eventAt>[0],
      })
      const evictToMap = await ctx.canvasContext.enforceBudget(session, ws)
      expect(evictToMap.evicted.some(e => e.toLevel === 'map')).toBe(true)

      // All entries pinned while over budget -> planned.length === 0 returns empty eviction.
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: { ...billingMod, estimatedTokens: 500 },
        reason: 'billing big',
      })
      ctx.canvasContext.setPinned(session, modBilling, true)
      for (const id of Object.keys(ctx.canvasContext.getView(session).entries)) {
        ctx.canvasContext.setPinned(session, brandString<CanvasNodeId>(id), true)
      }
      const pinnedNoop = await ctx.canvasContext.enforceBudget(session, ws)
      expect(pinnedNoop.evicted).toEqual([])
    } finally {
      await dummyHarness.cleanup()
    }
  })

  it('extracts trajectory branches for sparse events, sym/seg/blk source nodes, and evict/pin/init actions', async () => {
    const { extractCanvasTrajectory } = await import('../src/trajectory.ts')
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ budgetTokens: 1000, enableSystemMap: false }, ws)
    try {
      const session = harness.ctx.sessions.create(brandString<SessionId>('traj-branch-s1'))
      const symId = brandString<CanvasNodeId>('sym:src/a.ts#fn')
      const segId = brandString<CanvasNodeId>('seg:src/b.ts')
      const blkId = brandString<CanvasNodeId>('blk:pkg')
      const mkState = (
        entries: Record<string, {
          node: CanvasNodeId
          level: 'source' | 'block'
          tokens: number
          pinned: boolean
          lastAccessStep: number
          reason: string
        }>,
        usedTokens: number,
      ) => ({
        indexVersion: 2,
        budgetTokens: 1000,
        usedTokens,
        entries,
        focus: [],
        notes: [],
      })

      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'skip' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      session.append('canvas/snapshot', {
        action: 'evict',
        state: mkState({
          [symId]: { node: symId, level: 'source', tokens: 20, pinned: false, lastAccessStep: 1, reason: 'r1' },
          [segId]: { node: segId, level: 'source', tokens: 20, pinned: false, lastAccessStep: 1, reason: 'r2' },
          [blkId]: { node: blkId, level: 'source', tokens: 10, pinned: false, lastAccessStep: 1, reason: 'r3' },
        }, 50),
      })
      session.append('canvas/snapshot', {
        action: 'unpin',
        target: symId,
        state: mkState({}, 0),
      })
      session.append('canvas/snapshot', {
        action: 'init',
        state: mkState({}, 0),
      })
      // Append one extra user event so spying seq 0 -> undefined still leaves a real non-canvas event at seq 4.
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'tail' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )

      vi.spyOn(session, 'eventAt').mockReturnValueOnce(undefined)
      const traj = extractCanvasTrajectory(session, 500, ['src/a.ts', 'src/b.ts', 'src/miss.ts'])
      expect(traj.evictCount).toBe(1)
      expect(traj.pinCount).toBe(1)
      expect(traj.editedFilesHitInView).toEqual(['src/a.ts', 'src/b.ts'])
      expect(traj.contextHitRate).toBe(0.667)
    } finally {
      await harness.cleanup()
    }
  })

  it('plans demotions with 90/70 hysteresis and treats Infinity distances as unreachable', () => {
    const mk = (id: string, tokens: number, step: number) => ({
      node: brandString<CanvasNodeId>(id),
      level: 'module' as const,
      tokens,
      pinned: false,
      lastAccessStep: step,
      reason: 'r',
    })
    const entries = { 'mod:a.ts': mk('mod:a.ts', 30, 1), 'mod:b.ts': mk('mod:b.ts', 30, 2), 'mod:c.ts': mk('mod:c.ts', 25, 3) }
    const view = (usedTokens: number) => ({ indexVersion: 1, budgetTokens: 100, usedTokens, entries, focus: [], notes: [] })
    const limits = { triggerTokens: 90, targetTokens: 70 }
    // Between the watermarks nothing moves, even though usage exceeds the target.
    expect(planBudgetEvictions(view(85), new Map(), [], limits)).toEqual([])
    // Above the trigger, demotion continues until usage reaches the low watermark (two entries, not one).
    const plan = planBudgetEvictions(view(105), new Map([[brandString<CanvasNodeId>('mod:a.ts'), Number.POSITIVE_INFINITY]]), [], limits)
    expect(plan.map(p => p.entry.node)).toEqual(['mod:a.ts', 'mod:b.ts'])
    expect(plan[0]?.reason).toContain('unreachable from focus')
    // A target above the trigger is clamped to the trigger.
    expect(planBudgetEvictions(view(95), new Map(), [], { triggerTokens: 90, targetTokens: 99 })).toHaveLength(1)
  })

  it('locates edit line ranges and checks line-level source coverage', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    expect(lineRangeOfLiteral('a\nb\nc\n', '  ')).toBeUndefined()
    expect(lineRangeOfLiteral('a\nb\nc\n', 'zz')).toBeUndefined()
    expect(lineRangeOfLiteral('x\nx\n', 'x')).toBeUndefined()
    expect(lineRangeOfLiteral('a\r\nb\r\nc\r\n', 'b\nc\n')).toEqual([2, 3])
    expect(lineRangeOfLiteral('a\nb\nc', 'b\nc')).toEqual([2, 3])

    const rel = 'src/auth/session.ts'
    expect(await locateEditLines('edit', null, ws, rel)).toBeUndefined()
    expect(await locateEditLines('str_replace_editor', { command: 'insert', insert_line: 4 }, ws, rel)).toEqual([4, 4])
    expect(await locateEditLines('str_replace_editor', { command: 'insert', insert_line: 'x' }, ws, rel)).toBeUndefined()
    expect(await locateEditLines('str_replace_editor', { command: 'view' }, ws, rel)).toBeUndefined()
    expect(await locateEditLines('str_replace_editor', { command: 'str_replace', old_str: '    throw new Error("invalid token")' }, ws, rel)).toEqual([5, 5])
    expect(await locateEditLines('edit', { old_string: 'verifyToken', replace_all: true }, ws, rel)).toBeUndefined()
    expect(await locateEditLines('edit', { old_string: 'return { id: token, userId: "u1" }' }, ws, rel)).toEqual([7, 7])
    expect(await locateEditLines('edit', { old_string: 'anything' }, ws, 'src/missing.ts')).toBeUndefined()
    expect(await locateEditLines('write', { content: 'x' }, ws, rel)).toBeUndefined()

    const view = {
      indexVersion: 1,
      budgetTokens: 5000,
      usedTokens: 30,
      entries: {
        'sym:src/auth/session.ts#verifyToken': {
          node: brandString<CanvasNodeId>('sym:src/auth/session.ts#verifyToken'),
          level: 'source' as const,
          tokens: 10,
          pinned: false,
          lastAccessStep: 1,
          reason: 'r',
          span: { path: rel, startLine: 3, endLine: 8 },
        },
        'mod:src/auth/session.ts': {
          node: brandString<CanvasNodeId>('mod:src/auth/session.ts'),
          level: 'module' as const,
          tokens: 10,
          pinned: false,
          lastAccessStep: 2,
          reason: 'r',
          span: { path: rel, startLine: 1, endLine: 9 },
        },
        'sym:src/x.ts#f': {
          node: brandString<CanvasNodeId>('sym:src/x.ts#f'),
          level: 'source' as const,
          tokens: 10,
          pinned: false,
          lastAccessStep: 3,
          reason: 'r',
        },
      },
      focus: [],
      notes: [],
    }
    expect(hasSourceCoverage(view, rel, [4, 5])).toBe(true)
    expect(hasSourceCoverage(view, rel, [1, 2])).toBe(false)
    expect(hasSourceCoverage(view, 'src/x.ts', [1, 1])).toBe(false)
    expect(hasSourceCoverage(view, rel)).toBe(true)
  })

  it('lets a guarded edit on a file larger than the single-unfold cap succeed after one auto-unfold', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    // ledger.ts (~60 long lines) exceeds a 100-token cap: a whole-module source unfold would only
    // return guidance, which previously left the retry blocked forever.
    const harness = await createTestHarness({ editGuardMode: 'auto-unfold' }, ws, { maxSourceTokens: 100 })
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-guard-large'))
      await ctx.canvas.ensureIndexed(ws)
      let executions = 0
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock literal edit',
        parameters: {
          file_path: { type: 'string', required: true },
          old_string: { type: 'string', required: true },
          new_string: { type: 'string', required: true },
        },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => {
          executions += 1
          return Promise.resolve({})
        },
      }))
      const fakeAgent = { id: session.id, session } as Agent
      const call = async (id: string, args: Record<string, unknown>) => {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(id), name: 'edit', arguments: JSON.stringify(args) }],
          agent: fakeAgent,
          signal: new AbortController().signal,
        })
        return batch.results[0]!.result
      }

      const ledgerArgs = { file_path: 'src/billing/ledger.ts', old_string: 'export const LEDGER_LINE_30 = ', new_string: 'export const LEDGER_LINE_30X = ' }
      const first = await call('edit-large-1', ledgerArgs)
      expect(first.isError).toBe(true)
      expect((first.content[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('src/billing/ledger.ts:32-32')
      const ledgerEntry = Object.values(ctx.canvasContext.getView(session).entries)
        .find(entry => entry.span?.path === 'src/billing/ledger.ts')
      expect(ledgerEntry?.level).toBe('source')
      expect(ledgerEntry?.span?.startLine).toBeLessThanOrEqual(32)
      expect(ledgerEntry?.span?.endLine).toBeGreaterThanOrEqual(32)
      expect((ledgerEntry?.span?.endLine ?? 0) - (ledgerEntry?.span?.startLine ?? 0)).toBeLessThanOrEqual(6)
      expect(ledgerEntry?.callId).toBe('edit-large-1')

      const retry = await call('edit-large-2', ledgerArgs)
      expect(retry.isError).toBe(false)
      expect(executions).toBe(1)

      // A literal edit inside a symbol unfolds the innermost covering symbol only.
      const sessionArgs = { file_path: 'src/auth/session.ts', old_string: '    throw new Error("invalid token")', new_string: '    throw new Error("bad token")' }
      const symEdit = await call('edit-sym-1', sessionArgs)
      expect(symEdit.isError).toBe(true)
      const symEntry = ctx.canvasContext.getView(session).entries['sym:src/auth/session.ts#verifyToken']
      expect(symEntry?.level).toBe('source')
      expect(symEntry?.span?.startLine).toBe(3)

      // Editing the interface line skips the later function and is covered after one auto-unfold.
      const ifaceArgs = { file_path: 'src/auth/session.ts', old_string: 'export interface AuthSession', new_string: 'export interface AuthSessionX' }
      const ifaceEdit = await call('edit-iface-1', ifaceArgs)
      expect(ifaceEdit.isError).toBe(true)
      expect((await call('edit-iface-2', ifaceArgs)).isError).toBe(false)
    } finally {
      await harness.cleanup()
    }
  })

  it('compacts tool payloads tracked by callId on fold and demotes them to coarser renderings on eviction', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ budgetTokens: 200, enableSystemMap: false }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-callid'))
      await ctx.canvas.ensureIndexed(ws)
      const toolResult = (callId: string, text: string) => session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>(callId),
          content: [{ type: 'text', text }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      const padding = (marker: string) => `${marker} ${'payload '.repeat(300)}`
      // Model-visible surface content, read from the live surface nodes.
      const surfaceText = () => JSON.stringify(session.surface.nodes.map(seq => session.eventAt(seq)))

      // canvas_unfold records while executing, before its tool/result is committed.
      const modInvoice = brandString<CanvasNodeId>('mod:src/billing/invoice.ts')
      const invoiceSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modInvoice, to: 'source', reason: 'r' }))
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: invoiceSrc, reason: 'invoice', callId: 'call-invoice' })
      session.append(
        'user/message',
        createUserMessage({ content: [{ type: 'text', text: 'unrelated' }], source: { kind: 'user' } }),
        { surfaceOp: 'append' },
      )
      toolResult('call-other', 'other tool output')
      const evInvoice = toolResult('call-invoice', padding('PAYLOAD_INVOICE'))

      const folded = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: modInvoice })
      expect(folded.replacedSeqs).toEqual([evInvoice.seq])
      expect(session.surface.nodes).not.toContain(evInvoice.seq)
      const afterFold = surfaceText()
      expect(afterFold).not.toContain('PAYLOAD_INVOICE')
      expect(afterFold).toContain('folded back to the system map')

      // A placeholder that would not shrink the payload is skipped.
      const symInvoice = brandString<CanvasNodeId>('sym:src/billing/invoice.ts#createInvoice')
      const symInvoiceSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: symInvoice, to: 'source', reason: 'r' }))
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: symInvoiceSrc, reason: 'tiny', callId: 'call-tiny' })
      const evTiny = toolResult('call-tiny', 'x')
      const foldedTiny = await ctx.canvasContext.fold(session, { workspaceRoot: ws, node: symInvoice })
      expect(foldedTiny.replacedSeqs).toEqual([])
      expect(session.surface.nodes).toContain(evTiny.seq)

      // Over budget: a removed node and a non-shrinking demotion fall back to the map; a symbol
      // demotes to its outline in model context, keeping its callId for later compaction.
      const gone = brandString<CanvasNodeId>('sym:src/gone.ts#vanished')
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: { ...symInvoiceSrc, node: gone, estimatedTokens: 300 },
        reason: 'gone',
        callId: 'call-never-committed',
      })
      const modLedger = brandString<CanvasNodeId>('mod:src/billing/ledger.ts')
      const ledgerSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: modLedger, to: 'source', lines: [1, 3], reason: 'r' }))
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: { ...ledgerSrc, estimatedTokens: 45 }, reason: 'ledger', callId: 'call-ledger' })
      const evLedger = toolResult('call-ledger', padding('PAYLOAD_LEDGER'))
      const symVerify = brandString<CanvasNodeId>('sym:src/auth/session.ts#verifyToken')
      const verifySrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: symVerify, to: 'source', reason: 'r' }))
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: { ...verifySrc, estimatedTokens: 400 }, reason: 'verify', callId: 'call-verify' })
      const evVerify = toolResult('call-verify', padding('PAYLOAD_VERIFY'))

      // The ledger file has only `const` exports which the TypeScript backend does not track as
      // symbols, so its module skeleton is just the file header (~1 line, well under 45 tokens).
      // `renderCoarser` therefore finds a smaller representation and demotes to `'module'`
      // rather than evicting back to the map.
      const eviction = await ctx.canvasContext.enforceBudget(session, ws)
      expect(eviction.evicted.find(e => e.node === gone)?.toLevel).toBe('map')
      expect(eviction.evicted.find(e => e.node === modLedger)?.toLevel).toBe('module')
      expect(eviction.evicted.find(e => e.node === symVerify)?.toLevel).toBe('symbol')
      const verifyEntry = eviction.state.entries[symVerify]
      expect(verifyEntry?.callId).toBe('call-verify')
      expect(verifyEntry?.surfaceSeq).toBeDefined()
      expect(session.surface.nodes).not.toContain(evLedger.seq)
      expect(session.surface.nodes).not.toContain(evVerify.seq)
      const afterEvict = surfaceText()
      expect(afterEvict).not.toContain('PAYLOAD_VERIFY')
      expect(afterEvict).not.toContain('PAYLOAD_LEDGER')
      expect(afterEvict).toContain(`Soft-evicted ${symVerify}`)
      expect(eviction.state.usedTokens).toBeLessThanOrEqual(200)

      // Cover the `renderCoarser` path where the coarser rendering is NOT smaller:
      // Mock `unfold` to return a large result when demoting symVerify to 'symbol', so the
      // coarser rendering is NOT smaller than the 190-token source entry → returns undefined → 'map'.
      const harness2 = await createTestHarness({ budgetTokens: 200, enableSystemMap: false }, ws)
      try {
        const { ctx: ctx2 } = harness2
        await ctx2.canvas.ensureIndexed(ws)
        const session2 = ctx2.sessions.create(brandString<SessionId>('ctx-coarser-fallback'))
        const verifySrc2 = await ctx2.canvas.unfold(ctx2.canvas.resolveUnfold({ workspaceRoot: ws, node: symVerify, to: 'source', reason: 'r2' }))
        // 190 tokens → triggerTokens = floor(200*0.9) = 180 < 190 → triggers eviction.
        // Planner picks 'symbol': nextTokens = min(max(40, round(190*0.25=47.5)), 190) = 48, freedTokens = 142 > 0.
        ctx2.canvasContext.recordUnfold(session2, { workspaceRoot: ws, result: { ...verifySrc2, estimatedTokens: 190 }, reason: 'verify2', callId: 'call-verify2' })
        session2.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: brandString<ToolCallId>('call-verify2'), content: [{ type: 'text', text: 'x' }], isError: false }) }, { surfaceOp: 'append' })
        // Make renderCoarser return a large result (> 190 tok) so it falls back to 'map'.
        const unfoldSpy = vi.spyOn(ctx2.canvas, 'unfold').mockResolvedValueOnce({
          ...verifySrc2,
          resolvedLevel: 'symbol' as const,
          estimatedTokens: 220,
          text: 'x'.repeat(800),
        })
        const eviction2 = await ctx2.canvasContext.enforceBudget(session2, ws)
        // Because the coarser rendering (220 tok) is larger than the entry (190 tok),
        // renderCoarser returns undefined and the entry is evicted straight to the map.
        expect(eviction2.evicted.find(e => e.node === symVerify)?.toLevel).toBe('map')
        unfoldSpy.mockRestore()
      } finally {
        await harness2.cleanup()
      }
    } finally {
      await harness.cleanup()
    }
  })

  it('warms the prompt map at agent creation and keeps it byte-identical across body-only edits', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    expect(stableMapText('<canvas-map v=3 blocks=2 modules=4 symbols=9>\n[blk:a] x v=1')).toBe('<canvas-map blocks=2>\n[blk:a] x v=1')
    const harness = await createTestHarness({}, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-map-warm'))
      const agent = { id: session.id, session } as Agent
      await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
      const mapOf = async () => (await ctx.systemPrompt.assemble({ session })).sections.find(s => s.name === 'canvas:map')?.text
      const first = await mapOf()
      expect(first).toContain('<canvas-map blocks=')
      expect(first).not.toMatch(/ v=\d+/u)

      await writeFile(
        join(ws, 'src', 'auth', 'session.ts'),
        [
          '/** Authentication session verification helpers. */',
          'export interface AuthSession { id: string; userId: string }',
          'export function verifyToken(token: string): AuthSession {',
          '  if (!token.startsWith("tok_")) {',
          '    throw new Error("invalid token")',
          '  }',
          '  return { id: token, userId: "u2" }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      )
      await ctx.canvas.updatePaths(ws, ['src/auth/session.ts'])
      await ctx.waterfall(
        scopeTarget(agent, agent),
        'agent/pre-step',
        { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'mock', model: 'mock-1' } },
        () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
      )
      expect(await mapOf()).toBe(first)
    } finally {
      await harness.cleanup()
    }
  })

  it('batches the re-index of edits made in one step into a single updatePaths call', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ editGuardMode: 'off' }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-batch-edits'))
      await ctx.canvas.ensureIndexed(ws)
      ctx.tools.register(defineTool({
        name: 'write',
        description: 'mock write',
        parameters: { path: { type: 'string', required: true }, content: { type: 'string', required: true } },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        async execute(args) {
          await writeFile(join(ws, args.path), args.content, 'utf8')
          return {}
        },
      }))
      const agent = { id: session.id, session } as Agent
      const updateSpy = vi.spyOn(ctx.canvas, 'updatePaths')
      await ctx.tools.execute({
        calls: [
          { type: 'tool-call', id: brandString<ToolCallId>('w-1'), name: 'write', arguments: JSON.stringify({ path: 'src/auth/session.ts', content: 'export const A = 1\n' }) },
          { type: 'tool-call', id: brandString<ToolCallId>('w-2'), name: 'write', arguments: JSON.stringify({ path: 'src/billing/invoice.ts', content: 'export const B = 2\n' }) },
        ],
        agent,
        signal: new AbortController().signal,
      })
      expect(updateSpy).not.toHaveBeenCalled()

      const preStep = () => ctx.waterfall(
        scopeTarget(agent, agent),
        'agent/pre-step',
        { agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'mock', model: 'mock-1' } },
        () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
      )
      await preStep()
      expect(updateSpy).toHaveBeenCalledTimes(1)
      expect([...(updateSpy.mock.calls[0]?.[1] ?? [])].sort()).toEqual(['src/auth/session.ts', 'src/billing/invoice.ts'])
      expect(await ctx.canvas.getNode(ws, brandString<CanvasNodeId>('sym:src/auth/session.ts#verifyToken'))).toBeUndefined()

      // Nothing pending: the next step does not re-index again.
      await preStep()
      expect(updateSpy).toHaveBeenCalledTimes(1)
      updateSpy.mockRestore()
    } finally {
      await harness.cleanup()
    }
  })

  it('refreshes stale summaries in the background when the agent goes idle', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({}, ws)
    try {
      const { ctx } = harness
      const svc = ctx.canvasContext as unknown as CanvasContextServiceImpl
      const session = ctx.sessions.create(brandString<SessionId>('ctx-idle-summaries'))
      const agent = { id: session.id, session } as Agent
      await ctx.canvas.ensureIndexed(ws)
      const goIdle = () => {
        ctx.emit(scopeTarget(agent, agent), 'agent/status', { agent, status: 'running' })
        ctx.emit(scopeTarget(agent, agent), 'agent/status', { agent, status: 'idle' })
      }

      // A provider update refreshes the cached map so the next step carries the new summary.
      const refreshSpy = vi.spyOn(ctx.canvas, 'refreshSummaries').mockImplementation(async (root) => {
        await ctx.canvas.setSummary(root, brandString<CanvasNodeId>('sys:'), 'Auth and billing demo repository.')
        return { workspaceRoot: root, version: 1, updated: 1, skipped: 0, updatedNodes: [brandString<CanvasNodeId>('sys:')] }
      })
      goIdle()
      goIdle() // a second idle while the first refresh runs is coalesced
      await svc.whenSummariesSettled(ws)
      expect(refreshSpy).toHaveBeenCalledTimes(1)
      const map = (await ctx.systemPrompt.assemble({ session })).sections.find(s => s.name === 'canvas:map')?.text
      expect(map).toContain('Auth and billing demo repository.')

      // Nothing updated: the map cache is left alone. A failure is logged, not thrown.
      refreshSpy.mockResolvedValueOnce({ workspaceRoot: ws, version: 1, updated: 0, skipped: 2, updatedNodes: [] })
      goIdle()
      await svc.whenSummariesSettled(ws)
      refreshSpy.mockRejectedValueOnce(new Error('summary model down'))
      goIdle()
      await svc.whenSummariesSettled(ws)
      refreshSpy.mockRejectedValueOnce('plain failure')
      goIdle()
      await svc.whenSummariesSettled(ws)
      await svc.whenSummariesSettled('/not-running')

      // A refresh interrupted by disposal is silent.
      refreshSpy.mockImplementationOnce((_root, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) })
      }))
      goIdle()
      // The refresh task starts async (flushPendingPaths awaits first); yield one microtask tick
      // so the refreshSummaries call is recorded before we check the spy count.
      await Promise.resolve()
      expect(refreshSpy).toHaveBeenCalledTimes(5)
    } finally {
      await harness.cleanup()
    }
  })

  it('skips idle summary refresh when disabled', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ refreshSummariesWhenIdle: false }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-idle-off'))
      const agent = { id: session.id, session } as Agent
      const refreshSpy = vi.spyOn(ctx.canvas, 'refreshSummaries')
      ctx.emit(scopeTarget(agent, agent), 'agent/status', { agent, status: 'idle' })
      await (ctx.canvasContext as unknown as CanvasContextServiceImpl).whenSummariesSettled(ws)
      expect(refreshSpy).not.toHaveBeenCalled()
    } finally {
      await harness.cleanup()
    }
  })

  it('rewrites oversized PTC read dispatch logs into L2 module skeletons', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ rewriteThresholdTokens: 200 }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-ptc-log'))
      await ctx.canvas.ensureIndexed(ws)
      const agent = { id: session.id, session } as Agent
      const baseExec: ToolExecution = {
        callId: brandString<ToolCallId>('run-code-1'),
        name: 'run_code',
        arguments: {},
        agent,
        signal: new AbortController().signal,
      } as Partial<ToolExecution> as ToolExecution

      const bigRead = `<path>${join(ws, 'src/billing/ledger.ts')}</path>\n<type>file</type>\n<content>${'x'.repeat(2000)}</content>`
      const runPtcLog = (dispatch: {
        exec: ToolExecution
        agent?: Agent
        subCallId: ToolCallId
        name: string
        isError: boolean
        content: ContentBlock[]
      }): Promise<ContentBlock[]> =>
        ctx.waterfall(
          scopeTarget(ctx.tools, agent),
          'tools/ptc-dispatch-log',
          dispatch,
          () => Promise.resolve(dispatch.content),
        )

      const rewritten = await runPtcLog({
        exec: baseExec,
        agent,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:1'),
        name: 'read',
        isError: false,
        content: [{ type: 'text', text: bigRead }],
      })
      expect((rewritten[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('Rewrote oversized read output')
      expect((rewritten[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain('src/billing/ledger.ts')

      // Fallback to dispatch.exec.agent when dispatch.agent is omitted; missing <path> tag or PTC grep without args stays unchanged.
      const noPathBig: ContentBlock[] = [{ type: 'text', text: 'y'.repeat(2000) }]
      const unchangedNoPath = await runPtcLog({
        exec: baseExec,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:2'),
        name: 'read',
        isError: false,
        content: noPathBig,
      })
      expect(unchangedNoPath).toEqual(noPathBig)
      expect(await runPtcLog({
        exec: baseExec,
        agent,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:2b'),
        name: 'grep',
        isError: false,
        content: noPathBig,
      })).toEqual(noPathBig)

      // Error dispatches, non-rewritable tools, and session-less dispatches pass through unchanged.
      const errBlocks: ContentBlock[] = [{ type: 'text', text: bigRead }]
      expect(await runPtcLog({
        exec: baseExec,
        agent,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:3'),
        name: 'read',
        isError: true,
        content: errBlocks,
      })).toEqual(errBlocks)

      expect(await runPtcLog({
        exec: baseExec,
        agent,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:4'),
        name: 'bash',
        isError: false,
        content: errBlocks,
      })).toEqual(errBlocks)

      const { agent: _omitted, ...restExec } = baseExec
      const noAgentExec: ToolExecution = restExec
      expect(await runPtcLog({
        exec: noAgentExec,
        subCallId: brandString<ToolCallId>('run-code-1:ptc:5'),
        name: 'read',
        isError: false,
        content: errBlocks,
      })).toEqual(errBlocks)
    } finally {
      await harness.cleanup()
    }
  })

  it('records non-rewritten windowed read spans as L4 source coverage for the edit guard', async () => {
    expect(extractReadLineSpan([{ type: 'tool-call', id: brandString<ToolCallId>('c1'), name: 'read', arguments: '{}' }])).toBeUndefined()
    expect(extractReadLineSpan([{ type: 'text', text: '0: zero\nplain line' }])).toBeUndefined()
    expect(extractReadLineSpan([{ type: 'text', text: '12: a\n5: b\n18| c' }])).toEqual([5, 18])

    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({ editGuardMode: 'reject', rewriteThresholdTokens: 5000, compactSupersededOnUnfold: true }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-window-read'))
      await ctx.canvas.ensureIndexed(ws)
      let edits = 0
      ctx.tools.register(defineTool({
        name: 'read',
        description: 'mock windowed read',
        parameters: {
          file_path: { type: 'string', required: true },
          body: { type: 'string', required: true },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_a, out) => [{ type: 'text', text: out.text }],
        },
        execute: args => Promise.resolve({ text: args.body }),
      }))
      ctx.tools.register(defineTool({
        name: 'edit',
        description: 'mock literal edit',
        parameters: {
          file_path: { type: 'string', required: true },
          old_string: { type: 'string', required: true },
          new_string: { type: 'string', required: true },
        },
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => {
          edits += 1
          return Promise.resolve({})
        },
      }))
      const fakeAgent = { id: session.id, session } as Agent
      const invoke = async (name: string, args: Record<string, unknown>, id: string) =>
        (await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: brandString<ToolCallId>(id), name, arguments: JSON.stringify(args) }],
          agent: fakeAgent,
          signal: new AbortController().signal,
        })).results[0]!.result

      // Non-read/edit tool passes through post-execute without rewriting or recording coverage.
      ctx.tools.register(defineTool({
        name: 'bash',
        description: 'mock bash',
        parameters: {},
        output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: () => Promise.resolve({}),
      }))
      expect((await invoke('bash', {}, 'b-1')).isError).toBe(false)

      // Windowed reads on outside-workspace, unindexed, or unnumbered outputs are ignored cleanly.
      await invoke('read', { file_path: '../outside.ts', body: '1: x' }, 'r-outside')
      await invoke('read', { file_path: 'src/unindexed.txt', body: '1: x' }, 'r-unindexed')
      await invoke('read', { file_path: 'src/auth/session.ts', body: 'no line numbers' }, 'r-unnumbered')
      expect(Object.keys(ctx.canvasContext.getView(session).entries)).toHaveLength(0)

      // Windowed read covering lines 3..8 of src/auth/session.ts registers L4 source coverage.
      const readRes = await invoke('read', {
        file_path: 'src/auth/session.ts',
        body: '3: export function verifyToken(token: string): AuthSession {\n5:   throw new Error("invalid token")\n8: }',
      }, 'r-win-1')
      expect(readRes.isError).toBe(false)
      const entry = Object.values(ctx.canvasContext.getView(session).entries)
        .find(item => item.span?.path === 'src/auth/session.ts')
      expect(entry?.level).toBe('source')
      expect(entry?.span).toEqual({ path: 'src/auth/session.ts', startLine: 3, endLine: 8 })
      expect(entry?.callId).toBe('r-win-1')

      // Editing inside lines 3..8 passes on the first try even in strict `reject` mode.
      const inside = await invoke('edit', {
        file_path: 'src/auth/session.ts',
        old_string: '    throw new Error("invalid token")',
        new_string: '    throw new Error("bad token")',
      }, 'e-inside')
      expect(inside.isError).toBe(false)
      expect(edits).toBe(1)

      // Editing line 1 (outside 3..8) is still rejected by the guard.
      const outside = await invoke('edit', {
        file_path: 'src/auth/session.ts',
        old_string: 'export interface AuthSession',
        new_string: 'export interface AuthSessionX',
      }, 'e-outside')
      expect(outside.isError).toBe(true)

      // Reading two disjoint source windows of the same module keeps both tool results intact
      // on the surface (no ping-pong superseding wipe).
      const modId = brandString<CanvasNodeId>('mod:src/billing/ledger.ts')
      const resA = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('disjoint-a'),
          content: [{ type: 'text', text: `WINDOW_A ${'x'.repeat(600)}` }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: modId,
          kind: 'module',
          resolvedLevel: 'source',
          text: 'WINDOW_A',
          estimatedTokens: 150,
          stale: false,
          budgetExceeded: false,
          span: { path: 'src/billing/ledger.ts', startLine: 1, endLine: 20 },
        },
        reason: 'read head',
        surfaceSeq: resA.seq,
        callId: 'disjoint-a',
      })
      const resB = session.append('tool/result', {
        turn: 1,
        step: 2,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('disjoint-b'),
          content: [{ type: 'text', text: `WINDOW_B ${'y'.repeat(600)}` }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: modId,
          kind: 'module',
          resolvedLevel: 'source',
          text: 'WINDOW_B',
          estimatedTokens: 150,
          stale: false,
          budgetExceeded: false,
          span: { path: 'src/billing/ledger.ts', startLine: 40, endLine: 60 },
        },
        reason: 'read tail',
        surfaceSeq: resB.seq,
        callId: 'disjoint-b',
      })
      expect(session.surface.nodes).toContain(resA.seq)
      expect(session.surface.nodes).toContain(resB.seq)

      // Reading an earlier disjoint window (1..10 after 40..60) also preserves the later window.
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: modId,
          kind: 'module',
          resolvedLevel: 'source',
          text: 'WINDOW_C',
          estimatedTokens: 100,
          stale: false,
          budgetExceeded: false,
          span: { path: 'src/billing/ledger.ts', startLine: 1, endLine: 10 },
        },
        reason: 'read top',
        callId: 'disjoint-c',
      })
      expect(session.surface.nodes).toContain(resB.seq)

      // A source unfold without span falls through to normal superseding behavior.
      ctx.canvasContext.recordUnfold(session, {
        workspaceRoot: ws,
        result: {
          indexVersion: 1,
          node: modId,
          kind: 'module',
          resolvedLevel: 'source',
          text: 'WINDOW_D',
          estimatedTokens: 100,
          stale: false,
          budgetExceeded: false,
        },
        reason: 'unbounded',
        callId: 'disjoint-d',
      })
    } finally {
      await harness.cleanup()
    }
  })

  it('throttles consecutive evictions with evictCooldownSteps unless emergency ceiling is exceeded', async () => {
    const ws = await createSampleWorkspace()
    tempDirs.push(ws)
    const harness = await createTestHarness({
      budgetTokens: 200,
      evictHighWatermark: 0.9,
      evictLowWatermark: 0.5,
      evictCooldownSteps: 2,
      enableSystemMap: false,
    }, ws)
    try {
      const { ctx } = harness
      const session = ctx.sessions.create(brandString<SessionId>('ctx-cooldown'))
      await ctx.canvas.ensureIndexed(ws)
      const open = (id: string, tokens: number) => {
        const node = brandString<CanvasNodeId>(id)
        ctx.canvasContext.recordUnfold(session, {
          workspaceRoot: ws,
          result: {
            indexVersion: 1,
            node,
            kind: 'module',
            resolvedLevel: 'module',
            text: 'x'.repeat(tokens * 4),
            estimatedTokens: tokens,
            stale: false,
            budgetExceeded: false,
          },
          reason: `open ${id}`,
        })
      }

      // First sweep is never blocked by cooldown.
      open('mod:src/auth/session.ts', 120)
      open('mod:src/billing/invoice.ts', 120)
      const first = await ctx.canvasContext.enforceBudget(session, ws)
      expect(first.evicted.length).toBeGreaterThan(0)

      // Crossing triggerTokens (180) again before 2 step/end events is skipped during cooldown.
      open('mod:src/billing/ledger.ts', 100)
      open('mod:src/auth/session.ts', 100)
      expect(ctx.canvasContext.getView(session).usedTokens).toBeGreaterThan(180)
      expect(ctx.canvasContext.getView(session).usedTokens).toBeLessThanOrEqual(300)
      const skipped = await ctx.canvasContext.enforceBudget(session, ws)
      expect(skipped.evicted).toEqual([])

      // One step/end is still within cooldown (< 2).
      session.append('step/end', { turn: 1, step: 1 })
      expect((await ctx.canvasContext.enforceBudget(session, ws)).evicted).toEqual([])

      // Second step/end expires cooldown and allows the next batch sweep.
      session.append('step/end', { turn: 1, step: 2 })
      const second = await ctx.canvasContext.enforceBudget(session, ws)
      expect(second.evicted.length).toBeGreaterThan(0)

      // Exceeding the 1.5x emergency ceiling (> 300) bypasses cooldown immediately.
      open('mod:src/auth/session.ts', 170)
      open('mod:src/billing/invoice.ts', 170)
      const emergency = await ctx.canvasContext.enforceBudget(session, ws)
      expect(emergency.evicted.length).toBeGreaterThan(0)
    } finally {
      await harness.cleanup()
    }

    // evictCooldownSteps: 0 disables cooldown so consecutive sweeps run without waiting.
    const noCooldown = await createTestHarness({
      budgetTokens: 200,
      evictHighWatermark: 0.9,
      evictLowWatermark: 0.5,
      evictCooldownSteps: 0,
      enableSystemMap: false,
    }, ws)
    try {
      const { ctx } = noCooldown
      const s = ctx.sessions.create(brandString<SessionId>('ctx-no-cooldown'))
      await ctx.canvas.ensureIndexed(ws)
      const open2 = (id: string, tokens: number) => {
        ctx.canvasContext.recordUnfold(s, {
          workspaceRoot: ws,
          result: {
            indexVersion: 1,
            node: brandString<CanvasNodeId>(id),
            kind: 'module',
            resolvedLevel: 'module',
            text: 'x'.repeat(tokens * 4),
            estimatedTokens: tokens,
            stale: false,
            budgetExceeded: false,
          },
          reason: id,
        })
      }
      open2('mod:src/auth/session.ts', 120)
      open2('mod:src/billing/invoice.ts', 120)
      expect((await ctx.canvasContext.enforceBudget(s, ws)).evicted.length).toBeGreaterThan(0)
      open2('mod:src/auth/session.ts', 100)
      open2('mod:src/billing/ledger.ts', 100)
      expect((await ctx.canvasContext.enforceBudget(s, ws)).evicted.length).toBeGreaterThan(0)
    } finally {
      await noCooldown.cleanup()
    }
  })
})
