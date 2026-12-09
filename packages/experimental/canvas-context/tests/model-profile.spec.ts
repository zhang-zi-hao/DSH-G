import { CanvasError } from '@deepseek-ai/dsh-canvas'
import { describe, expect, it } from 'vitest'
import {
  SMALL_MODEL_THRESHOLD_B,
  compactJsonSchema,
  compactToolDescription,
  hasSmallModelHint,
  inferModelParameterCountB,
  resolveModelProfile,
} from '../src/model-profile.ts'

describe('model-profile', () => {
  it('infers parameter counts including MoE sizes and detects small-model hints', () => {
    expect(SMALL_MODEL_THRESHOLD_B).toBe(70)
    expect(inferModelParameterCountB('')).toBeUndefined()
    expect(inferModelParameterCountB('模型-32b')).toBeUndefined()
    expect(inferModelParameterCountB('qwen2.5-32b-instruct')).toBe(32)
    expect(inferModelParameterCountB('mixtral-8x7b-instruct')).toBe(56)
    expect(inferModelParameterCountB('llama-3.1-70b')).toBe(70)
    expect(inferModelParameterCountB('deepseek-v3')).toBeUndefined()
    expect(inferModelParameterCountB('model-0b')).toBeUndefined()
    expect(inferModelParameterCountB('model-b')).toBeUndefined()
    expect(inferModelParameterCountB('model-..b')).toBeUndefined()
    expect(inferModelParameterCountB('model-8bit')).toBeUndefined()
    expect(inferModelParameterCountB('model-x7b')).toBe(7)
    expect(inferModelParameterCountB('model-0x7b')).toBe(7)
    expect(inferModelParameterCountB('model-32b-7b')).toBe(7)
    expect(inferModelParameterCountB('model-7b-32b')).toBe(7)

    expect(hasSmallModelHint('gpt-4o-mini')).toBe(true)
    expect(hasSmallModelHint('gemini-2.0-flash')).toBe(true)
    expect(hasSmallModelHint('deepseek-chat')).toBe(false)
  })

  it('resolves auto/small/standard profiles and validates options', () => {
    expect(resolveModelProfile('llama-70b').isSmall).toBe(false)
    expect(resolveModelProfile('qwen-32b').isSmall).toBe(true)
    expect(resolveModelProfile('qwen-32b').focusBudgetTokens).toBe(1_600)
    expect(resolveModelProfile('gpt-4o-mini').isSmall).toBe(true)
    expect(resolveModelProfile('deepseek-chat').isSmall).toBe(false)
    expect(resolveModelProfile('deepseek-chat').focusBudgetTokens).toBe(3_200)

    expect(resolveModelProfile('my-local-quant', { mode: 'small' }).isSmall).toBe(true)
    expect(resolveModelProfile('qwen-7b', { mode: 'standard' }).isSmall).toBe(false)
    expect(resolveModelProfile('custom-alias', { parameterCountB: 14 }).isSmall).toBe(true)
    expect(resolveModelProfile('custom-alias', { parameterCountB: 72 }).isSmall).toBe(false)

    expect(() => resolveModelProfile('x', { mode: 'invalid' as 'auto' })).toThrow(CanvasError)
    expect(() => resolveModelProfile('x', { standardFocusBudgetTokens: 10 })).toThrow(CanvasError)
    expect(() => resolveModelProfile('x', { smallFocusBudgetTokens: 10 })).toThrow(CanvasError)
    expect(() => resolveModelProfile('x', { smallToolSchemaChars: 10 })).toThrow(CanvasError)
  })

  it('compacts tool descriptions and strips verbose prose from JSON schemas while preserving structure', () => {
    expect(compactToolDescription('short', 0)).toBe('')
    expect(compactToolDescription('short', 20)).toBe('short')
    expect(compactToolDescription('hello world', 1)).toBe('…')
    expect(compactToolDescription('hello world', 6)).toBe('hello…')

    const schema = {
      type: 'object',
      title: 'CanvasFocusArgs',
      description: 'Very verbose documentation that wastes small-model tokens.',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: 'The query string.',
          minLength: 1,
          examples: ['verifyToken'],
        },
        hops: {
          type: 'integer',
          description: 'Radius.',
          minimum: 1,
          maximum: 3,
        },
        tags: {
          type: 'array',
          items: { type: 'string', enum: ['a', 'b'], description: 'tag' },
        },
      },
      $defs: {
        extra: { type: 'boolean', description: 'extra flag' },
      },
    }

    expect(compactJsonSchema(schema, 0)).toEqual({})
    const compacted = compactJsonSchema(schema, 2_400)
    expect(compacted.description).toBeUndefined()
    expect(compacted.title).toBeUndefined()
    expect(compacted.required).toEqual(['query'])
    const props = compacted.properties as Record<string, Record<string, unknown>>
    expect(props.query?.minLength).toBe(1)
    expect(props.query?.description).toBeUndefined()
    expect(props.hops?.maximum).toBe(3)

    // Tight budget triggers minimal pass (drops bounds)
    const minimal = compactJsonSchema(schema, 220)
    expect(minimal.type).toBe('object')

    // Very tight budget falls back to `{ type, required }` or `{ type: 'object' }`
    const fallback = compactJsonSchema(schema, 40)
    expect(fallback).toEqual({ type: 'object', required: ['query'] })

    const tiny = compactJsonSchema(schema, 20)
    expect(tiny).toEqual({ type: 'object' })

    const noTypeNoReq = compactJsonSchema({ properties: { longKeyNameForPadding: { type: 'string' } } }, 30)
    expect(noTypeNoReq).toEqual({})
  })
})
