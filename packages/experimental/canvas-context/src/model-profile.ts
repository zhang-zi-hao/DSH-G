/**
 * `<70B` Small-Model Harness Profile: parameter-count inference, deterministic model-facing
 * JSON Schema compaction, and tightened Canvas focus token budgets.
 *
 * Keeps full schemas and strict validation on the host while sending compact, prose-stripped
 * tool schemas and focused budgets to small/local/quantized models.
 *
 * @module @deepseek-ai/dsh-canvas-context/model-profile
 */

import { CanvasError } from '@deepseek-ai/dsh-canvas'

/** Cutoff below which automatic profile selection activates compact small-model budgets (`70B` stays standard). */
export const SMALL_MODEL_THRESHOLD_B = 70

/** Configurable model profile mode. */
export type ModelProfileMode = 'auto' | 'small' | 'standard'

/** Options for {@link resolveModelProfile}. */
export interface ModelProfileOptions {
  /** Profile mode (`'auto'` detects `<70B`/compact models; `'small'` forces compact; `'standard'` disables). */
  readonly mode?: ModelProfileMode
  /** Explicit parameter count in billions; overrides model-id inference when positive and finite. */
  readonly parameterCountB?: number
  /** Standard `canvas_focus` token budget. Defaults to `3200`. */
  readonly standardFocusBudgetTokens?: number
  /** Tightened `canvas_focus` token budget for `<70B` models. Defaults to `1600`. */
  readonly smallFocusBudgetTokens?: number
  /** Maximum serialized character budget for one compacted tool schema. Defaults to `2400`. */
  readonly smallToolSchemaChars?: number
}

/** Resolved execution profile for one active model. */
export interface ModelProfileResolution {
  /** Active model identifier. */
  readonly model: string
  /** Configured mode. */
  readonly mode: ModelProfileMode
  /** Explicit or inferred parameter count in billions, when known. */
  readonly parameterCountB?: number
  /** Whether automatic detection classified this model as `<70B` / compact. */
  readonly detectedSmall: boolean
  /** Effective branch (`true` for compact `<70B` policy, `false` for standard). */
  readonly isSmall: boolean
  /** Effective `canvas_focus` token budget. */
  readonly focusBudgetTokens: number
  /** Effective serialized character ceiling for compacted model-facing tool schemas. */
  readonly maxToolSchemaChars: number
  /** Whether prose-only schema keywords should be stripped before sending to the model. */
  readonly compactToolSchemas: boolean
}

const SMALL_MODEL_HINTS = new Set(['mini', 'small', 'lite', 'nano', 'flash', 'compact', 'tiny'])
const VALID_MODEL_PROFILE_MODES: ReadonlySet<ModelProfileMode> = new Set(['auto', 'small', 'standard'])

const ALWAYS_KEEP_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'anyOf',
  'oneOf',
  'allOf',
  'additionalProperties',
  '$ref',
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
  'const',
  'nullable',
])

const BOUNDS_SCHEMA_KEYS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'format',
])

const NAMED_SCHEMA_MAP_KEYS = ['$defs', 'definitions', 'patternProperties', 'dependentSchemas'] as const

/**
 * Infer a model's parameter count in billions from common ASCII model identifiers
 * (e.g. `qwen2.5-32b-instruct` -> `32`, `mixtral-8x7b` -> `56`).
 * @param modelId - provider model identifier.
 * @returns inferred parameter count in billions, or `undefined` when absent/unparseable.
 */
export function inferModelParameterCountB(modelId: string): number | undefined {
  if (modelId.length === 0) return undefined
  for (let i = 0; i < modelId.length; i += 1) {
    if (modelId.charCodeAt(i) > 127) return undefined
  }
  const lower = modelId.toLowerCase()
  let best: number | undefined

  for (let end = 0; end < lower.length; end += 1) {
    if (lower[end] !== 'b') continue
    if (end + 1 < lower.length && /[a-z0-9]/u.test(lower[end + 1] as string)) continue
    let start = end
    while (start > 0 && /[0-9.]/u.test(lower[start - 1] as string)) {
      start -= 1
    }
    if (start === end) continue
    const value = Number.parseFloat(lower.slice(start, end))
    if (!Number.isFinite(value) || value <= 0) continue

    let candidate = value
    if (start > 1 && lower[start - 1] === 'x') {
      let multStart = start - 1
      while (multStart > 0 && /[0-9]/u.test(lower[multStart - 1] as string)) {
        multStart -= 1
      }
      if (multStart < start - 1) {
        const mult = Number.parseFloat(lower.slice(multStart, start - 1))
        if (Number.isFinite(mult) && mult > 0) {
          candidate = value * mult
        }
      }
    }

    if (best === undefined || candidate < best) best = candidate
  }

  return best
}

/**
 * Return whether `modelId` contains a compact/small model token (`mini`, `small`, `lite`, `nano`, `flash`, `compact`, `tiny`).
 * @param modelId - provider model identifier.
 * @returns `true` when a small-model token is present.
 */
export function hasSmallModelHint(modelId: string): boolean {
  const tokens = modelId.toLowerCase().split(/[^a-z0-9]+/u)
  return tokens.some(tok => SMALL_MODEL_HINTS.has(tok))
}

/**
 * Resolve the effective harness profile for `modelId` under `options`.
 * @param modelId - active provider model identifier (may be empty if unknown).
 * @param options - mode, optional explicit parameter count, and budget overrides.
 * @returns normalized {@link ModelProfileResolution}.
 */
export function resolveModelProfile(
  modelId: string,
  options: ModelProfileOptions = {},
): ModelProfileResolution {
  const mode: ModelProfileMode = options.mode ?? 'auto'
  if (!VALID_MODEL_PROFILE_MODES.has(mode)) {
    throw new CanvasError(`model-profile: unsupported mode "${mode}"`, 'CANVAS_INVALID_ARGUMENT')
  }
  const standardBudget = options.standardFocusBudgetTokens ?? 3_200
  const smallBudget = options.smallFocusBudgetTokens ?? 1_600
  const smallSchemaChars = options.smallToolSchemaChars ?? 2_400
  if (!Number.isSafeInteger(standardBudget) || standardBudget < 100) {
    throw new CanvasError('model-profile: standardFocusBudgetTokens must be an integer >= 100', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isSafeInteger(smallBudget) || smallBudget < 100) {
    throw new CanvasError('model-profile: smallFocusBudgetTokens must be an integer >= 100', 'CANVAS_INVALID_ARGUMENT')
  }
  if (!Number.isSafeInteger(smallSchemaChars) || smallSchemaChars < 64) {
    throw new CanvasError('model-profile: smallToolSchemaChars must be an integer >= 64', 'CANVAS_INVALID_ARGUMENT')
  }

  const explicit = options.parameterCountB !== undefined
    && Number.isFinite(options.parameterCountB)
    && options.parameterCountB > 0
    ? options.parameterCountB
    : undefined
  const parameterCountB = explicit ?? inferModelParameterCountB(modelId)
  const detectedSmall = parameterCountB !== undefined
    ? parameterCountB < SMALL_MODEL_THRESHOLD_B
    : hasSmallModelHint(modelId)
  const isSmall = mode === 'small' ? true : (mode === 'standard' ? false : detectedSmall)

  return {
    model: modelId,
    mode,
    ...(parameterCountB === undefined ? {} : { parameterCountB }),
    detectedSmall,
    isSmall,
    focusBudgetTokens: isSmall ? Math.min(smallBudget, standardBudget) : standardBudget,
    maxToolSchemaChars: smallSchemaChars,
    compactToolSchemas: isSmall,
  }
}

/**
 * Deterministically trim a model-facing tool description to `maxChars` without touching host metadata.
 * @param description - original description string.
 * @param maxChars - maximum character length (`>= 0`).
 * @returns compact description.
 */
export function compactToolDescription(description: string, maxChars = 160): string {
  const trimmed = description.trim()
  if (maxChars <= 0) return ''
  if (trimmed.length <= maxChars) return trimmed
  if (maxChars === 1) return '…'
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`
}

function compactSchemaNode(value: unknown, minimal: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map(item => compactSchemaNode(item, minimal))
  }
  if (typeof value !== 'object' || value === null) return value

  const input = value as Record<string, unknown>
  const output: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(input)) {
    const keep = ALWAYS_KEEP_SCHEMA_KEYS.has(key) || (!minimal && BOUNDS_SCHEMA_KEYS.has(key))
    if (!keep) continue
    output[key] = compactSchemaNode(child, minimal)
  }

  if (typeof input.properties === 'object' && input.properties !== null && !Array.isArray(input.properties)) {
    const props: Record<string, unknown> = {}
    for (const [propName, propSchema] of Object.entries(input.properties as Record<string, unknown>)) {
      props[propName] = compactSchemaNode(propSchema, minimal)
    }
    output.properties = props
  }

  for (const mapKey of NAMED_SCHEMA_MAP_KEYS) {
    const rawMap = input[mapKey]
    if (typeof rawMap === 'object' && rawMap !== null && !Array.isArray(rawMap)) {
      const compacted: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
        compacted[k] = compactSchemaNode(v, minimal)
      }
      output[mapKey] = compacted
    }
  }

  return output
}

/**
 * Strip verbose prose and annotation keywords from a JSON Schema object for `<70B` models while
 * preserving `type`, `properties`, `required`, `items`, `enum`, `const`, and validation bounds.
 * Full schemas remain on the host for strict argument validation.
 * @param schema - JSON Schema object.
 * @param maxChars - maximum serialized length before falling back to a minimal schema.
 * @returns compacted JSON Schema object.
 */
export function compactJsonSchema(
  schema: Readonly<Record<string, unknown>>,
  maxChars = 2_400,
): Record<string, unknown> {
  if (maxChars <= 0) return {}
  const compact = compactSchemaNode(schema, false) as Record<string, unknown>
  if (JSON.stringify(compact).length <= maxChars) return compact

  const minimal = compactSchemaNode(compact, true) as Record<string, unknown>
  if (JSON.stringify(minimal).length <= maxChars) return minimal

  const fallback: Record<string, unknown> = {}
  if (minimal.type !== undefined) fallback.type = minimal.type
  if (minimal.required !== undefined && minimal.properties !== undefined) {
    fallback.required = minimal.required
  }
  if (JSON.stringify(fallback).length <= maxChars) return fallback
  return { type: 'object' }
}
