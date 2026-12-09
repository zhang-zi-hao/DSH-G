// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasNodeId } from '@deepseek-ai/dsh-canvas/types'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { RemoteFailure, RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasPanelSnapshot } from '../src/types.ts'
import {
  CANVAS_TAB_ID,
  canvasAddress,
  canvasTabDefinition,
  parseCanvasAddress,
} from '../src/client/address.ts'
import { CanvasTab, type CanvasTabActions } from '../src/client/CanvasTab.tsx'
import { layoutCanvasGraph } from '../src/client/layout.ts'
import { de, en, es, fr, ja, NS, pt, ru, zh, type CanvasPanelKey } from '../src/client/locales.ts'
import { apply as applyClientCanvas } from '../src/client/index.ts'

vi.mock('@deepseek-ai/dsh-client-ui-canvas/remote', () => ({
  default: {} as TypertRemoteContribution,
}))

if (!('setPointerCapture' in HTMLElement.prototype)) {
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => {},
    hasPointerCapture: () => false,
    releasePointerCapture: () => {},
  })
}

afterEach(() => {
  cleanup()
})

const testT = ((key: CanvasPanelKey, params?: Record<string, string>) => {
  let out: string = en[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, v)
    }
  }
  return out
}) as TranslateNS<typeof NS>

function makeSnapshot(overrides: Partial<CanvasPanelSnapshot> = {}): CanvasPanelSnapshot {
  const sysId = brandString<CanvasNodeId>('sys:')
  const blkA = brandString<CanvasNodeId>('blk:pkgA')
  const blkB = brandString<CanvasNodeId>('blk:pkgB')
  const modA = brandString<CanvasNodeId>('mod:pkgA/a.ts')
  return {
    workspaceRoot: '/repo',
    indexVersion: 3,
    mapText: '<canvas-map v=3></canvas-map>',
    mapTokens: 40,
    scope: blkA,
    breadcrumbs: [
      { id: sysId, name: 'System', kind: 'system', level: 0 },
      { id: blkA, name: 'pkgA', kind: 'block', level: 1 },
    ],
    nodes: [
      {
        id: blkA,
        name: 'pkgA_very_long_display_title_for_truncation',
        kind: 'block',
        level: 1,
        summary: 'Authentication session verification and token parsing responsibility',
        memberCount: 2,
        attention: 0.82,
        stale: false,
        openLevel: 'block',
        pinned: false,
        focused: true,
      },
      {
        id: blkB,
        name: 'pkgB',
        kind: 'block',
        level: 1,
        summary: 'Billing helpers',
        memberCount: 0,
        attention: 0,
        stale: true,
        pinned: true,
        focused: false,
      },
    ],
    edges: [
      { from: blkB, to: blkA, type: 'calls', weight: 3 },
      { from: blkA, to: blkB, type: 'imports', weight: 1 },
    ],
    blocks: [
      {
        id: blkA,
        name: 'pkgA',
        responsibility: 'Auth helpers',
        memberCount: 2,
        dependsOn: [brandString<CanvasNodeId>('blk:missing')],
        stale: false,
        openLevel: 'block',
        pinned: false,
        focused: true,
      },
      {
        id: blkB,
        name: 'pkgB',
        responsibility: 'Billing helpers',
        memberCount: 1,
        dependsOn: [blkA],
        stale: true,
        pinned: true,
        focused: false,
      },
    ],
    view: {
      indexVersion: 3,
      budgetTokens: 8000,
      usedTokens: 450,
      entries: {
        [modA]: {
          node: modA,
          level: 'module',
          tokens: 150,
          pinned: false,
          lastAccessStep: 2,
          reason: 'r1',
        },
        [blkB]: {
          node: blkB,
          level: 'block',
          tokens: 300,
          pinned: true,
          lastAccessStep: 2,
          reason: 'r2',
        },
      },
      focus: [blkA],
      notes: [
        { seq: 2 as SessionSeq, node: modA, text: 'existing note', author: 'agent' },
        { seq: 3 as SessionSeq, text: 'session global note', author: 'user' },
      ],
      attention: {
        [blkA]: 0.85,
        [modA]: 0.42,
      },
    },
    staleNoteSeqs: [2],
    trajectory: {
      sessionId: 's1',
      indexVersion: 3,
      totalSteps: 2,
      unfoldCount: 1,
      foldCount: 0,
      evictCount: 0,
      pinCount: 1,
      noteCount: 1,
      peakUsedTokens: 450,
      finalUsedTokens: 450,
      budgetTokens: 8000,
      editedFiles: [],
      editedFilesHitInView: [],
      contextHitRate: 1,
      steps: [],
    },
    ...overrides,
  }
}

describe('@deepseek-ai/dsh-client-ui-canvas Client UI v2', () => {
  it('provides complete 8-locale dictionaries, safe addresses, and deterministic Sugiyama DAG layouts', () => {
    const keys = Object.keys(zh)
    for (const dict of [en, ja, es, fr, de, ru, pt]) {
      expect(Object.keys(dict)).toEqual(keys)
    }

    const sid = brandString<SessionId>('session/with spaces')
    const addr = canvasAddress(sid)
    expect(parseCanvasAddress(addr)).toBe(sid)
    expect(parseCanvasAddress('https://example.com')).toBeUndefined()
    expect(parseCanvasAddress('dsh-resource://code-canvas/')).toBeUndefined()
    expect(parseCanvasAddress('dsh-resource://code-canvas/a/b')).toBeUndefined()
    expect(parseCanvasAddress('dsh-resource://code-canvas/%E0%A4%A')).toBeUndefined()

    const def = canvasTabDefinition(testT)
    expect(def.id).toBe(CANVAS_TAB_ID)
    expect(def.canOpen?.(addr)).toBe(true)
    expect(def.canOpen?.('other://x')).toBe(false)
    expect(def.title(addr)).toBe('Code canvas')

    // Pure `layoutCanvasGraph` coverage: empty, multi-row, wide-layer wrap, same-row arcs, and back-edges.
    expect(layoutCanvasGraph([], []).nodes).toEqual([])

    const mkNode = (id: string, attention = 0) => ({
      id: brandString<CanvasNodeId>(id),
      name: id,
      kind: 'module' as const,
      level: 2 as const,
      summary: id,
      memberCount: 0,
      attention,
      stale: false,
      pinned: false,
      focused: false,
    })
    const n0 = mkNode('mod:0.ts', 0.9)
    const n1 = mkNode('mod:1.ts', 0.5)
    const n2 = mkNode('mod:2.ts', 0.4)
    const n3 = mkNode('mod:3.ts', 0)
    const n4 = mkNode('mod:4.ts', 0)
    const n5 = mkNode('mod:5.ts', 0)

    const dag = layoutCanvasGraph(
      [n0, n1, n2, n3, n4, n5],
      [
        { from: n0.id, to: n1.id, type: 'calls', weight: 4 },
        { from: n0.id, to: n2.id, type: 'calls', weight: 2 },
        { from: n0.id, to: n3.id, type: 'calls', weight: 1 },
        { from: n0.id, to: n4.id, type: 'calls', weight: 1 },
        // Same-row arcs (both left-to-right and right-to-left) + back-edges (both `src.x <= dst.x` and `src.x > dst.x`)!
        { from: n1.id, to: n2.id, type: 'imports', weight: 1 },
        { from: n2.id, to: n1.id, type: 'imports', weight: 1 },
        { from: n1.id, to: n0.id, type: 'dataflow', weight: 1 },
        { from: n3.id, to: n0.id, type: 'inherits', weight: 1 },
        // Self-edge & missing-node edge filtered safely; non-positive weight falls back to 1.
        { from: n0.id, to: n0.id, type: 'calls', weight: 1 },
        { from: n0.id, to: brandString<CanvasNodeId>('mod:missing.ts'), type: 'calls', weight: 1 },
        { from: n1.id, to: n4.id, type: 'tests', weight: 0 },
      ],
    )
    expect(dag.nodes).toHaveLength(6)
    expect(dag.edges.some(e => e.isBackEdge)).toBe(true)

    // Deep chain reaching `layer = 8` places `c8` and `c9` on the same row (`isSameRow` quadratic `Q` arc left & right)!
    const chain = Array.from({ length: 10 }, (_, idx) => mkNode(`mod:c${String(idx)}.ts`, 1 - idx * 0.05))
    const chainEdges = chain.slice(0, -1).map((n, idx) => ({
      from: n.id,
      to: chain[idx + 1].id,
      type: 'calls' as const,
      weight: 10,
    }))
    chainEdges.push({ from: chain[9].id, to: chain[8].id, type: 'imports' as const, weight: 1 })
    const deepDag = layoutCanvasGraph(chain, chainEdges)
    expect(deepDag.edges.some(e => e.path.includes(' Q '))).toBe(true)

    // Tied barycenter tiebreakers: equal barycenter broken by attention, then by node ID.
    const rootT = mkNode('mod:root.ts', 0.5)
    const tieHi = mkNode('mod:tie-hi.ts', 0.8)
    const tieA = mkNode('mod:tie-a.ts', 0.2)
    const tieB = mkNode('mod:tie-b.ts', 0.2)
    const tieDag = layoutCanvasGraph(
      [rootT, tieB, tieA, tieHi],
      [
        { from: rootT.id, to: tieB.id, type: 'calls', weight: 1 },
        { from: rootT.id, to: tieA.id, type: 'calls', weight: 1 },
        { from: rootT.id, to: tieHi.id, type: 'calls', weight: 1 },
      ],
    )
    expect(tieDag.nodes.filter(n => n.layer === 1).map(n => n.node.id)).toEqual([tieHi.id, tieA.id, tieB.id])
  })

  it('renders semantic-zoom DAG, pan/zoom viewport, focus steering, breadcrumbs, heatmap, and working-set actions', async () => {
    const snap = makeSnapshot()
    let failFirst = true
    const actions: CanvasTabActions = {
      loadSnapshot: vi.fn(() => {
        if (failFirst) {
          failFirst = false
          return Promise.reject(new Error('network down'))
        }
        return Promise.resolve(snap)
      }),
      inspectNode: vi.fn((nodeId: string) => Promise.resolve({
        node: brandString<CanvasNodeId>(nodeId),
        resolvedLevel: 'module' as const,
        text: `# preview ${nodeId}`,
        estimatedTokens: 42,
        pinned: nodeId === 'blk:pkgB',
        memberCount: nodeId === 'blk:pkgB' ? 0 : 2,
        ...(nodeId === 'blk:pkgA'
          ? {
            checks: [{ argv: ['pnpm', 'run', 'test'], cwd: 'pkgA', source: 'pkgA/package.json' }],
            checkIssues: ['Conflicting lockfiles'],
          }
          : {}),
      })),
      focusNode: vi.fn(() => Promise.resolve(snap)),
      unfoldNode: vi.fn(() => Promise.resolve(snap)),
      foldNode: vi.fn(() => Promise.resolve(snap)),
      setPinned: vi.fn(() => Promise.resolve(snap)),
      addNote: vi.fn(() => Promise.resolve(snap)),
      refreshIndex: vi.fn(() => Promise.resolve(snap)),
    }

    render(<CanvasTab t={testT} actions={actions} initialNodeId="blk:pkgA" />)
    expect(screen.getByText('Loading code canvas…')).toBeTruthy()

    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: network down')).toBeTruthy()
    })
    fireEvent.click(screen.getByText('Retry'))

    await waitFor(() => {
      expect(screen.getByText('Index v3')).toBeTruthy()
      expect(screen.getByText('# preview blk:pkgA')).toBeTruthy()
      expect(screen.getByText('Verification checks (1)')).toBeTruthy()
      expect(screen.getByText('pnpm run test')).toBeTruthy()
      expect(screen.getByText('Conflicting lockfiles')).toBeTruthy()
      expect(screen.getByText('Heat 85%')).toBeTruthy()
      expect(screen.getByText('calls×3')).toBeTruthy()
    })

    // Focus steering form: empty ignored, valid query calls `focusNode`.
    const focusInput = screen.getByPlaceholderText('Focus symbol, path, or concept to steer attention…')
    fireEvent.submit(focusInput.closest('form') as HTMLFormElement)
    expect(actions.focusNode).not.toHaveBeenCalled()
    fireEvent.change(focusInput, { target: { value: 'verifyToken' } })
    fireEvent.submit(focusInput.closest('form') as HTMLFormElement)
    await waitFor(() => {
      expect(actions.focusNode).toHaveBeenCalledWith('verifyToken', undefined)
    })

    // Zoom toolbar (`+`, `−`, `Reset view`) + wheel zoom (`deltaY < 0` and `deltaY > 0`) + pointer drag pan!
    fireEvent.click(screen.getByLabelText('Zoom in'))
    fireEvent.click(screen.getByLabelText('Zoom out'))
    fireEvent.click(screen.getByText('Reset view'))

    const svgEl = screen.getByRole('img', { name: 'Multi-resolution dependency graph' })
    const viewportEl = svgEl.parentElement as HTMLDivElement
    fireEvent.wheel(viewportEl, { deltaY: -100 })
    fireEvent.wheel(viewportEl, { deltaY: 100 })
    // Pointer move before pointer down is a safe no-op.
    fireEvent.pointerMove(viewportEl, { clientX: 20, clientY: 20 })
    // Pointer down on a button inside header is ignored; pointer down on viewport pans!
    const btn = screen.getByText('Reset view')
    fireEvent.pointerDown(btn, { clientX: 0, clientY: 0 })
    fireEvent.pointerDown(viewportEl, { clientX: 10, clientY: 10 })
    fireEvent.pointerMove(viewportEl, { clientX: 35, clientY: 25 })
    fireEvent.pointerUp(viewportEl)
    // Also exercise `setPointerCapture` / `hasPointerCapture` / `releasePointerCapture` when supported by host browser!
    const releaseSpy = vi.fn()
    Object.assign(viewportEl, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => true,
      releasePointerCapture: releaseSpy,
    })
    fireEvent.pointerDown(viewportEl, { clientX: 10, clientY: 10, pointerId: 7 })
    fireEvent.pointerUp(viewportEl, { pointerId: 7 })
    expect(releaseSpy).toHaveBeenCalledWith(7)

    // Verify `Stale` badges render on both stale DAG node (`pkgB`) and hash-drifted note (`seq: 2`)!
    expect(screen.getAllByText('Stale').length).toBeGreaterThanOrEqual(2)

    // Node click (`pkgB` -> pinned leaf detail with `memberCount: 0` hides `Drill down` button!), leaf vs container double-click.
    const pkgBLabel = screen.getAllByText('pkgB').find(el => el.tagName.toLowerCase() === 'text') as HTMLElement
    fireEvent.click(pkgBLabel)
    await waitFor(() => {
      expect(screen.getByText('# preview blk:pkgB')).toBeTruthy()
    })
    expect(screen.queryByText('Drill down')).toBeNull()
    fireEvent.doubleClick(pkgBLabel) // leaf -> does not change scope

    // Detail pane pin toggle + Drill down button, `Drill (2)` badge click, `Up one level`, and `System` breadcrumb!
    fireEvent.click(screen.getAllByText('Unpin')[1]) // detail pane unpin on `blk:pkgB`
    fireEvent.click(screen.getByText('Drill (2)'))
    await waitFor(() => {
      expect(actions.loadSnapshot).toHaveBeenCalledWith('blk:pkgA')
    })

    const containerNodeText = screen.getByText(/pkgA_very_long_displa/u)
    fireEvent.doubleClick(containerNodeText)
    // Also inspect unpinned node (`blk:pkgA`) so detail pane renders `Pin` button (`detail.pinned === false`)!
    fireEvent.click(containerNodeText)
    await waitFor(() => {
      expect(screen.getByText('# preview blk:pkgA')).toBeTruthy()
    })
    fireEvent.click(screen.getByText('Drill down'))
    fireEvent.click(screen.getByText('Up one level'))
    fireEvent.click(screen.getByText('System'))

    // Fullscreen toggle, refresh, working-set Inspect/Unfold/Pin/Fold, and note submission!
    fireEvent.click(screen.getByText('Fullscreen'))
    expect(screen.getByText('Exit fullscreen')).toBeTruthy()
    fireEvent.click(screen.getByText('Exit fullscreen'))

    fireEvent.click(screen.getByText('Refresh index'))
    fireEvent.click(screen.getAllByText('Inspect')[0])
    fireEvent.click(screen.getAllByText('Unfold')[0])
    fireEvent.click(screen.getAllByText('Pin')[0])
    fireEvent.click(screen.getAllByText('Fold')[0])

    const noteInput = screen.getByPlaceholderText('Add a durable hash-anchored note…')
    fireEvent.submit(noteInput.closest('form') as HTMLFormElement)
    expect(actions.addNote).not.toHaveBeenCalled()
    fireEvent.change(noteInput, { target: { value: 'human finding' } })
    fireEvent.submit(noteInput.closest('form') as HTMLFormElement)
    await waitFor(() => {
      expect(actions.addNote).toHaveBeenCalled()
    })

    // Error paths (both Error and non-Error).
    vi.mocked(actions.refreshIndex).mockRejectedValueOnce('refresh boom')
    fireEvent.click(screen.getByText('Refresh index'))
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: refresh boom')).toBeTruthy()
    })
    vi.mocked(actions.refreshIndex).mockRejectedValueOnce(new Error('refresh err'))
    fireEvent.click(screen.getByText('Refresh index'))
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: refresh err')).toBeTruthy()
    })
    vi.mocked(actions.inspectNode).mockRejectedValueOnce(new Error('inspect boom'))
    fireEvent.click(screen.getAllByText('Inspect')[0])
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: inspect boom')).toBeTruthy()
    })
    vi.mocked(actions.inspectNode).mockRejectedValueOnce('inspect string')
    fireEvent.click(screen.getAllByText('Inspect')[0])
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: inspect string')).toBeTruthy()
    })

    // Non-Error initial load failure.
    cleanup()
    const rawFailLoad = vi.fn<() => Promise<CanvasPanelSnapshot>>().mockRejectedValueOnce('raw load failure')
    render(<CanvasTab t={testT} actions={{ ...actions, loadSnapshot: rawFailLoad }} />)
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: raw load failure')).toBeTruthy()
    })

    // Fallback to `snapshot.blocks` when `snapshot.nodes` is empty + `attention === undefined` + checks/checkIssues!
    cleanup()
    const { attention: _omitAttn, ...viewNoAttn } = snap.view
    const fallbackBlocksSnap = makeSnapshot({
      nodes: [],
      edges: [],
      breadcrumbs: [],
      blocks: [
        {
          ...snap.blocks[0],
          checks: [{ argv: ['pnpm', 'run', 'test'], cwd: 'pkgA', source: 'pkgA/package.json' }],
        },
        {
          ...snap.blocks[1],
          stale: false,
          checkIssues: ['Ambiguous package manager'],
        },
      ],
      view: viewNoAttn,
    })
    render(<CanvasTab t={testT} actions={{ ...actions, loadSnapshot: () => Promise.resolve(fallbackBlocksSnap) }} />)
    await waitFor(() => {
      expect(screen.getByText('pkgA')).toBeTruthy()
      expect(screen.getByText('1 checks')).toBeTruthy()
      expect(screen.getByText('1 check issues')).toBeTruthy()
    })

    // `snapshot.nodes.length > 0` with `attention === undefined` and unpinned+unfocused node (`strokeWidth = 1`)!
    cleanup()
    const nodesNoAttnSnap = makeSnapshot({
      nodes: snap.nodes.map(n => ({ ...n, pinned: false, focused: false })),
      view: viewNoAttn,
    })
    render(<CanvasTab t={testT} actions={{ ...actions, loadSnapshot: () => Promise.resolve(nodesNoAttnSnap) }} />)
    await waitFor(() => {
      expect(screen.getByText('Index v3')).toBeTruthy()
    })

    // Empty snapshot renders empty notices (and omits `staleNoteSeqs` to exercise default `?? []`).
    cleanup()
    const { staleNoteSeqs: _omitStaleSeqs, ...emptySnap } = makeSnapshot({
      nodes: [],
      edges: [],
      blocks: [],
      breadcrumbs: [],
      view: { indexVersion: 1, budgetTokens: 8000, usedTokens: 0, entries: {}, focus: [], notes: [] },
    })
    render(<CanvasTab t={testT} actions={{ ...actions, loadSnapshot: () => Promise.resolve(emptySnap) }} />)
    await waitFor(() => {
      expect(screen.getByText('No indexed code nodes in this scope yet.')).toBeTruthy()
      expect(screen.getByText('No opened nodes')).toBeTruthy()
    })
  })

  it('mounts and disposes cleanly via mountCanvasPanel and client apply()', async () => {
    const snap = makeSnapshot()
    const disposeRemote = vi.fn(() => Promise.resolve())
    const disposeDict = vi.fn()
    const disposeTab = vi.fn()
    const disposeSlot = vi.fn()

    let registeredSlotComponent: ((props: Record<string, unknown>) => unknown) | undefined
    let registeredInject: ((sid: SessionId) => { actions: (addr: string) => CanvasTabActions | undefined }) | undefined

    const ok = <T,>(value: T): Promise<RemoteResult<T>> => Promise.resolve({ ok: true as const, value })
    const mockRemoteProxy = {
      getSnapshot: vi.fn<() => Promise<RemoteResult<CanvasPanelSnapshot>>>(() => ok(snap)),
      inspectNode: vi.fn(() => ok({
        node: brandString<CanvasNodeId>('blk:pkgA'),
        resolvedLevel: 'block' as const,
        text: 'ok',
        estimatedTokens: 10,
        pinned: false,
        memberCount: 2,
      })),
      focusNode: vi.fn(() => ok(snap)),
      unfoldNode: vi.fn(() => ok(snap)),
      foldNode: vi.fn(() => ok(snap)),
      setPinned: vi.fn(() => ok(snap)),
      addNote: vi.fn(() => ok(snap)),
      refreshIndex: vi.fn(() => ok(snap)),
    }

    const ctx = new Context()
    const fakeRemote = {
      $mount: vi.fn(() => Promise.resolve(disposeRemote)),
      canvasPanel: mockRemoteProxy as typeof mockRemoteProxy | undefined,
    }
    ctx.provide('remote', fakeRemote as Partial<Context['remote']> as Context['remote'])
    ctx.provide('locale', {
      register: vi.fn(() => disposeDict),
      bind: vi.fn(() => testT),
    } as Partial<Context['locale']> as Context['locale'])
    ctx.provide('sidebarRightTabs', {
      register: vi.fn(() => disposeTab),
    } as Partial<Context['sidebarRightTabs']> as Context['sidebarRightTabs'])
    ctx.provide('slots', {
      inject: vi.fn((_name: string, fn: () => () => void) => fn()),
      register: vi.fn((opts: { inject: typeof registeredInject }, comp: typeof registeredSlotComponent) => {
        registeredInject = opts.inject
        registeredSlotComponent = comp
        return disposeSlot
      }),
    } as never)

    const dispose = await applyClientCanvas(ctx)
    if (registeredInject === undefined || registeredSlotComponent === undefined) {
      throw new Error('Expected slot registration')
    }

    const sid = brandString<SessionId>('s-mount')
    const injected = registeredInject(sid)
    expect(injected.actions('invalid://addr')).toBeUndefined()
    const actions = injected.actions(canvasAddress(sid))
    if (actions === undefined) {
      throw new Error('Expected valid canvas actions')
    }
    await actions.loadSnapshot('blk:pkgA')
    await actions.inspectNode('blk:pkgA')
    await actions.focusNode('verifyToken', 'blk:pkgA')
    await actions.unfoldNode('blk:pkgA', 'block', 'blk:pkgA')
    await actions.foldNode('blk:pkgA', undefined, 'blk:pkgA')
    await actions.setPinned('blk:pkgA', true, 'blk:pkgA')
    await actions.addNote('hi', 'blk:pkgA', 'blk:pkgA')
    await actions.refreshIndex('blk:pkgA')

    mockRemoteProxy.getSnapshot.mockResolvedValueOnce({
      ok: false,
      error: new Error('host unavailable') as RemoteFailure,
    })
    await expect(actions.loadSnapshot()).rejects.toThrow('host unavailable')

    const validEl = registeredSlotComponent({
      useTabInfo: () => ({
        tab: {
          contentId: canvasAddress(sid),
          navigation: { params: { nodeId: 'blk:pkgA' } },
        },
      }),
      useProjection: () => snap.view,
      actions: injected.actions,
    })
    expect(validEl).toBeTruthy()

    const validNoParamsEl = registeredSlotComponent({
      useTabInfo: () => ({
        tab: {
          contentId: canvasAddress(sid),
          navigation: { params: undefined },
        },
      }),
      useProjection: () => undefined,
      actions: injected.actions,
    })
    expect(validNoParamsEl).toBeTruthy()

    const nullEl = registeredSlotComponent({
      useTabInfo: () => ({
        tab: {
          contentId: 'invalid://x',
          navigation: { params: undefined },
        },
      }),
      useProjection: () => null,
      actions: injected.actions,
    })
    expect(nullEl).toBeNull()

    fakeRemote.canvasPanel = undefined
    expect(injected.actions(canvasAddress(sid))).toBeUndefined()

    await dispose()
    await dispose()
    expect(disposeSlot).toHaveBeenCalledTimes(1)
    expect(disposeTab).toHaveBeenCalledTimes(1)
    expect(disposeDict).toHaveBeenCalledTimes(1)
    expect(disposeRemote).toHaveBeenCalledTimes(1)

    // Failure during post-`$mount` registration rolls back already completed disposers and `$mount`.
    const rollbackRemote = vi.fn(() => Promise.resolve())
    const rollbackDict = vi.fn()
    const rollbackTab = vi.fn()
    const badCtx = new Context()
    badCtx.provide('remote', {
      $mount: vi.fn(() => Promise.resolve(rollbackRemote)),
    } as Partial<Context['remote']> as Context['remote'])
    badCtx.provide('locale', {
      register: vi.fn(() => rollbackDict),
      bind: vi.fn(() => testT),
    } as Partial<Context['locale']> as Context['locale'])
    badCtx.provide('sidebarRightTabs', {
      register: vi.fn(() => rollbackTab),
    } as Partial<Context['sidebarRightTabs']> as Context['sidebarRightTabs'])
    badCtx.provide('slots', {
      inject: vi.fn(() => { throw new Error('slot inject boom') }),
      register: vi.fn(),
    } as never)
    await expect(applyClientCanvas(badCtx)).rejects.toThrow('slot inject boom')
    expect(rollbackTab).toHaveBeenCalledTimes(1)
    expect(rollbackDict).toHaveBeenCalledTimes(1)
    expect(rollbackRemote).toHaveBeenCalledTimes(1)
  })

  it('reacts immediately to live canvasView projection updates and refreshes snapshot in background', async () => {
    const snap = makeSnapshot()
    const updatedSnap = makeSnapshot({
      indexVersion: 4,
      view: { ...snap.view, usedTokens: 920 },
    })
    const loadSnapshot = vi.fn()
      .mockResolvedValueOnce(snap)
      .mockResolvedValueOnce(updatedSnap)
      .mockRejectedValueOnce(new Error('live refresh failed'))
      .mockRejectedValueOnce('string live error')
    const actions: CanvasTabActions = {
      loadSnapshot,
      inspectNode: vi.fn(() => Promise.resolve({
        node: brandString<CanvasNodeId>('blk:pkgA'),
        resolvedLevel: 'block' as const,
        text: 'ok',
        estimatedTokens: 10,
        pinned: false,
        memberCount: 2,
      })),
      focusNode: vi.fn(() => Promise.resolve(snap)),
      unfoldNode: vi.fn(() => Promise.resolve(snap)),
      foldNode: vi.fn(() => Promise.resolve(snap)),
      setPinned: vi.fn(() => Promise.resolve(snap)),
      addNote: vi.fn(() => Promise.resolve(snap)),
      refreshIndex: vi.fn(() => Promise.resolve(snap)),
    }

    const { rerender, unmount } = render(<CanvasTab t={testT} actions={actions} liveView={snap.view} />)
    await waitFor(() => {
      expect(screen.getByText(testT('header.budget', { used: '450', budget: '8000' }))).toBeTruthy()
    })
    expect(loadSnapshot).toHaveBeenCalledTimes(1)

    rerender(<CanvasTab t={testT} actions={actions} liveView={null} />)
    expect(loadSnapshot).toHaveBeenCalledTimes(1)

    const liveView2 = { ...snap.view, usedTokens: 920 }
    rerender(<CanvasTab t={testT} actions={actions} liveView={liveView2} />)
    await waitFor(() => {
      expect(screen.getByText(testT('header.budget', { used: '920', budget: '8000' }))).toBeTruthy()
      expect(screen.getByText(testT('header.version', { version: '4' }))).toBeTruthy()
    })
    expect(loadSnapshot).toHaveBeenCalledTimes(2)

    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 930 }} />)
    await waitFor(() => {
      expect(screen.getByText(testT('state.error', { message: 'live refresh failed' }))).toBeTruthy()
    })
    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 940 }} />)
    await waitFor(() => {
      expect(screen.getByText(testT('state.error', { message: 'string live error' }))).toBeTruthy()
    })

    let resolveLate: ((v: CanvasPanelSnapshot) => void) | undefined
    loadSnapshot.mockReturnValueOnce(new Promise<CanvasPanelSnapshot>((resolve) => { resolveLate = resolve }))
    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 950 }} />)
    unmount()
    resolveLate?.(updatedSnap)
    await Promise.resolve()

    let rejectLate: ((e: unknown) => void) | undefined
    loadSnapshot.mockReturnValueOnce(Promise.resolve(snap))
    loadSnapshot.mockReturnValueOnce(new Promise<CanvasPanelSnapshot>((_res, rej) => { rejectLate = rej }))
    const view2 = render(<CanvasTab t={testT} actions={actions} liveView={snap.view} />)
    await waitFor(() => {
      expect(screen.getByText(testT('header.budget', { used: '450', budget: '8000' }))).toBeTruthy()
    })
    view2.rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 960 }} />)
    view2.unmount()
    rejectLate?.(new Error('ignored after unmount'))
    await Promise.resolve()
  })

  it('skips redundant loadSnapshot on attention-only updates, enforces 4px pointer threshold, and supports card keyboard navigation', async () => {
    const base = makeSnapshot()
    const snap = makeSnapshot({
      view: {
        ...base.view,
        entries: {
          [brandString<CanvasNodeId>('mod:pkgA/a.ts')]: base.view.entries[brandString<CanvasNodeId>('mod:pkgA/a.ts')],
        },
      },
      nodes: [
        {
          id: brandString<CanvasNodeId>('blk:pkgA'),
          name: 'pkgA',
          kind: 'block',
          level: 1,
          summary: 'A',
          memberCount: 2,
          attention: 0.82,
          stale: false,
          pinned: false,
          focused: true,
        },
        {
          id: brandString<CanvasNodeId>('blk:pkgB'),
          name: 'pkgB',
          kind: 'block',
          level: 1,
          summary: 'B',
          memberCount: 0,
          attention: 0,
          stale: false,
          pinned: false,
          focused: false,
        },
      ],
    })
    const loadSnapshot = vi.fn(() => Promise.resolve(snap))
    const inspectNode = vi.fn(() => Promise.resolve({
      node: brandString<CanvasNodeId>('blk:pkgA'),
      resolvedLevel: 'block' as const,
      text: 'inspected card',
      estimatedTokens: 10,
      pinned: false,
      memberCount: 2,
    }))
    const actions: CanvasTabActions = {
      loadSnapshot,
      inspectNode,
      focusNode: vi.fn(() => Promise.resolve(snap)),
      unfoldNode: vi.fn(() => Promise.resolve(snap)),
      foldNode: vi.fn(() => Promise.resolve(snap)),
      setPinned: vi.fn(() => Promise.resolve(snap)),
      addNote: vi.fn(() => Promise.resolve(snap)),
      refreshIndex: vi.fn(() => Promise.resolve(snap)),
    }

    const captureSpy = vi.spyOn(HTMLElement.prototype, 'setPointerCapture')
    const { container, rerender } = render(<CanvasTab t={testT} actions={actions} liveView={snap.view} />)
    await waitFor(() => {
      expect(container.querySelector('svg g[aria-label="pkgA"]')).toBeTruthy()
    })
    expect(loadSnapshot).toHaveBeenCalledTimes(1)

    // Attention-only liveView update patches nodes in-place without calling `loadSnapshot` again.
    rerender(
      <CanvasTab
        t={testT}
        actions={actions}
        liveView={{
          ...snap.view,
          attention: { ...snap.view.attention, 'blk:pkgB': 0.77 },
        }}
      />,
    )
    await waitFor(() => {
      expect(screen.getAllByText(testT('badge.attention', { pct: '77' })).length).toBeGreaterThanOrEqual(1)
    })
    expect(loadSnapshot).toHaveBeenCalledTimes(1)

    // Pointer threshold: non-primary click and <4px move skip capture; >=4px drag captures and continues panning.
    const viewport = container.querySelector('svg')?.parentElement as HTMLDivElement
    fireEvent.pointerDown(viewport, { button: 2, clientX: 10, clientY: 10, pointerId: 1 })
    fireEvent.pointerDown(viewport, { button: 0, clientX: 50, clientY: 50, pointerId: 3 })
    fireEvent.pointerMove(viewport, { clientX: 52, clientY: 51, pointerId: 3 })
    expect(captureSpy).not.toHaveBeenCalled()
    fireEvent.pointerMove(viewport, { clientX: 62, clientY: 60, pointerId: 3 })
    expect(captureSpy).toHaveBeenCalledWith(3)
    fireEvent.pointerMove(viewport, { clientX: 68, clientY: 66, pointerId: 3 })
    fireEvent.pointerUp(viewport, { pointerId: 3 })
    captureSpy.mockRestore()

    // Keyboard navigation on `<g role="button">`: Enter, Space, Shift+Enter (leaf no-op & branch drill), Escape.
    const cardA = container.querySelector('svg g[aria-label="pkgA"]') as SVGGElement
    const cardB = container.querySelector('svg g[aria-label="pkgB"]') as SVGGElement
    fireEvent.keyDown(cardA, { key: 'Escape' })
    fireEvent.keyDown(cardA, { key: 'Enter' })
    fireEvent.keyDown(cardA, { key: ' ' })
    await waitFor(() => {
      expect(inspectNode).toHaveBeenCalledTimes(2)
    })
    fireEvent.keyDown(cardB, { key: 'Enter', shiftKey: true })
    expect(loadSnapshot).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(cardA, { key: 'Enter', shiftKey: true })
    await waitFor(() => {
      expect(loadSnapshot).toHaveBeenCalledTimes(2)
    })
  })
})
