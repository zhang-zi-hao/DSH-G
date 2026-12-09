/**
 * Model-facing multi-resolution code canvas tools (`canvas_focus` and `canvas_note`) over `ctx.canvas`.
 *
 * @module @deepseek-ai/dsh-tool-canvas
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CanvasUnfoldLevel } from '@deepseek-ai/dsh-canvas'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import z from '@deepseek-ai/schemastery'
import {
  CANVAS_TOOL_PROMPT_TEXT,
  createCanvasFocusTool,
  createCanvasNoteTool,
  DEFAULT_CANVAS_FOCUS_BUDGET_TOKENS,
  DEFAULT_CANVAS_SMALL_FOCUS_BUDGET_TOKENS,
  DEFAULT_CANVAS_TOOL_TIMEOUT_MS,
  type CanvasToolModelProfile,
} from './tools.ts'
import { registerCanvasNavigationSkill } from './skill.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-canvas'

/** Services required by the model-facing canvas tools. */
export const inject = ['tools', 'systemPrompt', 'canvas', 'workingDirectory']

const VALID_DETAIL_LEVELS: ReadonlySet<CanvasUnfoldLevel> = new Set([
  'block',
  'boundary',
  'module',
  'symbol',
  'source',
])

const VALID_MODEL_PROFILES: ReadonlySet<CanvasToolModelProfile> = new Set([
  'auto',
  'small',
  'standard',
])

/** Deployment configuration for `@deepseek-ai/dsh-tool-canvas`. */
export interface Config {
  /** Cooperative execution deadline in milliseconds for each canvas tool call. Defaults to `30000`. */
  timeoutMs?: number
  /** Default multi-resolution slice token budget for `canvas_focus`. Defaults to `3200`. */
  defaultBudgetTokens?: number
  /** Tightened `canvas_focus` slice budget when `<70B` small-model profile is active. Defaults to `1600`. */
  smallBudgetTokens?: number
  /** Finest detail level returned by `canvas_focus`. Defaults to `'source'`. */
  maxFocusLevel?: CanvasUnfoldLevel
  /** Model-size profile mode (`'auto'`, `'small'`, or `'standard'`). Defaults to `'auto'`. */
  modelProfile?: CanvasToolModelProfile
  /** Optional explicit model parameter count in billions (overrides model-id inference). */
  modelParameterCountB?: number
  /** Optional explicit fallback workspace path for non-Session tool invocations. */
  defaultWorkspaceRoot?: string
}

/** Schemastery configuration schema for Loader defaults and generated catalog docs. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CANVAS_TOOL_TIMEOUT_MS),
  defaultBudgetTokens: z.number().step(1).min(100).max(32_000).default(DEFAULT_CANVAS_FOCUS_BUDGET_TOKENS),
  smallBudgetTokens: z.number().step(1).min(100).max(32_000).default(DEFAULT_CANVAS_SMALL_FOCUS_BUDGET_TOKENS),
  maxFocusLevel: z
    .union([
      z.const('block'),
      z.const('boundary'),
      z.const('module'),
      z.const('symbol'),
      z.const('source'),
    ])
    .default('source'),
  modelProfile: z.union([z.const('auto'), z.const('small'), z.const('standard')]).default('auto'),
  modelParameterCountB: z.number().min(0.1),
  defaultWorkspaceRoot: z.string(),
})

/**
 * Register the prefix-stable code canvas guidance section and v2 primitives (`canvas_focus`, `canvas_note`).
 * @param ctx - active Cordis context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const timeoutMs = config.timeoutMs ?? DEFAULT_CANVAS_TOOL_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`tool-canvas: timeoutMs must be a positive integer no greater than ${String(MAX_TIMER_DELAY_MS)}`)
  }
  const defaultBudgetTokens = config.defaultBudgetTokens ?? DEFAULT_CANVAS_FOCUS_BUDGET_TOKENS
  if (!Number.isInteger(defaultBudgetTokens) || defaultBudgetTokens < 100 || defaultBudgetTokens > 32_000) {
    throw new RangeError('tool-canvas: defaultBudgetTokens must be an integer between 100 and 32000')
  }
  const smallBudgetTokens = config.smallBudgetTokens ?? DEFAULT_CANVAS_SMALL_FOCUS_BUDGET_TOKENS
  if (!Number.isInteger(smallBudgetTokens) || smallBudgetTokens < 100 || smallBudgetTokens > 32_000) {
    throw new RangeError('tool-canvas: smallBudgetTokens must be an integer between 100 and 32000')
  }
  const maxFocusLevel = config.maxFocusLevel ?? 'source'
  if (!VALID_DETAIL_LEVELS.has(maxFocusLevel)) {
    throw new RangeError(`tool-canvas: unsupported maxFocusLevel "${maxFocusLevel}"`)
  }
  const modelProfile = config.modelProfile ?? 'auto'
  if (!VALID_MODEL_PROFILES.has(modelProfile)) {
    throw new RangeError(`tool-canvas: unsupported modelProfile "${modelProfile}"`)
  }
  if (
    config.modelParameterCountB !== undefined
    && (!Number.isFinite(config.modelParameterCountB) || config.modelParameterCountB <= 0)
  ) {
    throw new RangeError('tool-canvas: modelParameterCountB must be a positive finite number')
  }

  const options = {
    timeoutMs,
    defaultBudgetTokens,
    smallBudgetTokens,
    maxFocusLevel,
    modelProfile,
    ...(config.modelParameterCountB === undefined ? {} : { modelParameterCountB: config.modelParameterCountB }),
    ...(config.defaultWorkspaceRoot === undefined ? {} : { defaultWorkspaceRoot: config.defaultWorkspaceRoot }),
  }

  ctx.systemPrompt.section({
    name: 'tool:canvas',
    order: 2250,
    interpolate: false,
    text: CANVAS_TOOL_PROMPT_TEXT,
    retirement: 'The code canvas navigation tools are no longer available. Their guidance no longer applies.',
  })

  ctx.tools.register(createCanvasFocusTool(ctx, options))
  ctx.tools.register(createCanvasNoteTool(ctx, options))
  registerCanvasNavigationSkill(ctx)
}
