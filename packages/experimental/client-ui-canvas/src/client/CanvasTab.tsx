/**
 * Interactive multi-resolution code canvas right-sidebar tab component.
 * Displays L0/L1 block topology SVG, live focus/LOD/pin badges, working-set controls
 * (unfold, fold, pin/unpin, inspect), node detail preview, trajectory summary, and
 * human-authored investigation notes.
 *
 * @module @deepseek-ai/dsh-client-ui-canvas/client/CanvasTab
 */

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { CanvasUnfoldLevel, CanvasViewState } from '@deepseek-ai/dsh-canvas/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { CanvasPanelBlockSummary, CanvasPanelNodeDetail, CanvasPanelSnapshot } from '../types.ts'
import type { NS } from './locales.ts'
import styles from './CanvasTab.module.css'

/** Host-backed RPC operations injected into {@link CanvasTab}. */
export interface CanvasTabActions {
  /** Load the latest panel snapshot for the tab's Session. */
  readonly loadSnapshot: () => Promise<CanvasPanelSnapshot>
  /** Preview one node's representation without modifying `canvasView`. */
  readonly inspectNode: (nodeId: string, level?: CanvasUnfoldLevel) => Promise<CanvasPanelNodeDetail>
  /** Unfold a node into `canvasView` on behalf of the user. */
  readonly unfoldNode: (nodeId: string, level?: CanvasUnfoldLevel) => Promise<CanvasPanelSnapshot>
  /** Fold a node back to a coarser level or the system map. */
  readonly foldNode: (nodeId: string, to?: CanvasUnfoldLevel) => Promise<CanvasPanelSnapshot>
  /** Pin or unpin an opened node against soft budget eviction. */
  readonly setPinned: (nodeId: string, pinned: boolean) => Promise<CanvasPanelSnapshot>
  /** Append a durable human-authored note. */
  readonly addNote: (text: string, nodeId?: string) => Promise<CanvasPanelSnapshot>
  /** Re-index the active workspace and return the updated snapshot. */
  readonly refreshIndex: () => Promise<CanvasPanelSnapshot>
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

interface BlockLayoutItem {
  readonly block: CanvasPanelBlockSummary
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function layoutBlocks(blocks: readonly CanvasPanelBlockSummary[]): {
  readonly items: readonly BlockLayoutItem[]
  readonly byId: ReadonlyMap<string, BlockLayoutItem>
  readonly width: number
  readonly height: number
} {
  const cols = Math.max(1, Math.min(3, blocks.length))
  const cardW = 190
  const cardH = 54
  const gapX = 24
  const gapY = 20
  const pad = 14
  const items: BlockLayoutItem[] = []
  const byId = new Map<string, BlockLayoutItem>()

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i] as CanvasPanelBlockSummary
    const col = i % cols
    const row = Math.floor(i / cols)
    const item: BlockLayoutItem = {
      block,
      x: pad + col * (cardW + gapX),
      y: pad + row * (cardH + gapY),
      width: cardW,
      height: cardH,
    }
    items.push(item)
    byId.set(block.id, item)
  }

  const rows = Math.max(1, Math.ceil(blocks.length / cols))
  return {
    items,
    byId,
    width: pad * 2 + cols * cardW + Math.max(0, cols - 1) * gapX,
    height: pad * 2 + rows * cardH + Math.max(0, rows - 1) * gapY,
  }
}

/**
 * Interactive multi-resolution code canvas panel rendered inside the right sidebar or fullscreen.
 * @param props - translator, host actions, and optional initial node focus.
 * @returns rendered panel element.
 */
export function CanvasTab({ t, actions, liveView, initialNodeId }: CanvasTabProps) {
  const [snapshot, setSnapshot] = useState<CanvasPanelSnapshot | null>(null)
  const [detail, setDetail] = useState<CanvasPanelNodeDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const prevLiveViewRef = useRef<CanvasViewState | null | undefined>(liveView)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const next = await actions.loadSnapshot()
      setSnapshot(next)
      if (initialNodeId !== undefined && initialNodeId.length > 0) {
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
    void load()
  }, [load])

  useEffect(() => {
    if (prevLiveViewRef.current === liveView) return
    prevLiveViewRef.current = liveView
    if (liveView === undefined || liveView === null) return
    let active = true
    void actions.loadSnapshot().then((next) => {
      if (active) setSnapshot(next)
    }, (err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err))
    })
    return () => {
      active = false
    }
  }, [actions, liveView])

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

  const handleSubmitNote = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = noteDraft.trim()
    if (trimmed.length === 0) return
    setNoteDraft('')
    void runMutation(() => actions.addNote(trimmed, detail?.node))
  }, [actions, detail?.node, noteDraft, runMutation])

  const rootClass = fullscreen ? `${styles.root} ${styles.fullscreen}` : styles.root

  if (loading && snapshot === null) {
    return (
      <div className={rootClass}>
        <div className={styles.notice}>{t('state.loading')}</div>
      </div>
    )
  }

  if (snapshot === null) {
    return (
      <div className={rootClass}>
        <div className={styles.notice}>
          <span>{t('state.error', { message: error })}</span>
          <button type="button" className={styles.button} onClick={() => { void load() }}>
            {t('state.retry')}
          </button>
        </div>
      </div>
    )
  }

  const activeView = liveView ?? snapshot.view
  const entries = Object.values(activeView.entries).sort(
    (a, b) => b.lastAccessStep - a.lastAccessStep || a.node.localeCompare(b.node),
  )
  const graph = layoutBlocks(snapshot.blocks)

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
          <button
            type="button"
            className={styles.button}
            onClick={() => { void runMutation(() => actions.refreshIndex()) }}
          >
            {t('header.refresh')}
          </button>
          <button
            type="button"
            className={styles.button}
            onClick={() => { setFullscreen(prev => !prev) }}
          >
            {fullscreen ? t('header.exitFullscreen') : t('header.fullscreen')}
          </button>
        </div>
      </div>

      {error.length > 0 && (
        <div className={styles.notice}>{t('state.error', { message: error })}</div>
      )}

      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('section.blocks')}</h3>
        {snapshot.blocks.length === 0 ? (
          <div className={styles.notice}>{t('state.empty')}</div>
        ) : (
          <svg
            className={styles.graphSvg}
            viewBox={`0 0 ${String(graph.width)} ${String(graph.height)}`}
            role="img"
            aria-label={t('section.blocks')}
          >
            {graph.items.flatMap(source =>
              source.block.dependsOn.map((depId) => {
                const target = graph.byId.get(depId)
                if (target === undefined) return null
                return (
                  <line
                    key={`${source.block.id}->${depId}`}
                    x1={source.x + source.width / 2}
                    y1={source.y + source.height}
                    x2={target.x + target.width / 2}
                    y2={target.y}
                    stroke="currentColor"
                    strokeOpacity={0.35}
                    strokeWidth={1.25}
                  />
                )
              }),
            )}
            {graph.items.map(({ block, x, y, width, height }) => (
              <g
                key={block.id}
                transform={`translate(${String(x)}, ${String(y)})`}
                onClick={() => { void handleInspect(block.id) }}
                style={{ cursor: 'pointer' }}
              >
                <rect
                  width={width}
                  height={height}
                  rx={8}
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity={block.focused ? 0.9 : 0.35}
                  strokeWidth={block.focused ? 2 : 1}
                />
                <text x={10} y={20} fill="currentColor" fontSize={12} fontWeight={500}>
                  {block.name}
                </text>
                <text x={10} y={38} fill="currentColor" fillOpacity={0.7} fontSize={11}>
                  {block.id}
                </text>
              </g>
            ))}
          </svg>
        )}
      </div>

      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>{t('section.workingSet', { count: String(entries.length) })}</h3>
        {entries.length === 0 ? (
          <div className={styles.notice}>{t('section.workingSetEmpty')}</div>
        ) : (
          <ul className={styles.list}>
            {entries.map(entry => (
              <li key={entry.node} className={styles.row}>
                <div className={styles.rowText}>
                  <span>{entry.node}</span>
                  {' '}
                  <span className={styles.badge}>{entry.level}</span>
                  {entry.pinned && (
                    <>
                      {' '}
                      <span className={styles.badge}>{t('badge.pinned')}</span>
                    </>
                  )}
                </div>
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => { void handleInspect(entry.node) }}
                  >
                    {t('action.inspect')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => { void runMutation(() => actions.unfoldNode(entry.node, 'source')) }}
                  >
                    {t('action.unfold')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => { void runMutation(() => actions.setPinned(entry.node, !entry.pinned)) }}
                  >
                    {entry.pinned ? t('action.unpin') : t('action.pin')}
                  </button>
                  <button
                    type="button"
                    className={styles.button}
                    onClick={() => { void runMutation(() => actions.foldNode(entry.node)) }}
                  >
                    {t('action.fold')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {detail !== null && (
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>{t('section.detail')}</h3>
          <pre className={styles.detailPre}>{detail.text}</pre>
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
          <button type="submit" className={styles.button}>
            {t('note.submit')}
          </button>
        </form>
        {activeView.notes.length > 0 && (
          <ul className={styles.list}>
            {activeView.notes.map(note => (
              <li key={String(note.seq)} className={styles.row}>
                <span className={styles.rowText}>{note.text}</span>
                <span className={styles.badge}>{note.author}</span>
              </li>
            ))}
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
