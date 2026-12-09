/**
 * Optional bundled `canvas-navigation` skill provider registered on `ctx.skills` when available.
 *
 * @module @deepseek-ai/dsh-tool-canvas/skill
 */

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { SkillCandidate, SkillDefinition, SkillProvider } from '@deepseek-ai/dsh-skill'

const BUNDLED_SKILL_RANK = 600
const PROVIDER_NAME = 'canvas-navigation'
const SKILL_BODY_URL = new URL('./canvas-navigation.md', import.meta.url)
const RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('./', import.meta.url)),
} as const
const INVOCATION = { modelInvocable: true, userInvocable: true } as const
const DESCRIPTION =
  'Multi-resolution code canvas navigation workflow for large-codebase comprehension and cross-file edits. '
  + 'Use when exploring multiple files, auditing architecture, or editing indexed source files with canvas_focus and canvas_note active.'

const BASE_SKILL_META = {
  name: PROVIDER_NAME,
  description: DESCRIPTION,
  invocation: INVOCATION,
  provider: PROVIDER_NAME,
  source: 'bundled',
  resourceBase: RESOURCE_BASE,
} as const

const CANDIDATE: SkillCandidate = {
  ...BASE_SKILL_META,
  rank: BUNDLED_SKILL_RANK,
  locator: SKILL_BODY_URL,
}

const provider: SkillProvider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve([CANDIDATE]),
  async get(): Promise<SkillDefinition> {
    const content = await readFile(SKILL_BODY_URL, 'utf8')
    return { ...BASE_SKILL_META, content }
  },
}

/**
 * Register the bundled `canvas-navigation` skill provider whenever `ctx.skills` is mounted.
 * @param ctx - active Cordis context.
 */
export function registerCanvasNavigationSkill(ctx: Context): void {
  ctx.inject(['skills'], (innerCtx) => {
    innerCtx.skills.registerProvider(() => provider)
  })
}
