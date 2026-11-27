/**
 * Model-facing multi-resolution code canvas navigation tools (`canvas_search`, `canvas_unfold`,
 * and `canvas_trace`) over `ctx.canvas`.
 *
 * @module @deepseek-ai/dsh-tool-canvas
 */

import type { Context } from '@deepseek-ai/cordis'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import {
  CANVAS_TOOL_PROMPT_TEXT,
  createCanvasFoldTool,
  createCanvasSearchTool,
  createCanvasTraceTool,
  createCanvasUnfoldTool,
  createCanvasViewTool,
  DEFAULT_CANVAS_TOOL_TIMEOUT_MS,
} from './tools.ts'
import { registerCanvasNavigationSkill } from './skill.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-canvas'

/** Services required by the model-facing canvas navigation tools. */
export const inject = ['tools', 'systemPrompt', 'canvas', 'workingDirectory']

/** Deployment configuration for `@deepseek-ai/dsh-tool-canvas`. */
export interface Config {
  /** Cooperative execution deadline in milliseconds for each canvas tool call. Defaults to `30000`. */
  timeoutMs?: number
  /** Optional explicit fallback workspace path for non-Session tool invocations. */
  defaultWorkspaceRoot?: string
}

/** Schemastery configuration schema for Loader defaults and generated catalog docs. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CANVAS_TOOL_TIMEOUT_MS),
  defaultWorkspaceRoot: z.string(),
})

/** Register the multi-resolution code canvas guidance section and navigation tools. */
export function apply(ctx: Context, config: Config): void {
  const timeoutMs = config.timeoutMs ?? DEFAULT_CANVAS_TOOL_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`tool-canvas: timeoutMs must be a positive integer no greater than ${String(MAX_TIMER_DELAY_MS)}`)
  }
  const options = {
    timeoutMs,
    ...(config.defaultWorkspaceRoot === undefined ? {} : { defaultWorkspaceRoot: config.defaultWorkspaceRoot }),
  }

  ctx.systemPrompt.section({
    name: 'tool:canvas',
    order: 2250,
    interpolate: false,
    text: CANVAS_TOOL_PROMPT_TEXT,
    retirement: 'The code canvas navigation tools are no longer available. Their guidance no longer applies.',
  })

  ctx.tools.register(createCanvasSearchTool(ctx, options))
  ctx.tools.register(createCanvasUnfoldTool(ctx, options))
  ctx.tools.register(createCanvasTraceTool(ctx, options))
  ctx.tools.register(createCanvasFoldTool(ctx, options))
  ctx.tools.register(createCanvasViewTool(ctx, { timeoutMs }))
  registerCanvasNavigationSkill(ctx)
}
