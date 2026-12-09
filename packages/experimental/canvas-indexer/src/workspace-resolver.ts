/**
 * Workspace-level manifest and module-specifier resolver across TypeScript/Node monorepos
 * (`package.json` `exports`, `tsconfig.json` `paths`), Python (`pyproject.toml` / `src/`),
 * Go (`go.mod`), Rust (`Cargo.toml`), and C/C++ + CMake (`CMakeLists.txt` targets and headers).
 *
 * @module @deepseek-ai/dsh-canvas-indexer/workspace-resolver
 */

import { posix } from 'node:path'
import ts from 'typescript'
import { defined, type FileFacts } from './facts.ts'

/** Raw manifest file contents discovered in a workspace root (`relPosixPath -> utf8Text`). */
export type WorkspaceManifestMap = ReadonlyMap<string, string>

interface TsPathPattern {
  readonly ownerDir: string
  readonly baseDir: string
  readonly prefix: string
  readonly suffix: string
  readonly hasWildcard: boolean
  readonly targets: readonly string[]
}

interface PackageExportRule {
  readonly pkgRoot: string
  readonly subpathPrefix: string
  readonly subpathSuffix: string
  readonly hasWildcard: boolean
  readonly targetRel: string
}

/** Pre-indexed lookup tables resolving relative, workspace-package, alias, and build-target specifiers. */
export interface WorkspaceModuleResolver {
  readonly paths: ReadonlySet<string>
  resolve(importerPath: string, specifier: string): string | undefined
}

function stripExtAndTryCandidates(baseNoExt: string, paths: ReadonlySet<string>): string | undefined {
  const clean = posix.normalize(baseNoExt)
  const stripped = clean.replace(/\.(?:d\.ts|js|jsx|mjs|cjs|ts|tsx|mts|cts)$/u, '')
  const candidates = [
    clean,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${stripped}.mjs`,
    `${stripped}.py`,
    `${stripped}.pyi`,
    `${stripped}.rs`,
    `${stripped}.go`,
    posix.join(stripped, 'index.ts'),
    posix.join(stripped, 'index.tsx'),
    posix.join(stripped, 'index.js'),
    posix.join(stripped, '__init__.py'),
    posix.join(stripped, 'mod.rs'),
    posix.join(stripped, 'lib.rs'),
  ]
  for (const c of candidates) {
    if (paths.has(c)) return c
  }
  // Map built output conventions (`pkg/lib/foo` or `pkg/dist/foo`) back to `pkg/src/foo`.
  const srcMapped = stripped.replace(/(^|\/)(?:lib|dist|build|out)(?:\/types)?(\/|$)/u, '$1src$2')
  if (srcMapped !== stripped) {
    for (const ext of ['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js']) {
      const candidate = posix.normalize(`${srcMapped}${ext}`)
      if (paths.has(candidate)) return candidate
    }
  }
  return undefined
}

function extractFirstExportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>
    for (const key of ['source', 'import', 'default', 'types', 'require']) {
      if (rec[key] !== undefined) {
        const hit = extractFirstExportTarget(rec[key])
        if (hit !== undefined) return hit
      }
    }
    for (const v of Object.values(rec)) {
      const hit = extractFirstExportTarget(v)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function parsePackageJsonExports(
  pkgDir: string,
  rawJson: string,
  exactPkgRules: Map<string, string[]>,
  wildcardPkgRules: PackageExportRule[],
  pkgDirByName: Map<string, string>,
): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (_invalidJson) {
    // Malformed user package.json files are skipped without aborting workspace indexing.
    return
  }
  if (typeof parsed !== 'object' || parsed === null) return
  const manifest = parsed as Record<string, unknown>
  const pkgName = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  if (pkgName.length === 0) return
  pkgDirByName.set(pkgName, pkgDir)

  const pushExact = (spec: string, relTarget: string): void => {
    const joined = pkgDir === '.' ? relTarget : posix.join(pkgDir, relTarget)
    const list = exactPkgRules.get(spec) ?? []
    list.push(posix.normalize(joined))
    exactPkgRules.set(spec, list)
  }

  const exportsField = manifest.exports
  if (typeof exportsField === 'string') {
    pushExact(pkgName, exportsField)
  } else if (typeof exportsField === 'object' && exportsField !== null && !Array.isArray(exportsField)) {
    const entries = Object.entries(exportsField as Record<string, unknown>)
    const hasSubpathKeys = entries.some(([k]) => k === '.' || k.startsWith('./'))
    if (hasSubpathKeys) {
      for (const [subKey, subVal] of entries) {
        const target = extractFirstExportTarget(subVal)
        if (target === undefined) continue
        if (subKey === '.') {
          pushExact(pkgName, target)
        } else if (subKey.startsWith('./')) {
          const fullKey = `${pkgName}/${subKey.slice(2)}`
          const starIdx = fullKey.indexOf('*')
          if (starIdx >= 0) {
            wildcardPkgRules.push({
              pkgRoot: pkgDir,
              subpathPrefix: fullKey.slice(0, starIdx),
              subpathSuffix: fullKey.slice(starIdx + 1),
              hasWildcard: true,
              targetRel: target,
            })
          } else {
            pushExact(fullKey, target)
          }
        }
      }
    } else {
      const rootTarget = extractFirstExportTarget(exportsField)
      if (rootTarget !== undefined) pushExact(pkgName, rootTarget)
    }
  }

  for (const fallbackField of ['module', 'main', 'types']) {
    const val = manifest[fallbackField]
    if (typeof val === 'string' && val.trim().length > 0) {
      pushExact(pkgName, val.trim())
    }
  }
  // Always include standard `src/index` and root `index` fallbacks for source-plane packages.
  pushExact(pkgName, 'src/index.ts')
  pushExact(pkgName, 'index.ts')
}

function getParsedTsconfig(
  configRelPath: string,
  rawJson: string,
  cache: Map<string, { readonly cfg: Record<string, unknown> | null }>,
): Record<string, unknown> | null {
  const cached = cache.get(configRelPath)
  if (cached !== undefined) return cached.cfg
  const parsed = ts.parseConfigFileTextToJson(configRelPath, rawJson)
  const cfg = parsed.error !== undefined || typeof parsed.config !== 'object' || parsed.config === null
    ? null
    : (parsed.config as Record<string, unknown>)
  cache.set(configRelPath, { cfg })
  return cfg
}

function hasStrictlyIntermediateTsconfig(
  parentDir: string,
  leafOwnerDir: string,
  tsconfigDirs: ReadonlySet<string>,
): boolean {
  let cur = posix.dirname(leafOwnerDir)
  while (cur !== '.' && cur !== parentDir) {
    if (tsconfigDirs.has(cur)) return true
    cur = posix.dirname(cur)
  }
  return false
}

function parseTsconfigPaths(
  configRelPath: string,
  rawJson: string,
  allManifests: WorkspaceManifestMap,
  tsconfigDirs: ReadonlySet<string>,
  parsedCache: Map<string, { readonly cfg: Record<string, unknown> | null }>,
  seenRuleKeys: Set<string>,
  patterns: TsPathPattern[],
  leafOwnerDir = posix.dirname(configRelPath),
  visited = new Set<string>(),
  childBaseDirOverride?: string,
): void {
  if (visited.has(configRelPath)) return
  visited.add(configRelPath)
  const cfg = getParsedTsconfig(configRelPath, rawJson, parsedCache)
  if (cfg === null) return
  const cfgDir = posix.dirname(configRelPath)

  const extendsList = typeof cfg.extends === 'string'
    ? [cfg.extends]
    : Array.isArray(cfg.extends)
      ? cfg.extends.filter((x): x is string => typeof x === 'string')
      : []

  const compilerOptions = typeof cfg.compilerOptions === 'object' && cfg.compilerOptions !== null
    ? (cfg.compilerOptions as Record<string, unknown>)
    : undefined

  const explicitBaseUrl = compilerOptions !== undefined && typeof compilerOptions.baseUrl === 'string'
    ? posix.normalize(posix.join(cfgDir === '.' ? '' : cfgDir, compilerOptions.baseUrl))
    : undefined
  const effectiveBaseOverride = childBaseDirOverride ?? explicitBaseUrl

  // Evaluate child compilerOptions.paths BEFORE inherited parent paths so child overrides win!
  if (compilerOptions !== undefined) {
    const baseDir = effectiveBaseOverride ?? posix.normalize(cfgDir === '.' ? '.' : cfgDir)
    const pathsObj = compilerOptions.paths
    if (typeof pathsObj === 'object' && pathsObj !== null && !Array.isArray(pathsObj)) {
      for (const [pattern, rawTargets] of Object.entries(pathsObj as Record<string, unknown>)) {
        if (!Array.isArray(rawTargets)) continue
        const targets = rawTargets.filter((t): t is string => typeof t === 'string')
        if (targets.length === 0) continue
        const star = pattern.indexOf('*')
        const ruleKey = `${leafOwnerDir}\0${baseDir}\0${pattern}\0${targets.join('\0')}`
        if (seenRuleKeys.has(ruleKey)) continue
        seenRuleKeys.add(ruleKey)
        if (star === -1) {
          patterns.push({ ownerDir: leafOwnerDir, baseDir, prefix: pattern, suffix: '', hasWildcard: false, targets })
        } else {
          patterns.push({
            ownerDir: leafOwnerDir,
            baseDir,
            prefix: pattern.slice(0, star),
            suffix: pattern.slice(star + 1),
            hasWildcard: true,
            targets,
          })
        }
      }
    }
  }

  for (const extSpec of extendsList) {
    if (!extSpec.startsWith('.')) continue
    const parentBase = posix.normalize(posix.join(cfgDir === '.' ? '' : cfgDir, extSpec))
    const parentPath = allManifests.has(parentBase) ? parentBase : `${parentBase}.json`
    const parentRaw = allManifests.get(parentPath)
    if (parentRaw === undefined) continue
    const parentDir = posix.dirname(parentPath)
    const parentBaseName = posix.basename(parentPath)
    const isTopLevelTsconfig = parentBaseName.startsWith('tsconfig') && parentBaseName.endsWith('.json')
    const parentEnclosesLeaf = parentDir === '.' || leafOwnerDir.startsWith(`${parentDir}/`) || leafOwnerDir === parentDir
    if (
      effectiveBaseOverride === undefined
      && isTopLevelTsconfig
      && parentEnclosesLeaf
      && !hasStrictlyIntermediateTsconfig(parentDir, leafOwnerDir, tsconfigDirs)
    ) {
      continue
    }
    parseTsconfigPaths(
      parentPath,
      parentRaw,
      allManifests,
      tsconfigDirs,
      parsedCache,
      seenRuleKeys,
      patterns,
      leafOwnerDir,
      visited,
      effectiveBaseOverride,
    )
  }
}

function matchTsPattern(
  pat: TsPathPattern,
  specifier: string,
  paths: ReadonlySet<string>,
): string | undefined {
  if (!pat.hasWildcard && specifier === pat.prefix) {
    for (const target of pat.targets) {
      const joined = pat.baseDir === '.' ? target : posix.join(pat.baseDir, target)
      const hit = stripExtAndTryCandidates(joined, paths)
      if (hit !== undefined) return hit
    }
  } else if (pat.hasWildcard && specifier.startsWith(pat.prefix) && specifier.endsWith(pat.suffix)) {
    const starMatch = specifier.slice(pat.prefix.length, specifier.length - pat.suffix.length)
    for (const target of pat.targets) {
      const replaced = target.replaceAll('*', starMatch)
      const joined = pat.baseDir === '.' ? replaced : posix.join(pat.baseDir, replaced)
      const hit = stripExtAndTryCandidates(joined, paths)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

/**
 * Build a fast multi-language module & target resolver for all indexed files and workspace manifests.
 * @param files - sorted indexed file facts.
 * @param manifests - optional discovered manifest contents (`package.json`, `tsconfig*.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`).
 * @returns deterministic workspace module resolver.
 */
export function buildWorkspaceResolver(
  files: readonly FileFacts[],
  manifests: WorkspaceManifestMap = new Map(),
): WorkspaceModuleResolver {
  const sortedPaths = files.map(f => f.path)
  const paths = new Set(sortedPaths)
  const byBasename = new Map<string, string[]>()
  const byDir = new Map<string, string>()
  const byDirSuffix = new Map<string, string>()
  const cmakeTargets = new Map<string, string>()
  const cmakeIncludeDirs = new Set<string>()

  for (const file of files) {
    const known = file.path
    const base = posix.basename(known)
    const bucket = byBasename.get(base)
    if (bucket === undefined) byBasename.set(base, [known])
    else bucket.push(known)

    const dir = posix.dirname(known)
    if (dir !== '.') {
      if (!byDir.has(dir)) byDir.set(dir, known)
      let suffix = dir
      for (;;) {
        if (!byDirSuffix.has(suffix)) byDirSuffix.set(suffix, known)
        const slash = suffix.indexOf('/')
        if (slash === -1) break
        suffix = suffix.slice(slash + 1)
      }
    }

    if (file.language === 'cmake') {
      for (const sym of file.symbols) {
        if (sym.kind === 'class' && !cmakeTargets.has(sym.name)) {
          cmakeTargets.set(sym.name, file.path)
        }
      }
      for (const imp of file.imports) {
        if (imp.specifier.startsWith('cmake_inc:')) {
          const incDir = imp.specifier.slice('cmake_inc:'.length)
          if (incDir !== '.') cmakeIncludeDirs.add(incDir)
        }
      }
    }
  }

  const exactPkgRules = new Map<string, string[]>()
  const wildcardPkgRules: PackageExportRule[] = []
  const pkgDirByName = new Map<string, string>()
  const tsPatterns: TsPathPattern[] = []
  const parsedTsCache = new Map<string, { readonly cfg: Record<string, unknown> | null }>()
  const seenTsRuleKeys = new Set<string>()
  const rustCrates = new Map<string, string>()
  const goModules: Array<{ prefix: string; dir: string }> = []
  const pythonPkgDirs = new Map<string, string>()

  const sortedManifestEntries = [...manifests.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const tsconfigDirs = new Set<string>()
  for (const [manifestPath] of sortedManifestEntries) {
    const base = posix.basename(manifestPath)
    if (base.startsWith('tsconfig') && base.endsWith('.json')) {
      tsconfigDirs.add(posix.dirname(manifestPath))
    }
  }

  for (const [manifestPath, rawText] of sortedManifestEntries) {
    const base = posix.basename(manifestPath)
    const dir = posix.dirname(manifestPath)
    if (base === 'package.json') {
      parsePackageJsonExports(dir, rawText, exactPkgRules, wildcardPkgRules, pkgDirByName)
    } else if (base.startsWith('tsconfig') && base.endsWith('.json')) {
      parseTsconfigPaths(manifestPath, rawText, manifests, tsconfigDirs, parsedTsCache, seenTsRuleKeys, tsPatterns)
    } else if (base === 'Cargo.toml') {
      const nameMatch = /\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/mu.exec(rawText)
      if (nameMatch?.[1] !== undefined) {
        const crateIdent = nameMatch[1].replaceAll('-', '_')
        rustCrates.set(crateIdent, dir)
      }
    } else if (base === 'go.mod') {
      const modMatch = /^\s*module\s+(\S+)/mu.exec(rawText)
      if (modMatch?.[1] !== undefined) {
        goModules.push({ prefix: modMatch[1], dir })
      }
    } else if (base === 'pyproject.toml') {
      const pyMatch = /^\s*name\s*=\s*["']([^"']+)["']/mu.exec(rawText)
      if (pyMatch?.[1] !== undefined) {
        const pyIdent = pyMatch[1].trim().replaceAll('-', '_')
        const srcCandidate = dir === '.' ? `src/${pyIdent}` : `${dir}/src/${pyIdent}`
        const flatCandidate = dir === '.' ? pyIdent : `${dir}/${pyIdent}`
        pythonPkgDirs.set(pyIdent, byDir.has(srcCandidate) ? srcCandidate : flatCandidate)
      }
    }
  }

  // Order longer `ownerDir` prefixes first so nested package tsconfigs take priority over ancestor tsconfigs.
  tsPatterns.sort((a, b) => {
    const aDepth = a.ownerDir === '.' ? 0 : a.ownerDir.length
    const bDepth = b.ownerDir === '.' ? 0 : b.ownerDir.length
    return bDepth - aDepth
  })

  const exactTsPatterns = new Map<string, TsPathPattern[]>()
  const wildcardTsPatterns: TsPathPattern[] = []
  for (const pat of tsPatterns) {
    if (!pat.hasWildcard) {
      const list = exactTsPatterns.get(pat.prefix)
      if (list === undefined) exactTsPatterns.set(pat.prefix, [pat])
      else list.push(pat)
    } else {
      wildcardTsPatterns.push(pat)
    }
  }

  const memo = new Map<string, string | null>()

  const resolveUncached = (importerDir: string, importerPath: string, specifier: string): string | undefined => {
    if (specifier.startsWith('node:') || specifier.startsWith('cmake_inc:')) return undefined
    if (specifier.startsWith('cmake:')) {
      return cmakeTargets.get(specifier.slice('cmake:'.length))
    }

    // 1. Relative imports (`./foo`, `../bar`, Python `from .sub import x`).
    if (specifier.startsWith('.')) {
      const dotMatch = /^(\.+)([A-Za-z0-9_.]*)$/u.exec(specifier)
      if (importerPath.endsWith('.py') && dotMatch !== null) {
        const dots = defined(dotMatch[1]).length
        const rest = defined(dotMatch[2]).replaceAll('.', '/')
        let baseDir = importerDir
        for (let i = 1; i < dots; i += 1) baseDir = posix.dirname(baseDir)
        const joined = rest.length > 0 ? posix.normalize(posix.join(baseDir, rest)) : baseDir
        return [
          `${joined}.py`,
          `${joined}.pyi`,
          posix.join(joined, '__init__.py'),
        ].find(c => paths.has(c))
      }
      return stripExtAndTryCandidates(posix.join(importerDir, specifier), paths)
    }

    // 2. Rust `crate::`, `self::`, `super::`, and workspace `crate_name::` paths.
    if (specifier.includes('::')) {
      const firstSeg = defined(specifier.split('::')[0])
      const crateDir = rustCrates.get(firstSeg)
      if (crateDir !== undefined) {
        const rest = specifier.slice(firstSeg.length + 2).replaceAll('::', '/')
        const base = crateDir === '.' ? 'src' : `${crateDir}/src`
        if (rest.length === 0) {
          return [`${base}/lib.rs`, `${base}/main.rs`].find(c => paths.has(c))
        }
        return [
          posix.normalize(`${base}/${rest}.rs`),
          posix.normalize(`${base}/${rest}/mod.rs`),
          `${base}/lib.rs`,
        ].find(c => paths.has(c))
      }
      const rustCleaned = specifier
        .replace(/^crate::/u, 'src/')
        .replace(/^self::/u, `${importerDir}/`)
        .replace(/^super::/u, `${posix.dirname(importerDir)}/`)
        .replaceAll('::', '/')
      const norm = posix.normalize(rustCleaned)
      return [`${norm}.rs`, posix.join(norm, 'mod.rs'), posix.join(norm, 'lib.rs')].find(c => paths.has(c))
    }

    // 3. Node/TS workspace `package.json` exact & wildcard exports (`@deepseek-ai/dsh-foo`, `@deepseek-ai/dsh-foo/types`).
    const exactTargets = exactPkgRules.get(specifier)
    if (exactTargets !== undefined) {
      for (const rawTarget of exactTargets) {
        const hit = stripExtAndTryCandidates(rawTarget, paths)
        if (hit !== undefined) return hit
      }
    }
    for (const rule of wildcardPkgRules) {
      if (specifier.startsWith(rule.subpathPrefix) && specifier.endsWith(rule.subpathSuffix)) {
        const middle = specifier.slice(rule.subpathPrefix.length, specifier.length - rule.subpathSuffix.length)
        const substituted = rule.targetRel.replaceAll('*', middle)
        const joined = rule.pkgRoot === '.' ? substituted : posix.join(rule.pkgRoot, substituted)
        const hit = stripExtAndTryCandidates(joined, paths)
        if (hit !== undefined) return hit
      }
    }
    // Subpath fallback inside a known workspace package (`@scope/pkg/sub/file` -> `<pkgDir>/src/sub/file.ts`).
    const parts = specifier.split('/')
    const pkgPrefix = specifier.startsWith('@') && parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : defined(parts[0])
    const pkgRootDir = pkgDirByName.get(pkgPrefix)
    if (pkgRootDir !== undefined && specifier.length > pkgPrefix.length + 1) {
      const subpath = specifier.slice(pkgPrefix.length + 1)
      const base = pkgRootDir === '.' ? '' : pkgRootDir
      const hit = stripExtAndTryCandidates(posix.join(base, 'src', subpath), paths)
        ?? stripExtAndTryCandidates(posix.join(base, subpath), paths)
      if (hit !== undefined) return hit
    }

    // 4. `tsconfig.json` `compilerOptions.paths` mappings (O(1) exact lookup + wildcard scan, enclosing first).
    const exactPats = exactTsPatterns.get(specifier)
    for (const wantEnclosing of [true, false] as const) {
      if (exactPats !== undefined) {
        for (const pat of exactPats) {
          const encloses = pat.ownerDir === '.' || importerDir === pat.ownerDir || importerDir.startsWith(`${pat.ownerDir}/`)
          if (encloses !== wantEnclosing) continue
          const hit = matchTsPattern(pat, specifier, paths)
          if (hit !== undefined) return hit
        }
      }
      for (const pat of wildcardTsPatterns) {
        const encloses = pat.ownerDir === '.' || importerDir === pat.ownerDir || importerDir.startsWith(`${pat.ownerDir}/`)
        if (encloses !== wantEnclosing) continue
        const hit = matchTsPattern(pat, specifier, paths)
        if (hit !== undefined) return hit
      }
    }

    // 5. Go module prefixes (`go.mod`).
    for (const goMod of goModules) {
      if (specifier === goMod.prefix || specifier.startsWith(`${goMod.prefix}/`)) {
        const sub = specifier.slice(goMod.prefix.length).replace(/^\/+/u, '')
        const targetDir = goMod.dir === '.' ? sub : (sub.length > 0 ? `${goMod.dir}/${sub}` : goMod.dir)
        const hit = byDir.get(targetDir)
        if (hit !== undefined) return hit
      }
    }

    // 6. Python `pyproject.toml` / `src/` layout & dotted module paths (`pkg.sub.mod`).
    const dotHead = defined(specifier.split('.')[0])
    const mappedPyRoot = pythonPkgDirs.get(dotHead)
    if (mappedPyRoot !== undefined) {
      const rest = specifier.slice(dotHead.length).replace(/^\.+/u, '').replaceAll('.', '/')
      const joined = rest.length > 0 ? `${mappedPyRoot}/${rest}` : mappedPyRoot
      const pyHit = [`${joined}.py`, `${joined}.pyi`, `${joined}/__init__.py`].find(c => paths.has(c))
      if (pyHit !== undefined) return pyHit
    }

    const slashForm = specifier.includes('/') ? specifier : specifier.replaceAll('.', '/')
    const directCandidates = [
      specifier,
      posix.normalize(posix.join(importerDir, specifier)),
      `${slashForm}.py`,
      posix.join(slashForm, '__init__.py'),
      `src/${slashForm}.py`,
      posix.join('src', slashForm, '__init__.py'),
      `${slashForm}.ts`,
      posix.join(slashForm, 'index.ts'),
    ]
    const direct = directCandidates.find(c => paths.has(c))
    if (direct !== undefined) return direct

    // 7. C/C++ `#include "dir/header.h"` or `<sub/header.hpp>` via CMake include roots & basename suffix index.
    for (const incRoot of cmakeIncludeDirs) {
      const candidate = posix.normalize(posix.join(incRoot, specifier))
      if (paths.has(candidate)) return candidate
    }
    const byBase = byBasename.get(posix.basename(specifier))
    if (byBase !== undefined) {
      if (byBase.length === 1 && !specifier.includes('/')) {
        return byBase[0]
      }
      if (specifier.includes('/')) {
        const suffix = `/${specifier}`
        const suffixHit = byBase.find(known => known.endsWith(suffix))
        if (suffixHit !== undefined) return suffixHit
      }
      // Same-directory or sibling `include/` preference for bare `#include "foo.hpp"`.
      const sameBlockHit = byBase.find(known => posix.dirname(known) === importerDir)
        ?? byBase.find(known => known.includes('/include/'))
      if (sameBlockHit !== undefined) return sameBlockHit
    }

    const dirSuffixMatch = byDirSuffix.get(specifier)
    if (dirSuffixMatch !== undefined) return dirSuffixMatch

    let slash = specifier.indexOf('/')
    while (slash !== -1) {
      const dirMatch = byDir.get(specifier.slice(slash + 1))
      if (dirMatch !== undefined) return dirMatch
      slash = specifier.indexOf('/', slash + 1)
    }
    return undefined
  }

  return {
    paths,
    resolve(importerPath: string, specifier: string): string | undefined {
      const importerDir = posix.dirname(importerPath)
      const langTag = importerPath.endsWith('.py') ? 'py' : 'other'
      const memoKey = `${importerDir}\0${langTag}\0${specifier}`
      const cached = memo.get(memoKey)
      if (cached !== undefined) return cached ?? undefined
      const resolved = resolveUncached(importerDir, importerPath, specifier)
      memo.set(memoKey, resolved ?? null)
      return resolved
    },
  }
}
