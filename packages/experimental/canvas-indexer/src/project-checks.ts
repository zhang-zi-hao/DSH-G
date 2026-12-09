/**
 * Zero-subprocess static discovery of build, lint, typecheck, and test entry points from
 * workspace manifests (`package.json`, lockfiles, `pyproject.toml`, `pytest.ini`, `setup.cfg`,
 * `tox.ini`, `Cargo.toml`, `go.mod`, `CMakeLists.txt`) with strict workspace-root confinement.
 *
 * @module @deepseek-ai/dsh-canvas-indexer/project-checks
 */

import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { CanvasError, type CanvasProjectCheck } from '@deepseek-ai/dsh-canvas'
import { defined } from './facts.ts'

/** Discovered static verification commands and manifest diagnostics for one workspace directory. */
export interface ProjectCheckLocation {
  /** Workspace-relative POSIX directory (`'.'` for workspace root). */
  readonly directory: string
  /** Verification commands discovered for this directory, ordered deterministically. */
  readonly checks: readonly CanvasProjectCheck[]
  /** Static manifest or lockfile diagnostics preventing unambiguous check discovery. */
  readonly issues: readonly string[]
}

/** Precomputed in-memory project-check index for a workspace, supporting O(depth) block lookup. */
export interface WorkspaceProjectChecksIndex {
  /** Check locations keyed by workspace-relative POSIX directory (`'.'` or `'packages/foo'`). */
  readonly byDirectory: ReadonlyMap<string, ProjectCheckLocation>
  /** Resolve the nearest ancestor location (self or enclosing directory) with checks or issues. */
  resolveForDirectory(dir: string): ProjectCheckLocation | undefined
}

interface ManagerRef {
  readonly manager: 'npm' | 'pnpm' | 'yarn' | 'bun'
  readonly source: string
}

const LOCKFILES: ReadonlyArray<readonly [ManagerRef['manager'], string]> = [
  ['pnpm', 'pnpm-lock.yaml'],
  ['yarn', 'yarn.lock'],
  ['npm', 'npm-shrinkwrap.json'],
  ['npm', 'package-lock.json'],
  ['bun', 'bun.lock'],
  ['bun', 'bun.lockb'],
]

const CONTENT_MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'setup.cfg',
  'tox.ini',
  'cmakelists.txt',
])

const PRESENCE_MANIFEST_NAMES = new Set([
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'pytest.ini',
  'cargo.toml',
  'go.mod',
])

const INSPECTED_FILENAMES: readonly string[] = [
  'package.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'pytest.ini',
  'setup.cfg',
  'tox.ini',
  'CMakeLists.txt',
]

const MAX_MANIFEST_BYTES = 262_144
const VERIFICATION_SCRIPT_RE = /^(?:test|check|build|lint|typecheck)(?::[A-Za-z0-9:._-]*)?$/u
const CMAKE_TEST_RE = /\b(?:enable_testing|add_test)\s*\(/iu

/**
 * Return whether a lowercase filename's text content is needed for static project-check discovery.
 * @param lowerName - lowercase file basename.
 * @returns `true` when the file content should be read during workspace discovery.
 */
export function isProjectCheckManifestFilename(lowerName: string): boolean {
  return CONTENT_MANIFEST_NAMES.has(lowerName)
}

/**
 * Return whether a lowercase filename's existence alone (without reading bytes) informs check discovery.
 * @param lowerName - lowercase file basename.
 * @returns `true` for lockfiles and marker manifests (`pytest.ini`, `Cargo.toml`, `go.mod`).
 */
export function isProjectCheckPresenceFilename(lowerName: string): boolean {
  return PRESENCE_MANIFEST_NAMES.has(lowerName)
}

/**
 * Return whether an npm script name is a safe verification command (`test`, `check`, `build`, `lint`,
 * `typecheck`, or a colon-namespaced variant containing only ASCII identifier/punctuation characters).
 * @param name - `package.json` script key.
 * @returns `true` when the script is eligible for static check discovery.
 */
export function isVerificationScript(name: string): boolean {
  return VERIFICATION_SCRIPT_RE.test(name)
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function joinRelPosix(dir: string, name: string): string {
  return dir === '.' ? name : `${dir}/${name}`
}

/**
 * Return whether `candidate` resolves outside `root` using normalized relative-path inspection.
 * Allows valid in-workspace names starting with `..` (such as `..config/package.json`) while
 * rejecting `..`, `../...`, and cross-drive/absolute escapes.
 * @param root - canonical or resolved workspace root path.
 * @param candidate - canonical or resolved target path.
 * @returns `true` when `candidate` is outside `root`.
 */
export function isPathOutsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  if (isAbsolute(rel)) return true
  const posixRel = rel.replaceAll('\\', '/')
  return posixRel === '..' || posixRel.startsWith('../')
}

function isInsideCanonicalRoot(canonicalRoot: string, canonicalCandidate: string): boolean {
  return !isPathOutsideRoot(canonicalRoot, canonicalCandidate)
}

function stripInlineComment(line: string): string {
  let inSingle = false
  let inDouble = false
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble
      continue
    }
    if (!inDouble && ch === '\'') {
      inSingle = !inSingle
      continue
    }
    if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function inspectPyprojectToml(rawText: string): { readonly hasPytest: boolean; readonly error?: string } {
  const lines = stripBom(rawText).split(/\r\n|\r|\n/u)
  let currentSection = ''
  let hasPytest = false
  let bracketDepth = 0
  let multiQuote: '"""' | '\'\'\'' | null = null

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = defined(lines[lineIdx])
    let scanLine: string
    if (multiQuote !== null) {
      const closeIdx = rawLine.indexOf(multiQuote)
      if (closeIdx === -1) continue
      multiQuote = null
      scanLine = stripInlineComment(rawLine.slice(closeIdx + 3)).trim()
      if (scanLine.length === 0) continue
    } else {
      scanLine = stripInlineComment(rawLine).trim()
      if (scanLine.length === 0) continue

      if (bracketDepth === 0 && scanLine.startsWith('[')) {
        const isArrayTable = scanLine.startsWith('[[')
        const closeToken = isArrayTable ? ']]' : ']'
        if (!scanLine.endsWith(closeToken)) {
          return { hasPytest: false, error: `unclosed table header at line ${String(lineIdx + 1)}` }
        }
        const inner = scanLine.slice(isArrayTable ? 2 : 1, -closeToken.length).trim()
        if (inner.length === 0) {
          return { hasPytest: false, error: `empty table header at line ${String(lineIdx + 1)}` }
        }
        const segments = inner.split('.').map(s => s.trim().replace(/^["']|["']$/gu, ''))
        if (segments.some(s => s.length === 0)) {
          return { hasPytest: false, error: `invalid table header at line ${String(lineIdx + 1)}` }
        }
        currentSection = segments.join('.')
        if (currentSection === 'tool.pytest' || currentSection.startsWith('tool.pytest.')) {
          hasPytest = true
        }
        continue
      }

      if (bracketDepth === 0) {
        const eqIdx = scanLine.indexOf('=')
        if (eqIdx <= 0) {
          return { hasPytest: false, error: `expected key = value at line ${String(lineIdx + 1)}` }
        }
        const key = scanLine.slice(0, eqIdx).trim().replace(/^["']|["']$/gu, '')
        if (currentSection === 'tool' && (key === 'pytest' || key.startsWith('pytest.'))) {
          hasPytest = true
        }
        if (currentSection === '' && (key === 'tool.pytest' || key.startsWith('tool.pytest.'))) {
          hasPytest = true
        }
      }
    }

    let inSingle = false
    let inDouble = false
    let escaped = false
    for (let i = 0; i < scanLine.length; i += 1) {
      const ch = scanLine[i]
      if (escaped) {
        escaped = false
        continue
      }
      if (inDouble && ch === '\\') {
        escaped = true
        continue
      }
      if (!inSingle && !inDouble) {
        const tri = scanLine.slice(i, i + 3)
        if (tri === '"""' || tri === '\'\'\'') {
          const restClose = scanLine.indexOf(tri, i + 3)
          if (restClose === -1) {
            multiQuote = tri
            break
          }
          i = restClose + 2
          continue
        }
      }
      if (!inSingle && ch === '"') inDouble = !inDouble
      else if (!inDouble && ch === '\'') inSingle = !inSingle
      else if (!inSingle && !inDouble) {
        if (ch === '[' || ch === '{') bracketDepth += 1
        else if (ch === ']' || ch === '}') bracketDepth = Math.max(0, bracketDepth - 1)
      }
    }
    if (inSingle || inDouble) {
      return { hasPytest: false, error: `unterminated string at line ${String(lineIdx + 1)}` }
    }
  }

  return { hasPytest }
}

function hasIniSection(rawText: string, sectionHeader: string): boolean {
  const lines = stripBom(rawText).split(/\r\n|\r|\n/u)
  for (const line of lines) {
    if (line.trim() === sectionHeader) return true
  }
  return false
}

function hasCmakeTests(rawText: string): boolean {
  const lines = stripBom(rawText).split(/\r\n|\r|\n/u)
  for (const line of lines) {
    const hash = line.indexOf('#')
    const code = hash === -1 ? line : line.slice(0, hash)
    if (CMAKE_TEST_RE.test(code)) return true
  }
  return false
}

interface DirEvaluationInput {
  readonly dir: string
  readonly fileMap: ReadonlyMap<string, string>
  readonly textOf: (name: string) => string | undefined
  readonly inheritedManager: ManagerRef | undefined
}

interface DirEvaluationResult {
  readonly location: ProjectCheckLocation | undefined
  readonly nextManager: ManagerRef | undefined
}

function evaluateDirectory(input: DirEvaluationInput): DirEvaluationResult {
  const { dir, fileMap, textOf } = input
  let nextManager = input.inheritedManager
  const checks: CanvasProjectCheck[] = []
  const issues: string[] = []

  const checkedScripts: string[] = []
  let declaredManager: ManagerRef | undefined
  const pkgName = fileMap.get('package.json')
  if (pkgName !== undefined) {
    const rawPkg = textOf(pkgName)
    if (rawPkg !== undefined) {
      let parsed: unknown
      let parseOk = false
      try {
        parsed = JSON.parse(stripBom(rawPkg))
        parseOk = true
      } catch (error) {
        issues.push(`Invalid package.json: ${(error as Error).message}`)
      }
      if (parseOk) {
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const pkg = parsed as Record<string, unknown>
          if (typeof pkg.packageManager === 'string') {
            const mgr = pkg.packageManager.split('@')[0]
            if (mgr === 'npm' || mgr === 'pnpm' || mgr === 'yarn' || mgr === 'bun') {
              declaredManager = { manager: mgr, source: joinRelPosix(dir, pkgName) }
            } else {
              issues.push('Unrecognized packageManager in package.json')
            }
          }
          if (typeof pkg.scripts === 'object' && pkg.scripts !== null && !Array.isArray(pkg.scripts)) {
            const scripts = pkg.scripts as Record<string, unknown>
            for (const [name, body] of Object.entries(scripts)) {
              if (isVerificationScript(name) && typeof body === 'string') {
                checkedScripts.push(name)
              }
            }
            checkedScripts.sort()
          }
        } else {
          issues.push('package.json must contain an object')
        }
      }
    }
  }

  const lockManagers = new Map<ManagerRef['manager'], string>()
  for (const [mgr, lockName] of LOCKFILES) {
    const actualName = fileMap.get(lockName)
    if (actualName !== undefined && !lockManagers.has(mgr)) {
      lockManagers.set(mgr, actualName)
    }
  }

  if (declaredManager !== undefined) {
    nextManager = declaredManager
  } else if (lockManagers.size === 1 && issues.length === 0) {
    const [mgr, lockFile] = defined([...lockManagers.entries()][0])
    nextManager = { manager: mgr, source: joinRelPosix(dir, lockFile) }
  } else if (lockManagers.size > 1 || issues.length > 0) {
    nextManager = undefined
    if (lockManagers.size > 1) {
      issues.push('Conflicting package-manager lockfiles; check the repository instructions')
    }
  }

  if (nextManager !== undefined) {
    for (const scriptName of checkedScripts) {
      checks.push({
        argv: [nextManager.manager, 'run', scriptName],
        cwd: dir,
        source: joinRelPosix(dir, defined(pkgName)),
        managerSource: nextManager.source,
      })
    }
  }

  const cargoName = fileMap.get('cargo.toml')
  if (cargoName !== undefined) {
    checks.push({ argv: ['cargo', 'test'], cwd: dir, source: joinRelPosix(dir, cargoName) })
  }

  const goModName = fileMap.get('go.mod')
  if (goModName !== undefined) {
    checks.push({ argv: ['go', 'test', './...'], cwd: dir, source: joinRelPosix(dir, goModName) })
  }

  const cmakeName = fileMap.get('cmakelists.txt')
  if (cmakeName !== undefined) {
    const cmakeSource = joinRelPosix(dir, cmakeName)
    checks.push({ argv: ['cmake', '--build', 'build'], cwd: dir, source: cmakeSource })
    const cmakeText = textOf(cmakeName)
    if (cmakeText !== undefined && hasCmakeTests(cmakeText)) {
      checks.push({ argv: ['ctest', '--test-dir', 'build', '--output-on-failure'], cwd: dir, source: cmakeSource })
    }
  }

  let pytestConfig: string | undefined = fileMap.get('pytest.ini')
  if (pytestConfig === undefined) {
    const pyprojectName = fileMap.get('pyproject.toml')
    if (pyprojectName !== undefined) {
      const pyText = textOf(pyprojectName)
      if (pyText !== undefined) {
        const res = inspectPyprojectToml(pyText)
        if (res.error !== undefined) {
          issues.push(`Invalid pyproject.toml: ${res.error}`)
        } else if (res.hasPytest) {
          pytestConfig = pyprojectName
        }
      }
    }
  }
  if (pytestConfig === undefined) {
    for (const [lowerFile, section] of [['setup.cfg', '[tool:pytest]'], ['tox.ini', '[pytest]']] as const) {
      const actualName = fileMap.get(lowerFile)
      if (actualName !== undefined) {
        const text = textOf(actualName)
        if (text !== undefined && hasIniSection(text, section)) {
          pytestConfig = actualName
          break
        }
      }
    }
  }
  if (pytestConfig !== undefined) {
    checks.push({ argv: ['python', '-m', 'pytest'], cwd: dir, source: joinRelPosix(dir, pytestConfig) })
  }

  const location = checks.length > 0 || issues.length > 0
    ? { directory: dir, checks, issues }
    : undefined
  return { location, nextManager }
}

function dirDepth(dir: string): number {
  if (dir === '.') return 0
  let depth = 1
  for (let i = 0; i < dir.length; i += 1) {
    if (dir[i] === '/') depth += 1
  }
  return depth
}

function parentPosixDir(dir: string): string | undefined {
  if (dir === '.') return undefined
  const slash = dir.lastIndexOf('/')
  return slash <= 0 ? '.' : dir.slice(0, slash)
}

/**
 * Pure, zero-I/O static project-check discovery across all discovered workspace manifests and
 * lockfiles. Computes inherited package managers in a single top-down pass so per-block lookup
 * runs in O(directory depth).
 * @param manifests - discovered manifest file contents (`relPosixPath -> utf8Text`).
 * @param presentFiles - optional set of discovered workspace-relative POSIX paths (for lockfiles/markers without reading their bytes).
 * @returns indexed {@link WorkspaceProjectChecksIndex}.
 */
export function discoverWorkspaceProjectChecks(
  manifests: ReadonlyMap<string, string>,
  presentFiles?: ReadonlySet<string>,
): WorkspaceProjectChecksIndex {
  const filesByDir = new Map<string, Map<string, string>>()
  const registerPath = (relPath: string): void => {
    const base = posix.basename(relPath)
    const lower = base.toLowerCase()
    if (!CONTENT_MANIFEST_NAMES.has(lower) && !PRESENCE_MANIFEST_NAMES.has(lower)) return
    const dir = posix.dirname(relPath)
    let bucket = filesByDir.get(dir)
    if (bucket === undefined) {
      bucket = new Map<string, string>()
      filesByDir.set(dir, bucket)
    }
    bucket.set(lower, base)
  }

  for (const relPath of manifests.keys()) registerPath(relPath)
  if (presentFiles !== undefined) {
    for (const relPath of presentFiles) registerPath(relPath)
  }

  const sortedDirs = [...filesByDir.keys()].sort((a, b) => dirDepth(a) - dirDepth(b) || a.localeCompare(b))
  const managerByDir = new Map<string, ManagerRef | undefined>()
  const byDirectory = new Map<string, ProjectCheckLocation>()

  for (const dir of sortedDirs) {
    let inheritedManager: ManagerRef | undefined
    let ancestor = parentPosixDir(dir)
    while (ancestor !== undefined) {
      if (managerByDir.has(ancestor)) {
        inheritedManager = managerByDir.get(ancestor)
        break
      }
      ancestor = parentPosixDir(ancestor)
    }

    const fileMap = defined(filesByDir.get(dir))
    const { location, nextManager } = evaluateDirectory({
      dir,
      fileMap,
      textOf: name => manifests.get(joinRelPosix(dir, name)),
      inheritedManager,
    })
    managerByDir.set(dir, nextManager)
    if (location !== undefined) {
      byDirectory.set(dir, location)
    }
  }

  return {
    byDirectory,
    resolveForDirectory(rawDir: string): ProjectCheckLocation | undefined {
      const normalized = posix.normalize(rawDir).replace(/^\/+|\/+$/gu, '')
      let cur: string | undefined = normalized === '' ? '.' : normalized
      while (cur !== undefined) {
        const hit = byDirectory.get(cur)
        if (hit !== undefined) return hit
        cur = parentPosixDir(cur)
      }
      return undefined
    },
  }
}

/**
 * Inspect workspace manifests from `targetPath` upward to `workspaceRoot` without spawning
 * subprocesses, enforcing canonical symlink confinement within `workspaceRoot`.
 * @param workspaceRoot - workspace root directory path.
 * @param targetPath - optional file or directory inside `workspaceRoot` (defaults to `workspaceRoot`).
 * @param signal - optional cooperative cancellation signal.
 * @returns nearest-first array of {@link ProjectCheckLocation} entries containing checks or issues.
 * @throws {CanvasError} `CANVAS_WORKSPACE_NOT_FOUND`, `CANVAS_SOURCE_NOT_FOUND`, or `CANVAS_SOURCE_OUT_OF_WORKSPACE`.
 */
export async function inspectProjectChecks(
  workspaceRoot: string,
  targetPath?: string,
  signal?: AbortSignal,
): Promise<readonly ProjectCheckLocation[]> {
  signal?.throwIfAborted()
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(resolve(workspaceRoot))
    const rootInfo = await stat(canonicalRoot)
    if (!rootInfo.isDirectory()) {
      throw new CanvasError(`workspaceRoot "${workspaceRoot}" is not a directory`, 'CANVAS_WORKSPACE_NOT_FOUND')
    }
  } catch (error) {
    if (error instanceof CanvasError) throw error
    throw new CanvasError(`workspaceRoot "${workspaceRoot}" does not exist`, 'CANVAS_WORKSPACE_NOT_FOUND', { cause: error })
  }

  const rawTarget = targetPath === undefined ? canonicalRoot : resolve(canonicalRoot, targetPath)
  let canonicalTarget: string
  let targetInfo: Awaited<ReturnType<typeof stat>>
  try {
    canonicalTarget = await realpath(rawTarget)
    targetInfo = await stat(canonicalTarget)
  } catch (error) {
    throw new CanvasError(
      `target path "${rawTarget}" does not exist`,
      'CANVAS_SOURCE_NOT_FOUND',
      { cause: error },
    )
  }

  if (!isInsideCanonicalRoot(canonicalRoot, canonicalTarget)) {
    throw new CanvasError(
      `target path "${rawTarget}" resolves outside workspace "${canonicalRoot}"`,
      'CANVAS_SOURCE_OUT_OF_WORKSPACE',
    )
  }

  const leafDir = targetInfo.isFile() ? dirname(canonicalTarget) : canonicalTarget
  const relFromRoot = relative(canonicalRoot, leafDir)
  const ancestorDirs: string[] = [canonicalRoot]
  if (relFromRoot.length > 0) {
    let cur = canonicalRoot
    for (const seg of relFromRoot.split(/[\\/]/u)) {
      cur = join(cur, seg)
      ancestorDirs.push(cur)
    }
  }

  const locations: ProjectCheckLocation[] = []
  let inheritedManager: ManagerRef | undefined

  for (const absDir of ancestorDirs) {
    signal?.throwIfAborted()
    const relRaw = relative(canonicalRoot, absDir).replaceAll('\\', '/')
    const relDir = relRaw.length === 0 ? '.' : relRaw
    const fileMap = new Map<string, string>()
    const texts = new Map<string, string>()

    for (const name of INSPECTED_FILENAMES) {
      const candidate = join(absDir, name)
      let realFile: string
      let fileInfo: Awaited<ReturnType<typeof stat>>
      try {
        realFile = await realpath(candidate)
        fileInfo = await stat(realFile)
      } catch (_missing) {
        // Absent or dangling manifest symlink is skipped cleanly.
        continue
      }
      if (!fileInfo.isFile() || !isInsideCanonicalRoot(canonicalRoot, realFile)) continue
      const lower = name.toLowerCase()
      fileMap.set(lower, name)
      if (CONTENT_MANIFEST_NAMES.has(lower) && fileInfo.size <= MAX_MANIFEST_BYTES) {
        texts.set(name, await readFile(realFile, { encoding: 'utf8', ...(signal === undefined ? {} : { signal }) }))
      }
    }

    if (fileMap.size === 0) continue

    const { location, nextManager } = evaluateDirectory({
      dir: relDir,
      fileMap,
      textOf: name => texts.get(name),
      inheritedManager,
    })
    inheritedManager = nextManager
    if (location !== undefined) {
      locations.push(location)
    }
  }

  locations.reverse()
  return locations
}
