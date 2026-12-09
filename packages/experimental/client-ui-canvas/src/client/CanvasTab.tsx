/**
 * Interactive semantic-zoom multi-resolution code canvas v2 right-sidebar tab component.
 *
 * Renders a hierarchical directed weighted DAG (`sys:` -> `blk:*` -> `mod:*` -> `sym:*`),
 * ancestor breadcrumbs, pan/zoom viewport controls, real-time Personalized PageRank (PPR)
 * attention heatbars, staleness/pin/focus badges, and bidirectional human co-pilot steering.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/CanvasTab
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import type { CanvasUnfoldLevel, CanvasViewState } from '@deepseek-ai/dsh-canvas/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  CanvasPanelGraphEdge,
  CanvasPanelGraphNode,
  CanvasPanelNodeDetail,
  CanvasPanelSnapshot,
} from '../types.ts'
import { layoutCanvasGraph } from './layout.ts'
import type { NS } from './locales.ts'
import styles from './CanvasTab.module.css'

/** Host-backed RPC operations injected into {@link CanvasTab}. */
export interface CanvasTabActions {
  /** Load the latest panel snapshot for the tab's Session and optional container scope. */
  readonly loadSnapshot: (scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Preview one node's representation without modifying `canvasView`. */
  readonly inspectNode: (nodeId: string, level?: CanvasUnfoldLevel) => Promise<CanvasPanelNodeDetail>
  /** Shift PPR query-conditioned focus on behalf of the human co-pilot. */
  readonly focusNode: (query: string, scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Unfold a node into `canvasView` on behalf of the user. */
  readonly unfoldNode: (nodeId: string, level?: CanvasUnfoldLevel, scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Fold a node back to a coarser level or the system map. */
  readonly foldNode: (nodeId: string, to?: CanvasUnfoldLevel, scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Pin or unpin a node against Epoch coarsening. */
  readonly setPinned: (nodeId: string, pinned: boolean, scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Append a durable hash-anchored human note. */
  readonly addNote: (text: string, nodeId?: string, scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Re-index the active workspace and return the updated snapshot. */
  readonly refreshIndex: (scopeNodeId?: string) => Promise<CanvasPanelSnapshot>
}

/** Props accepted by {@link CanvasTab}. */
export interface CanvasTabProps {
  /** Bound locale translator for the `canvasPanel` namespace. */
  readonly t: TranslateNS<typeof NS>
  /** Host-backed canvas operations. */
  readonly actions: CanvasTabActions
  /** Optional live `canvasView` projection state streamed from the active Session. */
  readonly liveView?: CanvasViewState | null
  /** Optional initial node identifier to inspect on mount. */
  readonly initialNodeId?: string
}

const MIN_SCALE = 0.55
const MAX_SCALE = 2.4

function clampScale(next: number): number {
  return Math.round(Math.min(MAX_SCALE, Math.max(MIN_SCALE, next)) * 100) / 100
}

function truncateChars(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`
}

function fallbackNodesFromBlocks(snapshot: CanvasPanelSnapshot, activeView: CanvasViewState): {
  readonly nodes: readonly CanvasPanelGraphNode[]
  readonly edges: readonly CanvasPanelGraphEdge[]
} {
  const focusSet = new Set(activeView.focus)
  if (snapshot.nodes.length > 0) {
    return {
      nodes: snapshot.nodes.map(n => ({
        ...n,
        pinned: activeView.entries[n.id]?.pinned ?? n.pinned,
        focused: focusSet.has(n.id),
        attention: activeView.attention?.[n.id] ?? n.attention,
      })),
      edges: snapshot.edges,
    }
  }
  const nodes: CanvasPanelGraphNode[] = snapshot.blocks.map(b => ({
    id: b.id,
    name: b.name,
    kind: 'block',
    level: 1,
    summary: b.responsibility,
    memberCount: b.memberCount,
    attention: activeView.attention?.[b.id] ?? 0,
    stale: b.stale,
    pinned: activeView.entries[b.id]?.pinned ?? b.pinned,
    focused: focusSet.has(b.id),
    ...(b.openLevel === undefined ? {} : { openLevel: b.openLevel }),
    ...(b.checks === undefined ? {} : { checks: b.checks }),
    ...(b.checkIssues === undefined ? {} : { checkIssues: b.checkIssues }),
  }))
  const edges: CanvasPanelGraphEdge[] = snapshot.blocks.flatMap(b =>
    b.dependsOn.map(dep => ({ from: b.id, to: dep, type: 'imports' as const, weight: 1 })),
  )
  return { nodes, edges }
}

/**
 * Interactive semantic-zoom multi-resolution code canvas panel rendered inside the right sidebar or fullscreen.
 * @param props - translator, host actions, live projection stream, and optional initial node focus.
 * @returns rendered panel element.
 */
export function CanvasTab({ t, actions, liveView, initialNodeId }: CanvasTabProps) {
  const [snapshot, setSnapshot] = useState<CanvasPanelSnapshot | null>(null)
  const [scopeId, setScopeId] = useState<string | undefined>(undefined)
  const [detail, setDetail] = useState<CanvasPanelNodeDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const [focusDraft, setFocusDraft] = useState('')
  const [noteDraft, setNoteDraft] = useState('')
  const [scale, setScale] = useState(1)
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 })
  const dragOriginRef = useRef<{
    readonly startX: number
    readonly startY: number
    readonly panX: number
    readonly panY: number
    captured: boolean
  } | null>(null)
  const snapshotRef = useRef<CanvasPanelSnapshot | null>(null)
  snapshotRef.current = snapshot
  const prevLiveViewRef = useRef<CanvasViewState | null | undefined>(liveView)

  const load = useCallback(async (nextScope?: string) => {
    setLoading(true)
    setError('')
    try {
      const next = await actions.loadSnapshot(nextScope)
      setSnapshot(next)
      if (nextScope === undefined && initialNodeId !== undefined && initialNodeId.length > 0) {
        const preview = await actions.inspectNode(initialNodeId)
        setDetail(preview)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [actions, initialNodeId])

  useEffect(() => {
    void load(scopeId)
  }, [load, scopeId])

  useEffect(() => {
    if (prevLiveViewRef.current === liveView) return
    prevLiveViewRef.current = liveView
    if (liveView === undefined || liveView === null) return
    const cur = snapshotRef.current
    if (
      cur !== null
      && cur.indexVersion === liveView.indexVersion
      && cur.view.usedTokens === liveView.usedTokens
      && cur.view.notes.length === liveView.notes.length
      && Object.keys(cur.view.entries).length === Object.keys(liveView.entries).length
    ) {
      return
    }
    let active = true
    void actions.loadSnapshot(scopeId).then(
      (next) => { if (active) setSnapshot(next) },
      (err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)) },
    )
    return () => { active = false }
  }, [actions, liveView, scopeId])

  const runMutation = useCallback(async (op: () => Promise<CanvasPanelSnapshot>) => {
    setError('')
    try {
      const next = await op()
      setSnapshot(next)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const handleInspect = useCallback(async (nodeId: string) => {
    setError('')
    try {
      const preview = await actions.inspectNode(nodeId)
      setDetail(preview)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [actions])

  const handleDrillScope = useCallback((targetScopeId: string) => {
    setScale(1)
    setPan({ x: 0, y: 0 })
    setScopeId(targetScopeId === 'sys:' ? undefined : targetScopeId)
  }, [])

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    const delta = event.deltaY < 0 ? 0.15 : -0.15
    setScale(prev => clampScale(prev + delta))
  }, [])

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragOriginRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      panX: pan.x,
      panY: pan.y,
      captured: false,
    }
  }, [pan.x, pan.y])

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current
    if (origin === null) return
    const dx = event.clientX - origin.startX
    const dy = event.clientY - origin.startY
    if (!origin.captured) {
      if (dx * dx + dy * dy < 16) return
      event.currentTarget.setPointerCapture(event.pointerId)
      origin.captured = true
    }
    setPan({
      x: origin.panX + dx,
      y: origin.panY + dy,
    })
  }, [])

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragOriginRef.current = null
  }, [])

  const handleSubmitFocus = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = focusDraft.trim()
    if (trimmed.length === 0) return
    setFocusDraft('')
    void runMutation(() => actions.focusNode(trimmed, scopeId))
  }, [actions, focusDraft, runMutation, scopeId])

  const handleSubmitNote = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = noteDraft.trim()
    if (trimmed.length === 0) return
    setNoteDraft('')
    void runMutation(() => actions.addNote(trimmed, detail?.node, scopeId))
  }, [actions, detail?.node, noteDraft, runMutation, scopeId])

  const activeView = liveView ?? snapshot?.view
  const staleNoteSet = useMemo(() => new Set(snapshot?.staleNoteSeqs ?? []), [snapshot?.staleNoteSeqs])
  const entries = useMemo(() => {
    if (activeView === undefined) return []
    return Object.values(activeView.entries).sort(
      (a, b) => b.lastAccessStep - a.lastAccessStep || a.node.localeCompare(b.node),
    )
  }, [activeView])
  const dag = useMemo(() => {
    if (snapshot === null || activeView === undefined) return layoutCanvasGraph([], [])
    const { nodes: graphNodes, edges: graphEdges } = fallbackNodesFromBlocks(snapshot, activeView)
    return layoutCanvasGraph(graphNodes, graphEdges)
  }, [snapshot, activeView])

  const rootClass = fullscreen ? `${styles.root} ${styles.fullscreen}` : styles.root

  if (loading && snapshot === null) {
    return (
      <div className={rootClass}>
        <div className={styles.notice}>{t('state.loading')}</div>
      </div>
    )
  }

  if (snapshot === null || activeView === undefined) {
    return (
      <div className={rootClass}>
        <div className={styles.notice}>
          <span>{t('state.error', { message: error })}</span>
          <button type="button" className={styles.button} onClick={() => { void load(scopeId) }}>
            {t('state.retry')}
          </button>
        </div>
      </div>
    )
  }

  const crumbs = snapshot.breadcrumbs
  const parentCrumb = crumbs.length >= 2 ? crumbs[crumbs.length - 2] : undefined
  const detailCanDrill = detail !== null && detail.memberCount > 0
  const viewportClass = fullscreen ? `${styles.viewport} ${styles.fullscreenViewport}` : styles.viewport

  return (
    <div className={rootClass}>
      <div className={styles.header}>
        <div className={styles.metaRow}>
          <span className={styles.badge}>{t('header.version', { version: String(snapshot.indexVersion) })}</span>
          <span className={styles.badge}>
            {t('header.budget', {
              used: String(activeView.usedTokens),
              budget: String(activeView.budgetTokens),
            })}
          </span>
        </div>
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={() => { void runMutation(() => actions.refreshIndex(scopeId)) }}>
            {t('header.refresh')}
          </button>
          <button type="button" className={styles.button} onClick={() => { setFullscreen(prev => !prev) }}>
            {fullscreen ? t('header.exitFullscreen') : t('header.fullscreen')}
          </button>
        </div>
      </div>

      <form className={styles.noteForm} onSubmit={handleSubmitFocus}>
        <input
          type="text"
          className={styles.noteInput}
          value={focusDraft}
          placeholder={t('focus.placeholder')}
          aria-label={t('focus.placeholder')}
          onChange={(e) => { setFocusDraft(e.target.value) }}
        />
        <button type="submit" className={styles.button}>{t('focus.submit')}</button>
      </form>

      {error.length > 0 && <div className={styles.notice}>{t('state.error', { message: error })}</div>}

      <div className={styles.section}>
        <div className={styles.sectionHeader}>
          <div className={styles.metaRow}>
            <h3 className={styles.sectionTitle}>{t('section.blocks')}</h3>
            {crumbs.map((crumb, idx) => (
              <span key={crumb.id} className={styles.metaRow}>
                {idx > 0 && <span className={styles.crumbSep}>/</span>}
                <button
                  type="button"
                  className={idx === crumbs.length - 1 ? styles.activeCrumb : styles.button}
                  onClick={() => { handleDrillScope(crumb.id) }}
                >
                  {crumb.kind === 'system' ? t('scope.system') : crumb.name}
                </button>
              </span>
            ))}
          </div>
          <div className={styles.actions}>
            {parentCrumb !== undefined && (
              <button type="button" className={styles.button} onClick={() => { handleDrillScope(parentCrumb.id) }}>
                {t('action.scopeUp')}
              </button>
            )}
            <button type="button" className={styles.button} aria-label={t('zoom.in')} onClick={() => { setScale(prev => clampScale(prev + 0.2)) }}>+</button>
            <button type="button" className={styles.button} aria-label={t('zoom.out')} onClick={() => { setScale(prev => clampScale(prev - 0.2)) }}>−</button>
            <button type="button" className={styles.button} onClick={() => { setScale(1); setPan({ x: 0, y: 0 }) }}>{t('zoom.reset')}</button>
          </div>
        </div>

        {dag.nodes.length === 0 ? (
          <div className={styles.notice}>{t('state.empty')}</div>
        ) : (
          <div
            className={viewportClass}
            onWheel={handleWheel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <svg
              className={styles.graphSvg}
              viewBox={`0 0 ${String(dag.width)} ${String(dag.height)}`}
              role="img"
              aria-label={t('section.blocks')}
            >
              <defs>
                <marker
                  id="canvas-dag-arrow"
                  viewBox="0 0 10 10"
                  refX={9}
                  refY={5}
                  markerWidth={6}
                  markerHeight={6}
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" fillOpacity={0.6} />
                </marker>
              </defs>
              <g transform={`translate(${String(pan.x)}, ${String(pan.y)}) scale(${String(scale)})`}>
                {dag.edges.map(({ key, edge, path, labelX, labelY, strokeWidth, isBackEdge }) => (
                  <g key={key}>
                    <path
                      d={path}
                      fill="none"
                      stroke="currentColor"
                      strokeOpacity={isBackEdge ? 0.28 : 0.45}
                      strokeWidth={strokeWidth}
                      strokeDasharray={isBackEdge ? '4 3' : undefined}
                      markerEnd="url(#canvas-dag-arrow)"
                    />
                    <text
                      x={labelX}
                      y={labelY - 3}
                      textAnchor="middle"
                      fill="currentColor"
                      fillOpacity={0.65}
                      fontSize={9}
                    >
                      {edge.weight > 1 ? `${edge.type}×${String(edge.weight)}` : edge.type}
                    </text>
                  </g>
                ))}
                {dag.nodes.map(({ node, x, y, width, height }) => {
                  const heatPct = Math.round(node.attention * 100)
                  const heatBarWidth = Math.round(Math.max(0, Math.min(1, node.attention)) * (width - 16))
                  const heatColor = 'var(--dsh-accent-warning, #ea580c)'
                  const issueCount = node.checkIssues?.length ?? 0
                  const checkCount = node.checks?.length ?? 0
                  const borderStroke = node.attention >= 0.45 || issueCount > 0
                    ? heatColor
                    : 'currentColor'
                  const borderOpacity = node.focused || node.attention >= 0.45 || issueCount > 0 ? 0.92 : 0.35
                  let topBadge: string
                  if (heatPct > 0) {
                    topBadge = t('badge.attention', { pct: String(heatPct) })
                  } else if (issueCount > 0) {
                    topBadge = t('badge.checkIssues', { count: String(issueCount) })
                  } else if (node.stale) {
                    topBadge = t('badge.stale')
                  } else if (checkCount > 0) {
                    topBadge = t('badge.checks', { count: String(checkCount) })
                  } else {
                    topBadge = node.kind
                  }
                  return (
                    <g
                      key={node.id}
                      role="button"
                      tabIndex={0}
                      aria-label={node.name}
                      transform={`translate(${String(x)}, ${String(y)})`}
                      onClick={() => { void handleInspect(node.id) }}
                      onDoubleClick={() => {
                        if (node.memberCount > 0) handleDrillScope(node.id)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && event.shiftKey) {
                          if (node.memberCount > 0) {
                            event.preventDefault()
                            handleDrillScope(node.id)
                          }
                          return
                        }
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          void handleInspect(node.id)
                        }
                      }}
                      style={{ cursor: 'pointer' }}
                    >
                      <rect
                        width={width}
                        height={height}
                        rx={8}
                        fill={node.attention > 0.05 ? heatColor : 'currentColor'}
                        fillOpacity={node.attention > 0.05 ? Math.min(0.18, node.attention * 0.2) : 0.02}
                        stroke={borderStroke}
                        strokeOpacity={borderOpacity}
                        strokeDasharray={node.stale ? '4 2' : undefined}
                        strokeWidth={node.focused || node.pinned ? 2 : 1}
                      />
                      {heatBarWidth > 0 && (
                        <rect
                          x={8}
                          y={height - 6}
                          width={heatBarWidth}
                          height={3}
                          rx={1.5}
                          fill={heatColor}
                          fillOpacity={0.85}
                        />
                      )}
                      <text x={10} y={19} fill="currentColor" fontSize={12} fontWeight={500}>
                        {truncateChars(node.name, 22)}
                      </text>
                      <text x={width - 10} y={18} textAnchor="end" fill="currentColor" fillOpacity={0.65} fontSize={10}>
                        {topBadge}
                      </text>
                      <text x={10} y={36} fill="currentColor" fillOpacity={0.72} fontSize={10.5}>
                        {truncateChars(node.summary, 30)}
                      </text>
                      <text x={10} y={54} fill="currentColor" fillOpacity={0.58} fontSize={10}>
                        {truncateChars(node.id, 24)}
                      </text>
                      {node.memberCount > 0 && (
                        <text
                          x={width - 10}
                          y={54}
                          textAnchor="end"
                          fill="currentColor"
                          fillOpacity={0.85}
                          fontSize={10}
                          fontWeight={500}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDrillScope(node.id)
                          }}
                        >
                          {t('badge.children', { count: String(node.memberCount) })}
                        </text>
                      )}
                    </g>
                  )
                })}
              </g>
            </svg>
          </div>
        )}
      </div>

      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('section.workingSet', { count: String(entries.length) })}</h3>
        {entries.length === 0 ? (
          <div className={styles.notice}>{t('section.workingSetEmpty')}</div>
        ) : (
          <ul className={styles.list}>
            {entries.map((entry) => {
              const heatScore = activeView.attention?.[entry.node] ?? 0
              return (
                <li key={entry.node} className={styles.row}>
                  <div className={styles.rowText}>
                    <span>{entry.node}</span>
                    {' '}
                    <span className={styles.badge}>{entry.level}</span>
                    {heatScore >= 0.05 && (
                      <>
                        {' '}
                        <span className={styles.heatBadge}>
                          {t('badge.attention', { pct: String(Math.round(heatScore * 100)) })}
                        </span>
                      </>
                    )}
                    {entry.pinned && (
                      <>
                        {' '}
                        <span className={styles.badge}>{t('badge.pinned')}</span>
                      </>
                    )}
                  </div>
                  <div className={styles.actions}>
                    <button type="button" className={styles.button} onClick={() => { void handleInspect(entry.node) }}>
                      {t('action.inspect')}
                    </button>
                    <button type="button" className={styles.button} onClick={() => { void runMutation(() => actions.unfoldNode(entry.node, 'source', scopeId)) }}>
                      {t('action.unfold')}
                    </button>
                    <button type="button" className={styles.button} onClick={() => { void runMutation(() => actions.setPinned(entry.node, !entry.pinned, scopeId)) }}>
                      {entry.pinned ? t('action.unpin') : t('action.pin')}
                    </button>
                    <button type="button" className={styles.button} onClick={() => { void runMutation(() => actions.foldNode(entry.node, undefined, scopeId)) }}>
                      {t('action.fold')}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {detail !== null && (
        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>{t('section.detail')}</h3>
            <div className={styles.actions}>
              <button type="button" className={styles.button} onClick={() => { void runMutation(() => actions.setPinned(detail.node, !detail.pinned, scopeId)) }}>
                {detail.pinned ? t('action.unpin') : t('action.pin')}
              </button>
              {detailCanDrill && (
                <button type="button" className={styles.button} onClick={() => { handleDrillScope(detail.node) }}>
                  {t('action.drillDown')}
                </button>
              )}
            </div>
          </div>
          <pre className={styles.detailPre}>{detail.text}</pre>
          {detail.checks !== undefined && detail.checks.length > 0 && (
            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>{t('section.checks', { count: String(detail.checks.length) })}</h4>
              <ul className={styles.list}>
                {detail.checks.map((chk, idx) => (
                  <li key={`${chk.source}:${chk.cwd}:${String(idx)}`} className={styles.row}>
                    <code className={styles.rowText}>{chk.argv.join(' ')}</code>
                    <span className={styles.badge}>{chk.source}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {detail.checkIssues !== undefined && detail.checkIssues.length > 0 && (
            <div className={styles.metaRow}>
              {detail.checkIssues.map((issue, idx) => (
                <span key={`${String(idx)}:${issue}`} className={styles.staleBadge}>{issue}</span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('section.notes', { count: String(activeView.notes.length) })}</h3>
        <form className={styles.noteForm} onSubmit={handleSubmitNote}>
          <input
            type="text"
            className={styles.noteInput}
            value={noteDraft}
            placeholder={t('note.placeholder')}
            aria-label={t('note.placeholder')}
            onChange={(e) => { setNoteDraft(e.target.value) }}
          />
          <button type="submit" className={styles.button}>{t('note.submit')}</button>
        </form>
        {activeView.notes.length > 0 && (
          <ul className={styles.list}>
            {activeView.notes.map((note) => {
              const isStaleNote = staleNoteSet.has(Number(note.seq))
              return (
                <li key={String(note.seq)} className={styles.row}>
                  <span className={styles.rowText}>
                    {note.node !== undefined && (
                      <>
                        <span className={styles.badge}>{note.node}</span>
                        {' '}
                      </>
                    )}
                    <span>{note.text}</span>
                  </span>
                  <div className={styles.actions}>
                    {isStaleNote && <span className={styles.staleBadge}>{t('badge.stale')}</span>}
                    <span className={styles.badge}>{note.author}</span>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className={styles.metaRow}>
        <span>
          {t('section.trajectory', {
            unfold: String(snapshot.trajectory.unfoldCount),
            fold: String(snapshot.trajectory.foldCount),
            evict: String(snapshot.trajectory.evictCount),
          })}
        </span>
      </div>
    </div>
  )
}
