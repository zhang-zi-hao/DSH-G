import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNode, CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import CanvasContextServiceImpl from '@deepseek-ai/dsh-canvas-context'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createToolResultMessage, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CanvasPanelController from '../src/index.ts'

describe('@deepseek-ai/dsh-client-ui-canvas Host Remote v2', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves hierarchical subgraphs, PPR focus steering, and race-free live Agent co-pilot actions', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-canvas-panel-v2-'))
    tempDirs.push(ws)
    await mkdir(join(ws, 'pkgA'), { recursive: true })
    await mkdir(join(ws, 'pkgB'), { recursive: true })
    await writeFile(join(ws, 'pkgA', 'package.json'), '{"name":"pkg-a"}', 'utf8')
    await writeFile(join(ws, 'pkgB', 'package.json'), '{"name":"pkg-b"}', 'utf8')
    await writeFile(join(ws, 'pkgA', 'a.ts'), 'export function alpha(): number { return 1 }\n', 'utf8')
    await writeFile(
      join(ws, 'pkgB', 'b.ts'),
      'import { alpha } from "../pkgA/a.ts"\nexport function beta(): number { return alpha() }\n',
      'utf8',
    )

    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: ws })
    await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 1 })
    await ctx.plugin(CanvasContextServiceImpl, { budgetTokens: 8000 })
    await ctx.plugin(CanvasPanelController)

    try {
      const session = ctx.sessions.create(brandString<SessionId>('panel-host-s1'))

      // 1. Without `ctx.agents` mounted: full subgraph snapshot, drill-down, inspect, focus, unfold, pin, note, fold, refresh.
      const initial = await ctx.canvasPanel.getSnapshot(session)
      expect(initial.scope).toBe('sys:')
      expect(initial.nodes.length).toBeGreaterThanOrEqual(2)
      expect(initial.edges.length).toBeGreaterThanOrEqual(1)

      const blankScope = await ctx.canvasPanel.getSnapshot(session, '   ')
      expect(blankScope.scope).toBe('sys:')
      const sysScope = await ctx.canvasPanel.getSnapshot(session, 'sys:')
      expect(sysScope.scope).toBe('sys:')

      const drilledBlk = await ctx.canvasPanel.getSnapshot(session, 'blk:pkgB')
      expect(drilledBlk.scope).toBe('blk:pkgB')
      expect(drilledBlk.breadcrumbs.map(b => b.id)).toEqual(['sys:', 'blk:pkgB'])
      expect(drilledBlk.nodes.map(n => n.id)).toEqual(['mod:pkgB/b.ts'])

      const inspected = await ctx.canvasPanel.inspectNode(session, 'mod:pkgA/a.ts', 'module')
      expect(inspected.resolvedLevel).toBe('module')
      expect(inspected.pinned).toBe(false)
      expect((await ctx.canvasPanel.inspectNode(session, 'blk:pkgA')).node).toBe('blk:pkgA')

      const focused = await ctx.canvasPanel.focusNode(session, 'beta', 'blk:pkgB')
      expect(focused.scope).toBe('blk:pkgB')
      expect(focused.nodes[0]?.attention).toBeGreaterThan(0)

      const missFocused = await ctx.canvasPanel.focusNode(session, 'zzz_no_match_symbol')
      expect(missFocused.scope).toBe('sys:')

      const unfolded = await ctx.canvasPanel.unfoldNode(session, 'blk:pkgA', 'block', 'human check')
      expect(unfolded.blocks.find(b => b.id === 'blk:pkgA')?.openLevel).toBe('block')
      expect((await ctx.canvasPanel.unfoldNode(session, 'mod:pkgA/a.ts')).nodes.length).toBeGreaterThanOrEqual(2)

      const pinned = await ctx.canvasPanel.setPinned(session, 'blk:pkgA', true)
      expect(pinned.nodes.find(n => n.id === 'blk:pkgA')?.pinned).toBe(true)
      const unpinned = await ctx.canvasPanel.setPinned(session, 'blk:pkgA', false)
      expect(unpinned.nodes.find(n => n.id === 'blk:pkgA')?.pinned).toBe(false)

      const noted = await ctx.canvasPanel.addNote(session, 'human contract note', 'blk:pkgA')
      expect(noted.view.notes.at(-1)?.contentHash).toBeDefined()
      expect(noted.staleNoteSeqs).toBeUndefined()
      const missingNodeNote = await ctx.canvasPanel.addNote(session, 'future note', 'mod:pkgA/missing.ts')
      expect(missingNodeNote.view.notes.at(-1)?.contentHash).toBeUndefined()
      const globalNote = await ctx.canvasPanel.addNote(session, 'global note', '   ')
      expect(globalNote.view.notes.at(-1)?.node).toBeUndefined()

      // Mutate `pkgA/a.ts` and refresh index so `blk:pkgA`'s `subtreeHash` drifts -> `staleNoteSeqs` flags `noted`!
      await writeFile(join(ws, 'pkgA', 'a.ts'), 'export function alpha(): number { return 2 }\n', 'utf8')
      const driftedSnap = await ctx.canvasPanel.refreshIndex(session, true)
      expect(driftedSnap.staleNoteSeqs).toContain(Number(noted.view.notes.at(-1)!.seq))

      // Fold without `ctx.agents`.
      await ctx.canvasPanel.foldNode(session, 'blk:pkgA', 'block', 'kept block')
      await ctx.canvasPanel.foldNode(session, 'blk:pkgA')

      // 2. Mount `ctx.agents` to verify `agent.inject` steering + `idle` `runMaintenance` vs `running` `logicalOnly` fold!
      const injectedMessages: UserMessage[] = []
      let agentStatus: 'idle' | 'running' = 'idle'
      const runMaintenance = vi.fn(async (fn: (sig: AbortSignal) => Promise<void>) => {
        await fn(new AbortController().signal)
      })
      const liveAgent: Partial<Agent> = {
        id: session.id,
        session,
        get status() {
          return agentStatus
        },
        inject: (msg: UserMessage) => {
          injectedMessages.push(msg)
        },
        runMaintenance: runMaintenance as Agent['runMaintenance'],
      }
      const agentMap = new Map<SessionId, Agent>([[session.id, liveAgent as Agent]])
      ctx.provide('agents', {
        get: (id: SessionId) => agentMap.get(id),
      })

      await ctx.canvasPanel.focusNode(session, 'alpha')
      await ctx.canvasPanel.unfoldNode(session, 'mod:pkgA/a.ts', 'source', 'inspect alpha')
      await ctx.canvasPanel.setPinned(session, 'mod:pkgA/a.ts', true)
      await ctx.canvasPanel.addNote(session, 'alpha returns 1', 'mod:pkgA/a.ts')
      await ctx.canvasPanel.addNote(session, 'session steering note')
      expect(injectedMessages.length).toBe(5)
      expect(injectedMessages.every(m => m.source.kind === 'canvas-steering')).toBe(true)

      // When `agent.status === 'idle'`, `foldNode` serializes through `agent.runMaintenance`!
      const evIdle = session.append('tool/result', {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('idle-c1'),
          content: [{ type: 'text', text: 'x'.repeat(1600) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      const aSrc = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
        workspaceRoot: ws,
        node: brandString<CanvasNodeId>('mod:pkgA/a.ts'),
        to: 'source',
        reason: 'r',
      }))
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: aSrc, reason: 'r', surfaceSeq: evIdle.seq })
      await ctx.canvasPanel.foldNode(session, 'mod:pkgA/a.ts', 'module', 'idle fold note')
      await ctx.canvasPanel.foldNode(session, 'mod:pkgA/a.ts')
      expect(runMaintenance).toHaveBeenCalledTimes(2)
      expect(session.surface.nodes).not.toContain(evIdle.seq)

      // When `agent.status === 'running'`, `foldNode` uses `logicalOnly: true` (surface untouched!) and calls `agent.inject`!
      agentStatus = 'running'
      const evRunning = session.append('tool/result', {
        turn: 1,
        step: 2,
        message: createToolResultMessage({
          callId: brandString<ToolCallId>('run-c1'),
          content: [{ type: 'text', text: 'y'.repeat(1600) }],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
      ctx.canvasContext.recordUnfold(session, { workspaceRoot: ws, result: aSrc, reason: 'r2', surfaceSeq: evRunning.seq })
      await ctx.canvasPanel.foldNode(session, 'mod:pkgA/a.ts', 'module', 'live note')
      expect(session.surface.nodes).toContain(evRunning.seq)
      await ctx.canvasPanel.foldNode(session, 'mod:pkgA/a.ts')
      const lastBlock = injectedMessages.at(-1)?.content[0] as { type: string; text: string }
      expect(lastBlock.type).toBe('text')
      expect(lastBlock.text).toContain('User folded mod:pkgA/a.ts -> map.')

      // Session without a live agent in `agentMap` skips `inject` cleanly.
      const detachedSession = ctx.sessions.create(brandString<SessionId>('panel-detached'))
      await ctx.canvasPanel.setPinned(detachedSession, 'blk:pkgA', true)

      const refreshed = await ctx.canvasPanel.refreshIndex(session, true, 'blk:pkgA', new AbortController().signal)
      expect(refreshed.scope).toBe('blk:pkgA')
      const refreshedDefaults = await ctx.canvasPanel.refreshIndex(session)
      expect(refreshedDefaults.scope).toBe('sys:')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles missing sysNode and summarizes nodes across contract, summary, skeleton, and bare name fallbacks', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-canvas-panel-edge-'))
    tempDirs.push(ws)
    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(WorkingDirectoryService, { defaultDirectory: ws })

    const sysId = brandString<CanvasNodeId>('sys:')
    const blkBare = brandString<CanvasNodeId>('blk:bare')
    const modSummary = brandString<CanvasNodeId>('mod:sum.ts')
    const symSkel = brandString<CanvasNodeId>('sym:sum.ts#fn')
    const symEmptySkel = brandString<CanvasNodeId>('sym:sum.ts#empty')
    let returnSys = false

    const baseTokens = { l0: 5, l1: 5, l2: 5, l3: 5, l4: 5 }
    const nodesById = new Map<CanvasNodeId, CanvasNode>([
      [blkBare, {
        id: blkBare, kind: 'block' as const, level: 1 as const, name: 'bare', parent: sysId,
        members: [], repr: {}, tokens: baseTokens, contentHash: 'h1', subtreeHash: 'h1', stale: false, notes: [],
      }],
      [modSummary, {
        id: modSummary, kind: 'module' as const, level: 2 as const, name: 'sum.ts', parent: blkBare,
        members: [], repr: { summary: 'Module summary text' }, tokens: baseTokens, contentHash: 'h2', subtreeHash: 'h2', stale: false, notes: [],
      }],
      [symSkel, {
        id: symSkel, kind: 'function' as const, level: 3 as const, name: 'fn', parent: modSummary,
        members: [], repr: { skeleton: 'export function fn(): void\nbody' }, tokens: baseTokens, contentHash: 'h3', subtreeHash: 'h3', stale: false, notes: [],
      }],
      [symEmptySkel, {
        id: symEmptySkel, kind: 'function' as const, level: 3 as const, name: 'emptyName', parent: modSummary,
        members: [], repr: { skeleton: '   ' }, tokens: baseTokens, contentHash: 'h4', subtreeHash: 'h4', stale: false, notes: [],
      }],
    ])

    const fakeCanvas: Pick<Context['canvas'], 'retainConsumer' | 'getSnapshot' | 'getNode' | 'getSubgraph' | 'resolveUnfold' | 'unfold'> = {
      retainConsumer: () => () => {},
      getSnapshot: () => Promise.resolve({
        workspaceRoot: ws,
        version: 1,
        mapText: '<canvas-map />',
        mapTokens: 5,
        staleNodes: [],
      }),
      getNode: (_root, id) => {
        if (id === sysId) {
          return Promise.resolve(returnSys
            ? {
              id: sysId, kind: 'system' as const, level: 0 as const, name: 'sys', parent: null,
              members: [modSummary, blkBare], repr: {}, tokens: baseTokens, contentHash: 'h', subtreeHash: 'h', stale: false, notes: [],
            }
            : undefined)
        }
        return Promise.resolve(nodesById.get(id))
      },
      getSubgraph: () => Promise.resolve({
        indexVersion: 1,
        scope: sysId,
        breadcrumbs: [{ id: sysId, name: 'System', kind: 'system' as const, level: 0 as const }],
        nodes: returnSys ? [...nodesById.values()] : [],
        edges: [],
        blockLinks: [],
      }),
      resolveUnfold: req => ({ workspaceRoot: req.workspaceRoot, node: req.node, to: 'symbol' as const, reason: 'r', maxSourceTokens: 500 }),
      unfold: spec => Promise.resolve({
        indexVersion: 1, node: spec.node, kind: 'function' as const, resolvedLevel: 'symbol' as const,
        text: 'ok', estimatedTokens: 2, stale: false, budgetExceeded: false,
      }),
    }
    ctx.provide('canvas', fakeCanvas as Context['canvas'])
    await ctx.plugin(CanvasContextServiceImpl, { budgetTokens: 8000, enableSystemMap: false })
    await ctx.plugin(CanvasPanelController)

    try {
      const session = ctx.sessions.create(brandString<SessionId>('panel-edge-s1'))
      const snapNoSys = await ctx.canvasPanel.getSnapshot(session)
      expect(snapNoSys.blocks).toEqual([])
      expect((await ctx.canvasPanel.inspectNode(session, 'sym:ghost.ts#fn')).memberCount).toBe(0)

      returnSys = true
      ctx.canvasContext.setPinned(session, symSkel, true)
      ctx.canvasContext.addNote(session, { node: symSkel, text: 'note 1', author: 'user', contentHash: 'stale-hash' })
      ctx.canvasContext.addNote(session, { node: symSkel, text: 'note 2', author: 'user', contentHash: 'h3' })
      const snapBare = await ctx.canvasPanel.getSnapshot(session)
      expect(snapBare.blocks).toHaveLength(1)
      expect(snapBare.staleNoteSeqs).toHaveLength(1)
      expect(snapBare.blocks[0]?.responsibility).toBe('bare')
      expect(snapBare.nodes.map(n => n.summary)).toEqual([
        'bare',
        'Module summary text',
        'export function fn(): void',
        'emptyName',
      ])
      expect(snapBare.nodes.find(n => n.id === symSkel)?.openLevel).toBe('boundary')

      // Block with populated `checks` and `checkIssues` surfaces them in blocks, nodes, and inspectNode detail!
      const blkChecked = brandString<CanvasNodeId>('blk:checked')
      nodesById.set(blkChecked, {
        id: blkChecked,
        kind: 'block' as const,
        level: 1 as const,
        name: 'checked',
        parent: sysId,
        members: [],
        repr: {
          contract: {
            responsibility: 'Checked package',
            publicApi: [],
            sideEffects: [],
            dependsOn: [],
            dependedBy: [],
            externalPackages: [],
            invariants: [],
            boundarySymbols: [],
            checks: [{ argv: ['pnpm', 'run', 'test'], cwd: 'checked', source: 'checked/package.json' }],
            checkIssues: ['Multiple lockfiles detected'],
          },
        },
        tokens: baseTokens,
        contentHash: 'h5',
        subtreeHash: 'h5',
        stale: false,
        notes: [],
      })
      const snapChecked = await ctx.canvasPanel.getSnapshot(session)
      const checkedBlk = snapChecked.blocks.find(b => b.id === blkChecked)
      expect(checkedBlk?.checks).toHaveLength(1)
      expect(checkedBlk?.checkIssues).toEqual(['Multiple lockfiles detected'])
      const checkedNode = snapChecked.nodes.find(n => n.id === blkChecked)
      expect(checkedNode?.checks).toHaveLength(1)
      expect(checkedNode?.checkIssues).toEqual(['Multiple lockfiles detected'])
      const checkedDetail = await ctx.canvasPanel.inspectNode(session, 'blk:checked')
      expect(checkedDetail.checks?.[0]?.argv).toEqual(['pnpm', 'run', 'test'])
      expect(checkedDetail.checkIssues).toEqual(['Multiple lockfiles detected'])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
