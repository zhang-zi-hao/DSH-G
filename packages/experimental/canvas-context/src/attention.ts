/**
 * Automatic multi-source query seed harvester for Personalized PageRank (PPR) soft attention.
 *
 * Collects weighted `CanvasFocusSeed` signals from human pins/notes, active Session goals/todos,
 * the latest user prompt, recent native file reads/edits, and compiler/runtime stack traces in
 * `pwsh`/`bash`/`run_code` outputs without requiring explicit `canvas_*` calls.
 *
 * @module @deepseek-ai/dsh-canvas-context/attention
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { CanvasFocusSeed, CanvasNodeId, CanvasViewState } from '@deepseek-ai/dsh-canvas'
import type {} from '@deepseek-ai/dsh-goal'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-todo/types'
import { normalizeWorkspaceRelPath } from './guards.ts'

const STACK_PATH_PATTERNS: readonly RegExp[] = [
  // Python traceback: `File "src/env.py", line 42`
  /File\s+"([^"\r\n]+)",\s+line\s+(\d+)/gu,
  // Node / TS / GCC / Clang / Rust: `src/foo.ts:42:10` or `--> src/lib.rs:42:5`
  /(?:^|[\s(>])([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|c|cc|cpp|cxx|h|hh|hpp|hxx|cmake)):(\d+)/gmu,
  // MSVC / TypeScript compiler: `src\foo.cpp(42)` or `src/foo.ts(42,10): error`
  /(?:^|[\s>])([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|c|cc|cpp|cxx|h|hh|hpp|hxx))\((\d+)(?:,\d+)?\)/gmu,
]

/**
 * Extract workspace-relative file paths cited in compiler diagnostics or runtime stack traces.
 * @param text - raw command or tool output text.
 * @param workspaceRoot - canonical workspace directory.
 * @returns deduplicated workspace-relative POSIX file paths in appearance order.
 */
export function extractDiagnosticPaths(text: string, workspaceRoot: string): readonly string[] {
  const found = new Set<string>()
  for (const baseRe of STACK_PATH_PATTERNS) {
    const re = new RegExp(baseRe.source, baseRe.flags)
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      const rel = normalizeWorkspaceRelPath(workspaceRoot, match[1] as string)
      if (rel !== undefined) found.add(rel)
      if (found.size >= 8) return [...found]
    }
  }
  return [...found]
}

function blocksToText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const b of blocks) {
    if (b.type === 'text') parts.push(b.text)
  }
  return parts.join('\n')
}

const PROMPT_PATH_EXT_GROUP = 'ts|tsx|js|jsx|mjs|cjs|py|go|rs|c|cc|cpp|cxx|h|hh|hpp|hxx|cmake'
const PROMPT_FILE_PATH_RE = new RegExp(
  `(?:^|[\\s\`'"(])([A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)+\\.(?:${PROMPT_PATH_EXT_GROUP}))(?=$|[\\s\`'")\\],.:;])`,
  'gmu',
)

function extractPromptPaths(text: string, workspaceRoot: string): readonly string[] {
  const found = new Set<string>(extractDiagnosticPaths(text, workspaceRoot))
  const re = new RegExp(PROMPT_FILE_PATH_RE.source, PROMPT_FILE_PATH_RE.flags)
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null && found.size < 8) {
    const rel = normalizeWorkspaceRelPath(workspaceRoot, match[1] as string)
    if (rel !== undefined) found.add(rel)
  }
  return [...found]
}

const PROSE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'only', 'must',
  'when', 'where', 'what', 'your', 'are', 'not', 'all', 'any', 'both', 'each',
  'have', 'has', 'had', 'will', 'would', 'should', 'could', 'can', 'may', 'use',
  'using', 'used', 'via', 'per', 'across', 'after', 'before', 'between', 'under',
  'over', 'within', 'without', 'through', 'during', 'while', 'than', 'then', 'else',
  'true', 'false', 'null', 'undefined', 'void', 'readonly', 'export', 'import',
  'interface', 'function', 'const', 'type', 'number', 'string', 'boolean', 'return',
  'returns', 'round', 'step', 'steps', 'turn', 'turns', 'task', 'investigate',
  'implement', 'write', 'run', 'check', 'verify', 'ensure', 'add', 'added', 'update',
  'exact', 'same', 'current', 'prior', 'other', 'following', 'including', 'whether',
  'inspect', 'ignore', 'switch', 'focus', 'file', 'files', 'line', 'lines',
  'src', 'lib', 'dist', 'index', 'types', 'test', 'tests', 'spec', 'pkg', 'packages', 'apps',
  'ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs', 'py', 'pyi', 'rs', 'go', 'cpp', 'hpp',
])

function normalizeCodeToken(rawToken: string): readonly string[] {
  const withoutScope = rawToken
    .replace(/^@[A-Za-z0-9_.-]+\/(?:dsh-)?/u, '')
    .replace(/\.(?:d\.mts|d\.ts|tsx|ts|jsx|js|mts|cts|mjs|cjs|pyi|py|rs|go|cpp|cc|cxx|hpp|hh|hxx|cmake)$/iu, '')
    .replace(/^[./#-]+|[./#-]+$/gu, '')
  if (!withoutScope.includes('/')) return [withoutScope]
  return withoutScope
    .split('/')
    .map(seg => seg.replace(/^[.#-]+|[.#-]+$/gu, ''))
    .filter(seg => seg.length >= 3 && seg !== '..')
}

function isStructuredIdentifier(tok: string): boolean {
  return /[/_#-]/u.test(tok) || /[a-z][A-Z]/u.test(tok) || /^[A-Z][a-z]+[A-Z]/u.test(tok)
}

function extractQueryClusters(raw: string, maxClusters: number): readonly string[] {
  const highSignal: string[] = []
  const secondary: string[] = []
  const seen = new Set<string>()

  const admit = (candidate: string, boost: boolean): void => {
    for (const cleaned of normalizeCodeToken(candidate)) {
      const lower = cleaned.toLowerCase()
      if (cleaned.length < 3 || PROSE_STOP_WORDS.has(lower) || seen.has(lower)) continue
      seen.add(lower)
      if (boost || isStructuredIdentifier(cleaned)) highSignal.push(cleaned)
      else secondary.push(cleaned)
    }
  }

  for (const m of raw.matchAll(/`([^`\r\n]{3,96})`/gu)) {
    for (const sub of (m[1] as string).match(/@?[A-Za-z_][A-Za-z0-9_./#-]{2,64}/gu) ?? []) {
      admit(sub, true)
    }
  }
  for (const rawTok of raw.match(/@?[A-Za-z_][A-Za-z0-9_./#-]{2,64}/gu) ?? []) {
    admit(rawTok, rawTok.startsWith('@'))
  }

  const ordered = [...highSignal, ...secondary].slice(0, maxClusters * 8)
  const clusters: string[] = []
  for (let i = 0; i < ordered.length; i += 8) {
    clusters.push(ordered.slice(i, i + 8).join(' '))
  }
  return clusters
}

/** Uncommitted user-role message entering a step before `Session.append('user/message', ...)`. */
export interface PendingAttentionMessage {
  readonly source: { readonly kind: string }
  readonly content: readonly ContentBlock[]
}

/**
 * Harvest weighted Personalized PageRank seeds from `session`'s committed history, optional
 * uncommitted step-entry messages, and `view`.
 * @param session - active Session whose committed events are inspected.
 * @param view - current projected canvas view state.
 * @param workspaceRoot - canonical workspace root directory.
 * @param pendingMessages - optional claimed messages entering `agent/pre-step` prior to commit.
 * @returns weighted focus seeds for `ctx.canvas.computeAttention`.
 */
export function collectSessionAttentionSeeds(
  session: Session,
  view: CanvasViewState,
  workspaceRoot: string,
  pendingMessages: readonly PendingAttentionMessage[] = [],
): readonly CanvasFocusSeed[] {
  const seeds: CanvasFocusSeed[] = []

  // 1. Human/agent pins (`weight = 5.0`), recent focus (`weight = 3.5 * decay`), and anchored notes (`weight = 4.0`).
  for (const entry of Object.values(view.entries)) {
    if (entry.pinned) {
      seeds.push({ node: entry.node, weight: 5.0 })
    }
  }
  for (const [i, focusNode] of view.focus.entries()) {
    seeds.push({ node: focusNode, weight: 3.5 * Math.pow(0.8, i) })
  }
  for (const note of view.notes.slice(-6)) {
    if (note.node !== undefined) {
      seeds.push({ node: note.node, weight: note.author === 'user' ? 4.5 : 3.0 })
    }
  }

  let capturedPrompt = false
  for (const msg of [...pendingMessages].reverse()) {
    if (msg.source.kind !== 'user') continue
    capturedPrompt = true
    const raw = blocksToText(msg.content)
    for (const rel of extractPromptPaths(raw, workspaceRoot)) {
      seeds.push({ node: brandString<CanvasNodeId>(`mod:${rel}`), weight: 4.0 })
    }
    const clusters = extractQueryClusters(raw, 3)
    for (const [idx, query] of clusters.entries()) {
      seeds.push({ query, weight: Math.max(1.8, 3.5 - idx * 0.6) })
    }
    break
  }

  // 2. Backscan recent Session events (bounded to latest 48 events for O(1) per-step cost).
  let stepsBack = 0
  let capturedTodos = false
  let capturedGoal = false
  const floorSeq = Math.max(0, session.seq - 48)

  for (let seq = session.seq - 1; seq >= floorSeq; seq -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated -- Bounded Session tail scan for attention seeds.
    const event = session.eventAt(seq as SessionSeq) as SessionEvent

    if (event.type === 'step/end') {
      stepsBack += 1
      continue
    }

    if (!capturedPrompt && event.type === 'user/message' && event.data.source.kind === 'user') {
      capturedPrompt = true
      const raw = blocksToText(event.data.content)
      for (const rel of extractPromptPaths(raw, workspaceRoot)) {
        seeds.push({ node: brandString<CanvasNodeId>(`mod:${rel}`), weight: 3.5 })
      }
      const clusters = extractQueryClusters(raw, 3)
      for (const [idx, query] of clusters.entries()) {
        seeds.push({ query, weight: Math.max(1.5, 3.0 - idx * 0.5) })
      }
      continue
    }

    if (!capturedTodos && event.type === 'todo/write') {
      capturedTodos = true
      const activeText = event.data.todos
        .filter(t => t.status === 'in_progress' || t.status === 'pending')
        .map(t => t.content)
        .join(' ')
      const query = extractQueryClusters(activeText, 1)[0]
      if (query !== undefined) seeds.push({ query, weight: 2.5 })
      continue
    }

    if (!capturedGoal && event.type === 'goal/change') {
      capturedGoal = true
      const rawGoal = JSON.stringify(event.data)
      const query = extractQueryClusters(rawGoal, 1)[0]
      if (query !== undefined) seeds.push({ query, weight: 2.5 })
      continue
    }

    if (stepsBack <= 6 && event.type === 'tool/result') {
      const decay = Math.pow(0.78, stepsBack)
      const text = blocksToText(event.data.message.content)
      for (const rel of extractDiagnosticPaths(text, workspaceRoot)) {
        seeds.push({ node: brandString<CanvasNodeId>(`mod:${rel}`), weight: 4.0 * decay })
      }
    }
  }

  return seeds
}
