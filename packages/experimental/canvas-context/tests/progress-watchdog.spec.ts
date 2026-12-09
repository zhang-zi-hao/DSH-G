import { CanvasError } from '@deepseek-ai/dsh-canvas'
import { describe, expect, it, vi } from 'vitest'
import {
  ProgressWatchdog,
  hasSemanticJsonProgress,
  runWithProgressWatchdog,
} from '../src/progress-watchdog.ts'

describe('progress-watchdog', () => {
  it('distinguishes semantic JSON payload progress from outside-string gateway whitespace keepalives', () => {
    const state = { inString: false, escaped: false }
    expect(hasSemanticJsonProgress('   \n\t  ', state)).toBe(false)
    expect(hasSemanticJsonProgress('{"msg":"', state)).toBe(true)
    // Inside JSON string: spaces count as real semantic data
    expect(hasSemanticJsonProgress('   ', state)).toBe(true)
    expect(hasSemanticJsonProgress('\\"quoted\\""}', state)).toBe(true)
    expect(state.inString).toBe(false)
    expect(hasSemanticJsonProgress(' \r\n ', state)).toBe(false)
  })

  it('ignores keepalive heartbeats and aborts when semantic progress stalls', () => {
    vi.useFakeTimers()
    try {
      expect(() => new ProgressWatchdog({ progressTimeoutMs: 0 })).toThrow(CanvasError)

      const watchdog = new ProgressWatchdog({ progressTimeoutMs: 100, label: 'test-op' })
      expect(watchdog.timedOut).toBe(false)
      expect(watchdog.progressCount).toBe(0)
      expect(watchdog.heartbeatCount).toBe(0)

      // Heartbeats / whitespace-only chunks do NOT extend the deadline
      vi.advanceTimersByTime(60)
      expect(watchdog.recordTextChunk('   \n ')).toBe(false)
      expect(watchdog.recordJsonChunk(' \t ')).toBe(false)
      expect(watchdog.heartbeatCount).toBe(2)
      expect(watchdog.signal.aborted).toBe(false)

      // Semantic progress resets the deadline
      expect(watchdog.recordTextChunk('token')).toBe(true)
      expect(watchdog.progressCount).toBe(1)
      vi.advanceTimersByTime(60)
      expect(watchdog.signal.aborted).toBe(false)

      expect(watchdog.recordJsonChunk('{"ok":true}')).toBe(true)
      expect(watchdog.progressCount).toBe(2)

      // Stall past 100ms triggers timeout abort
      vi.advanceTimersByTime(100)
      expect(watchdog.timedOut).toBe(true)
      expect(watchdog.signal.aborted).toBe(true)
      expect(watchdog.signal.reason).toBeInstanceOf(CanvasError)

      // Post-abort recordProgress is a safe no-op
      watchdog.recordProgress()
      expect(watchdog.progressCount).toBe(2)
      watchdog.dispose()
      watchdog.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('forwards parent AbortSignal cancellation and cleans up timers in runWithProgressWatchdog', async () => {
    const preAborted = new AbortController()
    preAborted.abort('already-aborted')
    const w0 = new ProgressWatchdog({ progressTimeoutMs: 500, parentSignal: preAborted.signal })
    expect(w0.signal.aborted).toBe(true)
    expect(w0.signal.reason).toBe('already-aborted')
    w0.dispose()

    const parent = new AbortController()
    const result = await runWithProgressWatchdog(
      { progressTimeoutMs: 5_000, parentSignal: parent.signal, label: 'bg-refresh' },
      async (watchdog) => {
        watchdog.recordProgress()
        return 'ok'
      },
    )
    expect(result).toBe('ok')

    const parent2 = new AbortController()
    const w2 = new ProgressWatchdog({ progressTimeoutMs: 5_000, parentSignal: parent2.signal })
    parent2.abort('user-cancelled')
    expect(w2.signal.aborted).toBe(true)
    expect(w2.signal.reason).toBe('user-cancelled')
    expect(w2.timedOut).toBe(false)
    w2.dispose()
  })
})
