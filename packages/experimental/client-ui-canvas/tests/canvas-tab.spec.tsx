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
import { de, en, es, fr, ja, NS, pt, ru, zh, type CanvasPanelKey } from '../src/client/locales.ts'
import { mountCanvasPanel } from '../src/client/mount.tsx'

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
  const blkA = brandString<CanvasNodeId>('blk:pkgA')
  const blkB = brandString<CanvasNodeId>('blk:pkgB')
  const modA = brandString<CanvasNodeId>('mod:pkgA/a.ts')
  return {
    workspaceRoot: '/repo',
    indexVersion: 3,
    mapText: '<canvas-map v=3></canvas-map>',
    mapTokens: 40,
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
      ],
    },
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

describe('@deepseek-ai/dsh-client-ui-canvas Client UI', () => {
  it('provides complete 8-locale dictionaries and parses canvas tab addresses safely', () => {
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
  })

  it('renders loading, error+retry, empty, and full interactive states in CanvasTab', async () => {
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
        pinned: false,
      })),
      unfoldNode: vi.fn(() => Promise.resolve(snap)),
      foldNode: vi.fn(() => Promise.resolve(snap)),
      setPinned: vi.fn(() => Promise.resolve(snap)),
      addNote: vi.fn(() => Promise.resolve(snap)),
      refreshIndex: vi.fn(() => Promise.resolve(snap)),
    }

    render(<CanvasTab t={testT} actions={actions} initialNodeId="blk:pkgA" />)
    expect(screen.getByText('Loading code canvas…')).toBeTruthy()

    // Error state + retry succeeds.
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: network down')).toBeTruthy()
    })
    fireEvent.click(screen.getByText('Retry'))

    await waitFor(() => {
      expect(screen.getByText('Index v3')).toBeTruthy()
      expect(screen.getByText('# preview blk:pkgA')).toBeTruthy()
    })

    // Click SVG block node, fullscreen toggle, refresh, unfold, pin/unpin, fold, inspect, and note form.
    fireEvent.click(screen.getByText('pkgB'))
    await waitFor(() => {
      expect(screen.getByText('# preview blk:pkgB')).toBeTruthy()
    })

    fireEvent.click(screen.getByText('Fullscreen'))
    expect(screen.getByText('Exit fullscreen')).toBeTruthy()
    fireEvent.click(screen.getByText('Exit fullscreen'))

    fireEvent.click(screen.getByText('Refresh index'))
    fireEvent.click(screen.getAllByText('Inspect')[0])
    fireEvent.click(screen.getAllByText('Unfold')[0])
    fireEvent.click(screen.getByText('Pin'))
    fireEvent.click(screen.getByText('Unpin'))
    fireEvent.click(screen.getAllByText('Fold')[0])

    // Empty note submission is ignored; valid note submits.
    const input = screen.getByPlaceholderText('Add a durable note…')
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    expect(actions.addNote).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'human finding' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    await waitFor(() => {
      expect(actions.addNote).toHaveBeenCalledWith('human finding', 'blk:pkgB')
    })

    // Mutation & inspect error paths render inline notice (both Error and non-Error values).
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

    // Non-Error initial load failure renders inline notice.
    cleanup()
    const rawFailLoad = vi.fn<() => Promise<CanvasPanelSnapshot>>().mockRejectedValueOnce('raw load failure')
    render(
      <CanvasTab
        t={testT}
        actions={{ ...actions, loadSnapshot: rawFailLoad }}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('Failed to load code canvas: raw load failure')).toBeTruthy()
    })

    // Empty snapshot renders empty notices.
    cleanup()
    const emptySnap = makeSnapshot({
      blocks: [],
      view: { indexVersion: 1, budgetTokens: 8000, usedTokens: 0, entries: {}, focus: [], notes: [] },
    })
    render(
      <CanvasTab
        t={testT}
        actions={{ ...actions, loadSnapshot: () => Promise.resolve(emptySnap) }}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText('No indexed code blocks in this workspace yet.')).toBeTruthy()
      expect(screen.getByText('No opened nodes')).toBeTruthy()
    })
  })

  it('mounts and disposes cleanly via mountCanvasPanel', async () => {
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
      })),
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

    const dispose = await mountCanvasPanel(ctx, {} as TypertRemoteContribution)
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
    await actions.loadSnapshot()
    await actions.inspectNode('blk:pkgA')
    await actions.unfoldNode('blk:pkgA', 'block')
    await actions.foldNode('blk:pkgA')
    await actions.setPinned('blk:pkgA', true)
    await actions.addNote('hi', 'blk:pkgA')
    await actions.refreshIndex()

    // Remote failure envelope unwraps into a rejected Error.
    mockRemoteProxy.getSnapshot.mockResolvedValueOnce({
      ok: false,
      error: new Error('host unavailable') as RemoteFailure,
    })
    await expect(actions.loadSnapshot()).rejects.toThrow('host unavailable')

    // Render slot wrapper with valid address (with and without params) and with invalid address.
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

    // Missing proxy returns undefined actions cleanly.
    fakeRemote.canvasPanel = undefined
    expect(injected.actions(canvasAddress(sid))).toBeUndefined()

    // Idempotent disposal.
    await dispose()
    await dispose()
    expect(disposeSlot).toHaveBeenCalledTimes(1)
    expect(disposeTab).toHaveBeenCalledTimes(1)
    expect(disposeDict).toHaveBeenCalledTimes(1)
    expect(disposeRemote).toHaveBeenCalledTimes(1)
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
      })),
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

    // Null liveView transition does not trigger a background fetch.
    rerender(<CanvasTab t={testT} actions={actions} liveView={null} />)
    expect(loadSnapshot).toHaveBeenCalledTimes(1)

    // Live projection update immediately reflects new budget and triggers background snapshot reload.
    const liveView2 = { ...snap.view, usedTokens: 920 }
    rerender(<CanvasTab t={testT} actions={actions} liveView={liveView2} />)
    await waitFor(() => {
      expect(screen.getByText(testT('header.budget', { used: '920', budget: '8000' }))).toBeTruthy()
      expect(screen.getByText(testT('header.version', { version: '4' }))).toBeTruthy()
    })
    expect(loadSnapshot).toHaveBeenCalledTimes(2)

    // Background refresh Error and non-Error rejections surface cleanly without crashing.
    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 930 }} />)
    await waitFor(() => {
      expect(screen.getByText(testT('state.error', { message: 'live refresh failed' }))).toBeTruthy()
    })
    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 940 }} />)
    await waitFor(() => {
      expect(screen.getByText(testT('state.error', { message: 'string live error' }))).toBeTruthy()
    })

    // Unmounting while a live refresh is pending ignores late settlement.
    let resolveLate: ((v: CanvasPanelSnapshot) => void) | undefined
    loadSnapshot.mockReturnValueOnce(new Promise<CanvasPanelSnapshot>((resolve) => { resolveLate = resolve }))
    rerender(<CanvasTab t={testT} actions={actions} liveView={{ ...snap.view, usedTokens: 950 }} />)
    unmount()
    resolveLate?.(updatedSnap)
    await Promise.resolve()

    // Unmounting before a live refresh rejects also ignores late rejection.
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
})
