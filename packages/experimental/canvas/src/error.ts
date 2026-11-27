/**
 * Structured error class and failure codes for the multi-resolution code canvas capability seam.
 *
 * @module @deepseek-ai/dsh-canvas/error
 */

import { HarnessError } from '@deepseek-ai/dsh-error'

/** Documented failure codes raised by `ctx.canvas` providers and consumers. */
export type CanvasErrorCode =
  | 'CANVAS_INVALID_ARGUMENT'
  | 'CANVAS_NODE_NOT_FOUND'
  | 'CANVAS_WORKSPACE_NOT_FOUND'
  | 'CANVAS_SOURCE_OUT_OF_WORKSPACE'
  | 'CANVAS_SOURCE_NOT_FOUND'
  | 'CANVAS_STORAGE_CORRUPT'
  | 'CANVAS_INDEX_FAILED'
  | 'CANVAS_UNAVAILABLE'

/**
 * Structured failure thrown by `ctx.canvas` implementations and consumers.
 * Preserves `name` (`'CanvasError'`) and a machine-routable `code` across tool dispatch and replay.
 */
export class CanvasError extends HarnessError {
  /**
   * Construct a typed canvas failure.
   * @param message - actionable human-readable failure description.
   * @param code - stable failure discriminant; open to provider-specific `CANVAS_*` codes.
   * @param options - optional underlying cause.
   */
  constructor(message: string, code: CanvasErrorCode | (string & {}), options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'CanvasError'
  }
}
