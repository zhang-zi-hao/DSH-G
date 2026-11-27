import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import CanvasContextServiceImpl from '@deepseek-ai/dsh-canvas-context'
import CanvasIndexerService from '@deepseek-ai/dsh-canvas-indexer'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import WorkingDirectoryService from '@deepseek-ai/dsh-working-directory'
import { afterEach, describe, expect, it } from 'vitest'
import CanvasPanelController from '../src/index.ts'

describe('@deepseek-ai/dsh-client-ui-canvas Host Remote', () => {
  const tempDirs: string[] = []
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) await rm(dir, { recursive: true, force: true })
    }
  })

  it('serves snapshots, node inspection, unfold, fold, pin, notes, and re-index over ctx.canvasPanel', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-canvas-panel-host-'))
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

      const initial = await ctx.canvasPanel.getSnapshot(session)
      expect(initial.blocks.length).toBeGreaterThanOrEqual(2)
      expect(initial.mapText).toContain('<canvas-map')

      const inspected = await ctx.canvasPanel.inspectNode(session, 'mod:pkgA/a.ts', 'module')
      expect(inspected.resolvedLevel).toBe('module')
      expect(inspected.pinned).toBe(false)

      const inspectedDefault = await ctx.canvasPanel.inspectNode(session, 'blk:pkgA')
      expect(inspectedDefault.node).toBe('blk:pkgA')

      const unfolded = await ctx.canvasPanel.unfoldNode(session, 'blk:pkgA', 'block', 'human check')
      expect(unfolded.view.entries['blk:pkgA']).toBeDefined()
      expect(unfolded.blocks.find(b => b.id === 'blk:pkgA')?.openLevel).toBe('block')
      const unfoldedDefault = await ctx.canvasPanel.unfoldNode(session, 'blk:pkgB')
      expect(unfoldedDefault.view.entries['blk:pkgB']).toBeDefined()

      const pinned = await ctx.canvasPanel.setPinned(session, 'blk:pkgA', true)
      expect(pinned.blocks.find(b => b.id === 'blk:pkgA')?.pinned).toBe(true)

      const noted = await ctx.canvasPanel.addNote(session, 'human note on block', 'blk:pkgA')
      expect(noted.view.notes).toHaveLength(1)
      const globalNoted = await ctx.canvasPanel.addNote(session, 'session note', '   ')
      expect(globalNoted.view.notes).toHaveLength(2)

      const foldedCoarser = await ctx.canvasPanel.foldNode(session, 'blk:pkgA', 'block', 'kept block')
      expect(foldedCoarser.view.entries['blk:pkgA']?.level).toBe('block')
      const foldedMap = await ctx.canvasPanel.foldNode(session, 'blk:pkgA')
      expect(foldedMap.view.entries['blk:pkgA']).toBeUndefined()

      const refreshed = await ctx.canvasPanel.refreshIndex(session, true, new AbortController().signal)
      expect(refreshed.indexVersion).toBeGreaterThanOrEqual(1)
      const refreshedNoSignal = await ctx.canvasPanel.refreshIndex(session)
      expect(refreshedNoSignal.indexVersion).toBeGreaterThanOrEqual(1)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('handles missing sysNode, non-block members, and blocks without contract summaries', async () => {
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

    const blkBare = brandString<import('@deepseek-ai/dsh-canvas').CanvasNodeId>('blk:bare')
    const modMember = brandString<import('@deepseek-ai/dsh-canvas').CanvasNodeId>('mod:a.ts')
    let returnSys = false
    const fakeCanvas: Pick<Context['canvas'], 'getSnapshot' | 'getNode'> = {
      getSnapshot: () => Promise.resolve({
        workspaceRoot: ws,
        version: 1,
        indexVersion: 1,
        generatedAt: 1,
        mapText: '<canvas-map />',
        mapTokens: 5,
        nodeCount: 1,
        staleNodes: [],
      }),
      getNode: (_root, id) => {
        const baseTokens = { l0: 5, l1: 5, l2: 5, l3: 5, l4: 5 }
        if (id === 'sys:') {
          return Promise.resolve(returnSys
            ? {
              id: brandString<import('@deepseek-ai/dsh-canvas').CanvasNodeId>('sys:'),
              kind: 'system' as const,
              level: 0 as const,
              name: 'sys',
              parent: null,
              members: [modMember, blkBare],
              repr: {},
              tokens: baseTokens,
              contentHash: 'h',
              subtreeHash: 'h',
              stale: false,
              updatedAt: 1,
              notes: [],
            }
            : undefined)
        }
        if (id === blkBare) {
          return Promise.resolve({
            id: blkBare,
            kind: 'block' as const,
            level: 1 as const,
            name: 'bare',
            parent: brandString<import('@deepseek-ai/dsh-canvas').CanvasNodeId>('sys:'),
            members: [],
            repr: {},
            tokens: baseTokens,
            contentHash: 'h2',
            subtreeHash: 'h2',
            stale: false,
            updatedAt: 1,
            notes: [],
          })
        }
        return Promise.resolve({
          id: modMember,
          kind: 'module' as const,
          level: 2 as const,
          name: 'a.ts',
          parent: blkBare,
          members: [],
          repr: {},
          tokens: baseTokens,
          contentHash: 'h3',
          subtreeHash: 'h3',
          stale: false,
          updatedAt: 1,
          notes: [],
        })
      },
    }
    ctx.provide('canvas', fakeCanvas as Context['canvas'])
    await ctx.plugin(CanvasContextServiceImpl, { budgetTokens: 8000, enableSystemMap: false })
    await ctx.plugin(CanvasPanelController)

    try {
      const session = ctx.sessions.create(brandString<SessionId>('panel-edge-s1'))
      const snapNoSys = await ctx.canvasPanel.getSnapshot(session)
      expect(snapNoSys.blocks).toEqual([])

      returnSys = true
      const snapBare = await ctx.canvasPanel.getSnapshot(session)
      expect(snapBare.blocks).toHaveLength(1)
      expect(snapBare.blocks[0]?.responsibility).toBe('bare')
      expect(snapBare.blocks[0]?.dependsOn).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
