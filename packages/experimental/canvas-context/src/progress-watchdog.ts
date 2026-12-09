/**
 * Dual-clock semantic progress watchdog (`ModelProgress` semantics) for background canvas
 * operations and long-running refreshes.
 *
 * Transport keepalives and outside-string JSON whitespace increment the heartbeat counter without
 * extending the semantic progress deadline; the cooperative `AbortSignal` fires only when real
 * semantic progress stalls beyond `progressTimeoutMs` or the parent signal aborts.
 *
 * @module @deepseek-ai/dsh-canvas-context/progress-watchdog
 */

import { CanvasError } from '@deepseek-ai/dsh-canvas'

/** Configuration options for {@link ProgressWatchdog} and {@link runWithProgressWatchdog}. */
export interface ProgressWatchdogOptions {
  /** Maximum milliseconds allowed without real semantic progress (`>= 1`). */
  readonly progressTimeoutMs: number
  /** Optional parent cancellation signal forwarded cooperatively. */
  readonly parentSignal?: AbortSignal
  /** Diagnostic label included in timeout errors. */
  readonly label?: string
}

/** Streaming JSON string-escape parser state across chunks. */
export interface JsonProgressState {
  inString: boolean
  escaped: boolean
}

/**
 * Determine whether a JSON stream chunk carries real payload data rather than gateway keepalive
 * whitespace padding outside JSON strings.
 * @param chunk - raw UTF-8 text chunk.
 * @param state - mutable string/escape parser state carried across chunks.
 * @returns `true` if the chunk contains semantic JSON progress.
 */
export function hasSemanticJsonProgress(chunk: string, state: JsonProgressState): boolean {
  let hasData = false
  for (let i = 0; i < chunk.length; i += 1) {
    const code = chunk.charCodeAt(i)
    const isAsciiWhitespace = code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d
    if (state.inString || !isAsciiWhitespace) {
      hasData = true
    }
    if (state.escaped) {
      state.escaped = false
    } else if (state.inString && code === 0x5c) {
      state.escaped = true
    } else if (code === 0x22) {
      state.inString = !state.inString
    }
  }
  return hasData
}

/**
 * Cooperative dual-clock watchdog distinguishing transport heartbeats from semantic progress.
 */
export class ProgressWatchdog {
  private readonly controller = new AbortController()
  private readonly progressTimeoutMs: number
  private readonly label: string
  private readonly parentSignal: AbortSignal | undefined
  private readonly onParentAbort: (() => void) | undefined
  private readonly jsonState: JsonProgressState = { inString: false, escaped: false }
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private _timedOut = false
  private _progressCount = 0
  private _heartbeatCount = 0

  constructor(options: ProgressWatchdogOptions) {
    if (!Number.isSafeInteger(options.progressTimeoutMs) || options.progressTimeoutMs < 1) {
      throw new CanvasError('progress-watchdog: progressTimeoutMs must be an integer >= 1', 'CANVAS_INVALID_ARGUMENT')
    }
    this.progressTimeoutMs = options.progressTimeoutMs
    this.label = options.label ?? 'canvas operation'
    this.parentSignal = options.parentSignal

    if (this.parentSignal !== undefined) {
      if (this.parentSignal.aborted) {
        this.controller.abort(this.parentSignal.reason)
        this.disposed = true
        return
      }
      this.onParentAbort = () => {
        this.clearTimer()
        this.controller.abort(this.parentSignal?.reason)
      }
      this.parentSignal.addEventListener('abort', this.onParentAbort, { once: true })
    }

    this.armTimer()
  }

  /** Cooperative abort signal triggered on parent cancellation or semantic progress stall. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Whether the watchdog fired due to a semantic progress timeout. */
  get timedOut(): boolean {
    return this._timedOut
  }

  /** Number of semantic progress events observed. */
  get progressCount(): number {
    return this._progressCount
  }

  /** Number of keepalive/whitespace heartbeats observed without extending the deadline. */
  get heartbeatCount(): number {
    return this._heartbeatCount
  }

  /** Record a transport keepalive heartbeat without extending the semantic progress deadline. */
  recordHeartbeat(): void {
    this._heartbeatCount += 1
  }

  /** Record real semantic progress and reset the progress stall deadline. */
  recordProgress(): void {
    if (this.disposed || this.controller.signal.aborted) return
    this._progressCount += 1
    this.armTimer()
  }

  /**
   * Feed a plain-text chunk: non-whitespace text advances semantic progress; whitespace-only
   * chunks are recorded as keepalive heartbeats.
   * @param chunk - text chunk received from a streaming producer.
   * @returns `true` if semantic progress was recorded.
   */
  recordTextChunk(chunk: string): boolean {
    if (chunk.trim().length > 0) {
      this.recordProgress()
      return true
    }
    this.recordHeartbeat()
    return false
  }

  /**
   * Feed a JSON stream chunk using {@link hasSemanticJsonProgress} so whitespace inside JSON
   * strings counts as progress while outside-string gateway padding counts only as a heartbeat.
   * @param chunk - JSON text chunk.
   * @returns `true` if semantic progress was recorded.
   */
  recordJsonChunk(chunk: string): boolean {
    if (hasSemanticJsonProgress(chunk, this.jsonState)) {
      this.recordProgress()
      return true
    }
    this.recordHeartbeat()
    return false
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private armTimer(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = undefined
      this._timedOut = true
      this.controller.abort(
        new CanvasError(
          `progress-watchdog: ${this.label} timed out after ${String(this.progressTimeoutMs)}ms without semantic progress`,
          'CANVAS_TIMEOUT',
        ),
      )
    }, this.progressTimeoutMs)
  }

  /** Release timers and parent abort listeners cleanly. Idempotent. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearTimer()
    if (this.parentSignal !== undefined && this.onParentAbort !== undefined) {
      this.parentSignal.removeEventListener('abort', this.onParentAbort)
    }
  }
}

/**
 * Run an async operation under a cooperative {@link ProgressWatchdog}, guaranteeing timer and
 * listener cleanup on both fulfillment and rejection.
 * @param options - timeout, optional parent signal, and diagnostic label.
 * @param fn - async operation receiving the active watchdog instance.
 * @returns resolved value of `fn`.
 */
export async function runWithProgressWatchdog<T>(
  options: ProgressWatchdogOptions,
  fn: (watchdog: ProgressWatchdog) => Promise<T>,
): Promise<T> {
  const watchdog = new ProgressWatchdog(options)
  try {
    return await fn(watchdog)
  } finally {
    watchdog.dispose()
  }
}
