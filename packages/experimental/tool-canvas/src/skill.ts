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
  + 'Use when exploring multiple files, auditing architecture, or editing indexed source files with canvas_* tools active.'

const CANDIDATE: SkillCandidate = {
  name: 'canvas-navigation',
  description: DESCRIPTION,
  invocation: INVOCATION,
  provider: PROVIDER_NAME,
  source: 'bundled',
  resourceBase: RESOURCE_BASE,
  rank: BUNDLED_SKILL_RANK,
  locator: SKILL_BODY_URL,
}

const provider: SkillProvider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve([CANDIDATE]),
  async get(_candidate): Promise<SkillDefinition> {
    return {
      name: CANDIDATE.name,
      description: CANDIDATE.description,
      invocation: CANDIDATE.invocation,
      provider: CANDIDATE.provider,
      source: CANDIDATE.source,
      resourceBase: RESOURCE_BASE,
      content: await readFile(SKILL_BODY_URL, 'utf8'),
    }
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
