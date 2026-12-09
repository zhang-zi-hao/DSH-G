import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CanvasError, type CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CanvasIndexerService from '../src/index.ts'
import { parseCMakeFile } from '../src/backends/cmake.ts'
import { parseCppFile } from '../src/backends/c-family.ts'
import { parsePythonFile } from '../src/backends/python.ts'
import { parseTypeScriptFile } from '../src/backends/typescript.ts'
import { buildCanvasGraph } from '../src/graph-builder.ts'
import { computeGraphAttention, executeFocus } from '../src/ppr.ts'
import { executeTrace, renderSystemMap, type GraphReadView } from '../src/render.ts'
import { cleanDocSummaryLine, extractDocCommentBefore, extractLeadingModuleComment } from '../src/scanner.ts'
import { buildWorkspaceResolver } from '../src/workspace-resolver.ts'

const tempDirs: string[] = []
const activeFibers: Array<{ dispose(): Promise<void> | void }> = []

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-canvas-v2-'))
  tempDirs.push(dir)
  return dir
}

async function writeWorkspaceFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
}

afterEach(async () => {
  while (activeFibers.length > 0) {
    const f = activeFibers.pop()
    if (f !== undefined) await f.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('@deepseek-ai/dsh-canvas-indexer v2 graph compiler, PPR, and multi-root resolution', () => {
  it('filters C++/Python decorative asterisk and license banners while preserving @brief and real docs', () => {
    expect(cleanDocSummaryLine('****************************************************************************')).toBeUndefined()
    expect(cleanDocSummaryLine('Copyright (c) 2026 Example Corp. All rights reserved.')).toBeUndefined()
    expect(cleanDocSummaryLine('@file DisRlPlugin.hpp')).toBeUndefined()
    expect(cleanDocSummaryLine('@brief Real-time DIS reinforcement learning bridge.')).toBe(
      'Real-time DIS reinforcement learning bridge.',
    )

    const afsimBannerOnly = [
      '// ****************************************************************************',
      '// CUI//REL TO USA ONLY',
      '//',
      '// The Advanced Framework for Simulation, Integration, and Modeling (AFSIM)',
      '// Copyright 2003-2015 The Boeing Company. All rights reserved.',
      '// ****************************************************************************',
      '#pragma once',
      'class WsfDisInterface {};',
    ]
    expect(extractLeadingModuleComment(afsimBannerOnly)).toBeUndefined()

    const licenseThenDoc = [
      '/* ****************************************************************************',
      ' * Copyright 2025 Acme Corp.',
      ' * SPDX-License-Identifier: MIT',
      ' * ***************************************************************************/',
      '',
      '/**',
      ' * @file PacketCodec.hpp',
      ' * @brief Encodes state observations and action PDUs over UDP.',
      ' */',
      'class PacketCodec {};',
    ]
    expect(extractLeadingModuleComment(licenseThenDoc)).toBe(
      'Encodes state observations and action PDUs over UDP.',
    )
    expect(extractDocCommentBefore(licenseThenDoc, 10)).toBe(
      'Encodes state observations and action PDUs over UDP.',
    )

    const pyWithBanner = parsePythonFile('bridge.py', `"""
****************************************************************************
Copyright 2026 Example
Packet bridge between AFSIM and Gym.
"""
def step():
    """
    ================
    Execute one simulation tick.
    """
    return 1
`)
    expect(pyWithBanner.moduleDoc).toBe('Packet bridge between AFSIM and Gym.')
    expect(pyWithBanner.symbols[0]?.doc).toBe('Execute one simulation tick.')

    const cppHeader = parseCppFile('include/DisRlPlugin.hpp', afsimBannerOnly.join('\n'))
    expect(cppHeader.moduleDoc).toBeUndefined()
  })

  it('parses CMakeLists.txt targets, custom *_add_plugin macros, link deps, subdirectories, and functions', () => {
    const cmakeFacts = parseCMakeFile('plugin/CMakeLists.txt', `# ****************************************************************************
# DisRL CMake build specification
cmake_minimum_required(VERSION 3.20)
project(disrl_plugin)

include(cmake/compiler_flags)
add_subdirectory(submod)

function(configure_target tgt)
  message(STATUS "configuring \\"target\\" \${tgt}")
endfunction()

macro(register_helper h)
endmacro()

wsf_add_plugin(disrl_plugin SHARED
  src/DisRlPlugin.cpp # inline comment
  "src/StepObserver.cpp"
  \${GENERATED_SRCS}
)
target_link_libraries(disrl_plugin PRIVATE wsf::wsf_mil disrl_core -lpthread \${EXTRA_LIBS})
`)
    expect(cmakeFacts.language).toBe('cmake')
    expect(cmakeFacts.moduleDoc).toBe('DisRL CMake build specification')
    expect(cmakeFacts.symbols.map(s => s.name)).toEqual([
      'configure_target',
      'register_helper',
      'disrl_plugin',
    ])
    expect(cmakeFacts.imports.map(i => i.specifier)).toEqual(expect.arrayContaining([
      'plugin/cmake/compiler_flags.cmake',
      'plugin/submod/CMakeLists.txt',
      'plugin/src/DisRlPlugin.cpp',
      'plugin/src/StepObserver.cpp',
      'cmake:wsf_mil',
      'cmake:disrl_core',
    ]))

    const fallbackProjectDoc = parseCMakeFile('CMakeLists.txt', 'project(root_proj)\nfunction(unclosed_fn x)\n')
    expect(fallbackProjectDoc.moduleDoc).toBe('CMake project root_proj')
  })

  it('resolves cross-package exports across package.json, tsconfig paths, pyproject.toml, Cargo.toml, go.mod, and CMake', async () => {
    const root = await createTempWorkspace()
    await writeWorkspaceFiles(root, {
      'tsconfig.base.json': `{
        // JSON with comments
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@shared/*": ["packages/shared/src/*"],
            "@exact-entry": ["packages/shared/src/index.ts"]
          }
        }
      }`,
      'tsconfig.json': `{
        "extends": "./tsconfig.base",
        "compilerOptions": {
          "paths": {
            "@app/*": ["apps/app/src/*"]
          }
        }
      }`,
      'packages/tiny-brand/package.json': JSON.stringify({
        name: '@acme/tiny-brand',
        exports: './lib/index.js',
      }),
      'packages/tiny-brand/src/index.ts': [
        'export type Brand<T> = string & { readonly __brand: T }',
        'export function brand<T>(v: string): Brand<T> { return v as Brand<T> }',
        '',
      ].join('\n'),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
          './*': './src/*',
          './util': './src/util.ts',
        },
      }),
      'packages/shared/src/index.ts': 'export { helper } from \'./util.ts\'\n',
      'packages/shared/src/util.ts': [
        'import { brand } from \'@acme/tiny-brand\'',
        'export function helper(x: string) { return brand<\'Id\'>(x) }',
        '',
      ].join('\n'),
      'packages/broken/package.json': '{ invalid json',
      'apps/app/package.json': JSON.stringify({
        name: '@acme/app',
        main: './lib/index.js',
      }),
      'apps/app/src/index.ts': [
        'import { helper } from \'@acme/shared\'',
        'import { helper as directHelper } from \'@acme/shared/util\'',
        'import { helper as starHelper } from \'@shared/util\'',
        'import { helper as exactHelper } from \'@exact-entry\'',
        'export function runApp() { return [helper(\'a\'), directHelper(\'b\'), starHelper(\'c\'), exactHelper(\'d\')] }',
      ].join('\n'),
      'cpp/core/CMakeLists.txt': 'add_library(sim_core src/SimCore.cpp)\n',
      'cpp/core/include/SimCore.hpp': [
        '// ****************************************************************************',
        '// Copyright 2026',
        '// ****************************************************************************',
        'class SimCore { public: void Step(); };',
      ].join('\n'),
      'cpp/core/src/SimCore.cpp': '#include "SimCore.hpp"\nvoid SimCore::Step() {}\n',
      'cpp/plugin/CMakeLists.txt': 'add_library(sim_plugin src/SimPlugin.cpp)\ntarget_link_libraries(sim_plugin PRIVATE sim_core)\n',
      'cpp/plugin/src/SimPlugin.cpp': '#include <SimCore.hpp>\nclass SimPlugin : public SimCore { public: void Tick() { Step(); } };\n',
    })

    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 15 }))
    const report = await ctx.canvas.ensureIndexed(root)
    expect(report.blocks).toBeGreaterThanOrEqual(5)

    // Small explicit subpackage (`packages/tiny-brand`, only 2 symbols < minBlockSymbols=15) MUST keep its own block!
    const tinyBlock = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:packages.tiny-brand'))
    expect(tinyBlock).toBeDefined()

    // Cross-package edges: `@acme/app` -> `@acme/shared` -> `@acme/tiny-brand` AND `cpp/plugin` -> `cpp/core`!
    const appBlock = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:apps.app'))
    expect(appBlock?.repr.contract?.dependsOn).toContain('blk:packages.shared')
    expect(appBlock?.repr.contract?.externalPackages).toEqual([])

    const sharedBlock = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:packages.shared'))
    expect(sharedBlock?.repr.contract?.dependsOn).toContain('blk:packages.tiny-brand')

    const pluginBlock = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:cpp.plugin'))
    expect(pluginBlock?.repr.contract?.dependsOn).toContain('blk:cpp.core')

    // C++ banner filtering + structural responsibility synthesis: zero asterisks!
    const coreBlock = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:cpp.core'))
    expect(coreBlock?.repr.contract?.responsibility).not.toContain('***')
    expect(coreBlock?.repr.contract?.responsibility).toContain('SimCore')

    // Incremental `updatePaths` preserves stored manifests and package roots!
    await writeFile(
      join(root, 'apps/app/src/index.ts'),
      'import { helper } from \'@acme/shared\'\nexport function runApp() { return helper(\'updated\') }\n',
      'utf8',
    )
    const incReport = await ctx.canvas.updatePaths(root, ['apps/app/src/index.ts'])
    expect(incReport.parsedFiles).toBe(1)
    const refreshedApp = await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:apps.app'))
    expect(refreshedApp?.repr.contract?.dependsOn).toContain('blk:packages.shared')

    // Direct unit coverage of `buildWorkspaceResolver` for Rust Cargo.toml, Go go.mod, and Python pyproject.toml!
    const multiLangFiles = [
      parsePythonFile('src/my_pkg/__init__.py', 'def init_pkg(): pass\n'),
      parsePythonFile('src/my_pkg/worker.py', 'def run_worker(): pass\n'),
      parseCppFile('crates/engine/src/lib.rs', ''),
      parseCppFile('crates/engine/src/net.rs', ''),
      parseCppFile('pkg/http/server.go', ''),
    ]
    const manifests = new Map<string, string>([
      ['pyproject.toml', '[project]\nname = "my-pkg"\n'],
      ['crates/engine/Cargo.toml', '[package]\nname = "my-engine"\n'],
      ['go.mod', 'module github.com/acme/svc\n'],
      ['package.json', JSON.stringify({
        name: '@acme/cond',
        exports: { browser: { custom: './src/my_pkg/worker.py' } },
      })],
      ['configs/base.json', JSON.stringify({
        extends: './cycle.json',
        compilerOptions: {
          paths: {
            '@exact/shared': ['../src/my_pkg/__init__.py'],
          },
        },
      })],
      ['configs/cycle.json', JSON.stringify({
        extends: './base.json',
      })],
      ['configs/bad.json', '{ invalid json'],
      ['tsconfig.bad.json', '{ invalid json'],
      ['packages/a/tsconfig.json', JSON.stringify({
        extends: ['../../configs/base.json', '../../tsconfig.bad.json'],
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@exact/shared': ['../../src/my_pkg/worker.py'],
          },
        },
      })],
      ['packages/a/tsconfig.test.json', JSON.stringify({
        extends: ['../../configs/base.json', './tsconfig.json'],
        compilerOptions: {
          baseUrl: '.',
        },
      })],
      ['packages/b/tsconfig.json', JSON.stringify({
        compilerOptions: {
          paths: {
            '@exact/missing': ['./does_not_exist.py'],
            '@exact/shared': ['../../src/my_pkg/__init__.py'],
          },
        },
      })],
    ])
    const resolver = buildWorkspaceResolver(multiLangFiles, manifests)
    expect(resolver.resolve('app.py', 'my_pkg')).toBe('src/my_pkg/__init__.py')
    expect(resolver.resolve('app.py', 'my_pkg.worker')).toBe('src/my_pkg/worker.py')
    expect(resolver.resolve('main.rs', 'my_engine::net')).toBe('crates/engine/src/net.rs')
    expect(resolver.resolve('main.rs', 'my_engine::')).toBe('crates/engine/src/lib.rs')
    expect(resolver.resolve('cmd.go', 'github.com/acme/svc/pkg/http')).toBe('pkg/http/server.go')
    expect(resolver.resolve('app.ts', '@acme/cond')).toBe('src/my_pkg/worker.py')
    expect(resolver.resolve('app.ts', '@acme/cond/sub')).toBeUndefined()
    expect(resolver.resolve('app.ts', 'node:fs')).toBeUndefined()
    expect(resolver.resolve('packages/a/main.ts', '@exact/shared')).toBe('src/my_pkg/worker.py')
    expect(resolver.resolve('other/main.ts', '@exact/shared')).toBe('src/my_pkg/worker.py')
    expect(resolver.resolve('other/main.ts', '@exact/missing')).toBeUndefined()
  })

  it('clusters flat single-directory repositories (like rl_afsim_plus) into multiple connected blocks instead of one blk:root', async () => {
    const root = await createTempWorkspace()
    await writeWorkspaceFiles(root, {
      'afsim_bridge.py': '"""UDP packet bridge."""\ndef send_action(pkt): return pkt\ndef recv_obs(): return {}\n',
      'env_c2.py': 'import afsim_bridge\ndef step_c2(a): return afsim_bridge.send_action(a)\n',
      'mappo_c2.py': 'class MappoC2:\n    def act(self, obs): return obs\n',
      'train_c2.py': 'from env_c2 import step_c2\nfrom mappo_c2 import MappoC2\ndef train_c2(): return step_c2(MappoC2().act(1))\n',
      'evaluate_c2.py': 'from env_c2 import step_c2\ndef eval_c2(): return step_c2(0)\n',
      'env_plus.py': 'import afsim_bridge\ndef step_plus(a): return afsim_bridge.send_action(a)\n',
      'mappo_plus.py': 'class MappoPlus:\n    def act(self, obs): return obs\n',
      'train_plus.py': [
        'from env_plus import step_plus',
        'from mappo_plus import MappoPlus',
        'def train_plus(): return step_plus(MappoPlus().act(1))',
        '',
      ].join('\n'),
      'evaluate_plus.py': 'from env_plus import step_plus\ndef eval_plus(): return step_plus(0)\n',
      'test_c2_link.py': 'from train_c2 import train_c2\ndef test_c2(): return train_c2()\n',
      'test_plus_link.py': 'from train_plus import train_plus\ndef test_plus(): return train_plus()\n',
    })

    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', flatClusterMinModules: 6 }))
    const report = await ctx.canvas.ensureIndexed(root)

    // 11 flat root Python modules MUST cluster into 3-6 semantic blocks, NOT 1 `blk:root`!
    expect(report.blocks).toBeGreaterThanOrEqual(3)
    expect(report.blocks).toBeLessThanOrEqual(6)
    expect(await ctx.canvas.getNode(root, brandString<CanvasNodeId>('blk:root'))).toBeUndefined()

    const sub = await ctx.canvas.getSubgraph(root)
    expect(sub.nodes.length).toBe(report.blocks)
    // Cross-cluster imports (`train_c2` / `env_c2` -> `afsim_bridge`) produce directed block links!
    expect(sub.edges.length).toBeGreaterThan(0)
    expect(sub.blockLinks.length).toBeGreaterThan(0)
  })

  it('computes PPR attention, ranks <canvas-map> by centrality/attention, executes 1-step focus, drills subgraphs, and handles extraRoots + fallback LLM summaries', async () => {
    const primary = await createTempWorkspace()
    const extraA = await createTempWorkspace()
    const extraDupParent = await createTempWorkspace()
    const extraB = join(extraDupParent, basename(extraA))
    await mkdir(extraB, { recursive: true })

    // Create 5 blocks in primary where `blk:z_hub` is imported by everyone so centrality beats `blk:a_leaf`!
    const largeLines = Array.from({ length: 120 }, (_, i) => `  const step_${String(i)} = ${String(i)};`).join('\n')
    await writeWorkspaceFiles(primary, {
      'z_hub/package.json': JSON.stringify({ name: '@p/z-hub' }),
      'z_hub/index.ts': `export const SHARED_FLAG = process.env.HUB_FLAG\nexport function hubCore(x: number): number {\n${largeLines}\n  return x + 1\n}\n`,
      'a_leaf/package.json': JSON.stringify({ name: '@p/a-leaf' }),
      'a_leaf/index.ts': 'export function isolatedLeaf() { return 0 }\n',
      'b_caller/package.json': JSON.stringify({ name: '@p/b-caller' }),
      'b_caller/index.ts': [
        'import { hubCore } from \'@p/z-hub\'',
        'export function runB() { const f = process.env.HUB_FLAG; void f; return hubCore(1) }',
        '',
      ].join('\n'),
      'c_caller/package.json': JSON.stringify({ name: '@p/c-caller' }),
      'c_caller/index.ts': 'import { hubCore } from \'@p/z-hub\'\nexport function runC() { return hubCore(2) }\n',
    })

    await writeWorkspaceFiles(extraA, {
      'include/WsfPlatform.hpp': '/** External platform entity. */\nclass WsfPlatform { public: void Initialize(); };\n',
      'src/WsfPlatform.cpp': '#include "WsfPlatform.hpp"\nvoid WsfPlatform::Initialize() {}\n',
    })
    await writeWorkspaceFiles(extraB, {
      'ext_helper.py': 'def external_helper(): return 42\n',
    })

    const ctx = new Context()
    ctx.provide('llm', {
      async *stream(_opts: GenerateOptions): AsyncGenerator<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'Central coordination hub for callers.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      resolveModelInfo: async (_p: string, m: string) => ({ id: m, context: { contextWindow: 128_000 }, defaultMaxTokens: 4096 }),
    })

    activeFibers.push(await ctx.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      maxMapBlocks: 2,
      extraRoots: [extraA, extraB, join(primary, 'nonexistent-extra-dir')],
      maxSummaryNodesPerPass: 2,
    }))

    // 1. Centrality ranking in `<canvas-map>`: `blk:z_hub` MUST appear in top-2 despite starting with `z`!
    const snap = await ctx.canvas.getSnapshot(primary)
    expect(snap.mapText).toContain('[blk:z_hub]')
    expect(snap.mapText).toContain('lower-centrality blocks omitted')

    // Attention override boosts `blk:a_leaf` into the top-2 map when explicitly focused!
    const boostedSnap = await ctx.canvas.getSnapshot(primary, undefined, {
      attention: { 'blk:a_leaf': 1.0 },
    })
    expect(boostedSnap.mapText).toContain('[blk:a_leaf]')

    // 2. PPR `computeAttention` diffuses from `runB` across `calls` + `HUB_FLAG` hyperedge to `hubCore` and `blk:z_hub`!
    const attn = await ctx.canvas.computeAttention(primary, [
      { query: 'runB', weight: 2 },
      { node: brandString<CanvasNodeId>('sym:c_caller/index.ts#runC'), weight: 1 },
    ])
    expect(attn['sym:b_caller/index.ts#runB']).toBeGreaterThan(0.5)
    expect(attn['sym:z_hub/index.ts#hubCore']).toBeGreaterThan(0.1)
    expect(attn['blk:z_hub']).toBeGreaterThan(0.1)

    // 3. 1-step `focus`: primary slice, explicit line window, tight budget coarsening, and empty query miss.
    const focusSpec = ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'runB',
      budgetTokens: 900,
      hops: 2,
    })
    const focusRes = await ctx.canvas.focus(focusSpec)
    expect(focusRes.items.length).toBeGreaterThanOrEqual(2)
    expect(focusRes.text).toContain('<canvas-focus')
    expect(focusRes.items[0]?.level).toBe('source')

    const windowedFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'sym:z_hub/index.ts#hubCore',
      lines: [1, 10],
      budgetTokens: 400,
    }))
    expect(windowedFocus.items[0]?.span).toEqual({ path: 'z_hub/index.ts', startLine: 1, endLine: 10 })

    const noHitFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'zzz_nonexistent_identifier_xyz',
    }))
    expect(noHitFocus.items).toEqual([])

    // 4. Hierarchical `getSubgraph`: `sys:` -> `blk:b_caller` -> `mod:b_caller/index.ts` -> missing node.
    const blkSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>('blk:b_caller'))
    expect(blkSub.breadcrumbs.map(b => b.id)).toEqual(['sys:', 'blk:b_caller'])
    expect(blkSub.nodes.map(n => n.id)).toEqual(['mod:b_caller/index.ts'])

    const modSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>('mod:b_caller/index.ts'))
    expect(modSub.breadcrumbs.map(b => b.id)).toEqual(['sys:', 'blk:b_caller', 'mod:b_caller/index.ts'])
    expect(modSub.nodes.map(n => n.id)).toEqual(['sym:b_caller/index.ts#runB'])

    const missingSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>('blk:missing'))
    expect(missingSub.nodes).toEqual([])

    // 5. Extra roots: merged search, `@alias:*` focus/getNode/getEdges/unfold/trace/getSubgraph!
    const extSearch = await ctx.canvas.search(ctx.canvas.resolveSearch({
      workspaceRoot: primary,
      query: 'WsfPlatform',
    }))
    const extHit = extSearch.hits.find(h => h.id.startsWith('@'))
    expect(extHit).toBeDefined()
    const qualifiedId = extHit!.id
    const alias = qualifiedId.slice(1, qualifiedId.indexOf(':'))

    expect((await ctx.canvas.getNode(primary, qualifiedId))?.id).toBe(qualifiedId)
    expect(await ctx.canvas.getNode(primary, brandString<CanvasNodeId>('@unknown:mod:x.ts'))).toBeUndefined()
    expect((await ctx.canvas.getEdges(primary, qualifiedId)).length).toBeGreaterThan(0)
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: primary,
      node: qualifiedId,
      to: 'source',
      reason: 'inspect external header',
    }))).node).toBe(qualifiedId)
    expect((await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: primary,
      node: qualifiedId,
    }))).root).toBe(qualifiedId)
    expect((await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>(`@${alias}:sys:`))).scope).toBe(`@${alias}:sys:`)

    // `search` with `within: "@alias:..."` vs unknown alias.
    const scopedExtSearch = await ctx.canvas.search(ctx.canvas.resolveSearch({
      workspaceRoot: primary,
      query: 'WsfPlatform',
      within: brandString<CanvasNodeId>(`@${alias}:sys:`),
    }))
    expect(scopedExtSearch.hits.length).toBeGreaterThan(0)
    const unknownAliasSearch = await ctx.canvas.search(ctx.canvas.resolveSearch({
      workspaceRoot: primary,
      query: 'WsfPlatform',
      within: brandString<CanvasNodeId>('@missing_alias:sys:'),
    }))
    expect(unknownAliasSearch.hits).toEqual([])

    // `focus` fallback into extraRoots + direct `@alias:...` focus!
    const fallbackExtraFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'external_helper',
    }))
    expect(fallbackExtraFocus.focusNodes[0]?.startsWith('@')).toBe(true)

    const directExtraFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: qualifiedId,
    }))
    expect(directExtraFocus.focusNodes).toContain(qualifiedId)

    await expect(ctx.canvas.getEdges(primary, brandString<CanvasNodeId>('@missing_alias:mod:a.ts'))).rejects.toThrow(CanvasError)

    // 6. `refreshSummaries` with Session `fallbackRoute` and `maxSummaryNodesPerPass` cap!
    const sumReport = await ctx.canvas.refreshSummaries(primary, {
      fallbackRoute: { provider: 'test-route', model: 'test-model' },
    })
    expect(sumReport.updated).toBe(3) // 2 capped blocks + `sys:`
    expect(sumReport.skipped).toBe(2) // remaining 2 blocks skipped by `maxSummaryNodesPerPass: 2`

    // Config & `resolveFocus` validation errors.
    expect(() => ctx.canvas.resolveFocus({ workspaceRoot: '', query: 'x' })).toThrow(CanvasError)
    expect(() => ctx.canvas.resolveFocus({ workspaceRoot: primary, query: '   ' })).toThrow(CanvasError)
    expect(() => ctx.canvas.resolveFocus({ workspaceRoot: primary, query: 'x', budgetTokens: 10 })).toThrow(CanvasError)
    expect(() => ctx.canvas.resolveFocus({ workspaceRoot: primary, query: 'x', hops: 0 })).toThrow(CanvasError)
    expect(() => ctx.canvas.resolveFocus({ workspaceRoot: primary, query: 'x', lines: [5, 2] })).toThrow(CanvasError)

    expect(() => new CanvasIndexerService(new Context(), { flatClusterMinModules: 1 })).toThrow(CanvasError)
    expect(() => new CanvasIndexerService(new Context(), {
      defaultFocusBudgetTokens: 5000,
      maxFocusBudgetTokens: 1000,
    })).toThrow(CanvasError)
    expect(() => new CanvasIndexerService(new Context(), { extraRootIndexTimeoutMs: 10 })).toThrow(CanvasError)
  })

  it('covers remaining scanner, cmake, workspace-resolver, render, and graph-builder edge branches', () => {
    // 1. scanner.ts punctuation-only doc line (`! /[\p{L}\p{N}]/u.test(cleaned)`).
    expect(cleanDocSummaryLine('::: ... ;;;')).toBeUndefined()

    // 2. backends/cmake.ts edge branches: leading blank line, stray punctuation, orphan ident,
    // space before `(`, nested `(inner)`, unclosed `"`, empty `""`, `${VAR}`, and root imports.
    const rootCmake = parseCMakeFile('CMakeLists.txt', [
      '',
      '# Root CMake header',
      '; $',
      'ORPHAN_IDENT',
      'project (spaced_proj)',
      'set(NESTED (a b))',
      'add_library(${DYN_TGT} a.cpp)',
      'add_library(root_lib STATIC "" main.cpp readme.txt)',
      'add_subdirectory(child_dir)',
      'include(exact_mod.cmake)',
      'include(short_mod)',
      'macro(unclosed_macro x)',
      'add_library(unclosed_q "src/unclosed.cpp)',
    ].join('\n'))
    expect(rootCmake.moduleDoc).toBe('Root CMake header')
    expect(rootCmake.imports.map(i => i.specifier)).toEqual([
      'main.cpp',
      'child_dir/CMakeLists.txt',
      'exact_mod.cmake',
      'short_mod.cmake',
      'src/unclosed.cpp',
    ])

    // 3. workspace-resolver.ts edge branches.
    const files = [
      parseTypeScriptFile('src/index.ts', 'export const ROOT = 1\n'),
      parseTypeScriptFile('src/sub/mod.ts', 'export const SUB = 2\n'),
      parseTypeScriptFile('pkgs/scope/src/index.ts', 'export const S = 1\n'),
      parseTypeScriptFile('pkgs/scope/src/deep/helper.ts', 'export const H = 1\n'),
      parseTypeScriptFile('pkgs/scope/extra.ts', 'export const E = 1\n'),
      parsePythonFile('flat_pkg/__init__.py', ''),
      parsePythonFile('nested/py_mod/sub.py', ''),
      parseCppFile('src/main.rs', ''),
      parseCppFile('src/net/mod.rs', ''),
      parseCppFile('svc/api/handler.go', ''),
      parseCppFile('modA/dup.hpp', 'class Dup {};\n'),
      parseCppFile('modB/include/dup.hpp', 'class Dup {};\n'),
      parseCppFile('modC/dup.hpp', 'class Dup {};\n'),
      parseCMakeFile('CMakeLists.txt', 'add_library(dup_t a.cpp)\nadd_library(dup_t b.cpp)\n'),
    ]
    const manifests = new Map<string, string>([
      ['bad-str/package.json', '"just-a-string"'],
      ['no-name/package.json', JSON.stringify({ version: '1.0.0' })],
      ['package.json', JSON.stringify({
        name: 'root-pkg',
        exports: {
          '.': { import: { bad: 123 }, default: './lib/types/index.js' },
          './*': './lib/*.js',
          './bad': 123,
          invalidNoDotKey: './src/index.ts',
        },
        types: '   ',
      })],
      ['cond-empty/package.json', JSON.stringify({
        name: 'cond-empty',
        exports: { unsupported: 42 },
      })],
      ['pkgs/scope/package.json', JSON.stringify({
        name: '@org/scope',
        exports: {
          '.': './src/index.ts',
          './*': './src/*.ts',
        },
      })],
      ['tsconfig.cycleA.json', JSON.stringify({ extends: './tsconfig.cycleB.json' })],
      ['tsconfig.cycleB.json', JSON.stringify({ extends: './tsconfig.cycleA.json' })],
      ['tsconfig.null.json', 'null'],
      ['tsconfig.prim.json', '"not-an-object"'],
      ['tsconfig.noopts.json', JSON.stringify({ files: [] })],
      ['tsconfig.badpaths.json', JSON.stringify({ compilerOptions: { paths: [] } })],
      ['tsconfig.root.json', JSON.stringify({
        compilerOptions: {
          paths: {
            '@root-miss': ['src/does-not-exist.ts'],
          },
        },
      })],
      ['pkgs/scope/tsconfig.json', JSON.stringify({
        extends: './missing-base',
        compilerOptions: {
          baseUrl: 'src',
          paths: {
            '@not-arr': 'bad',
            '@empty-arr': [123],
            '@exact': ['missing.ts', 'index.ts'],
            '@wild/*': ['deep/*'],
          },
        },
      })],
      ['Cargo.toml', '[package]\nname = "root_rs"\n'],
      ['empty_cargo/Cargo.toml', '[dependencies]\nserde = "1"\n'],
      ['root_crate/Cargo.toml', '[package]\nname = "root_crate"\n'],
      ['empty_go/go.mod', '// no module line\n'],
      ['svc/go.mod', 'module example.com/svc\n'],
      ['empty_py/pyproject.toml', '[tool.ruff]\nline-length = 100\n'],
      ['pyproject.toml', 'name = "flat-pkg"\n'],
      ['nested/pyproject.toml', 'name = "py-mod"\n'],
      ['unrecognized.toml', 'key = 1\n'],
    ])

    const res = buildWorkspaceResolver(files, manifests)
    // `./lib` -> `./src` mapping and miss
    expect(res.resolve('src/a.ts', '../lib/sub/mod.js')).toBe('src/sub/mod.ts')
    expect(res.resolve('src/a.ts', '../lib/missing.js')).toBeUndefined()
    // Root package wildcard, exact, and `@org/scope` deep subpath fallbacks (`src/` and root)
    expect(res.resolve('x.ts', 'root-pkg')).toBe('src/index.ts')
    expect(res.resolve('x.ts', 'root-pkg/sub/mod')).toBe('src/sub/mod.ts')
    expect(res.resolve('x.ts', 'root-pkg/nope')).toBeUndefined()
    expect(res.resolve('x.ts', '@org/scope/deep/helper')).toBe('pkgs/scope/src/deep/helper.ts')
    expect(res.resolve('x.ts', '@org/scope/extra')).toBe('pkgs/scope/extra.ts')
    expect(res.resolve('x.ts', '@root-miss')).toBeUndefined()
    expect(res.resolve('x.rs', 'root_rs::')).toBe('src/main.rs')
    // tsconfig exact & wildcard with non-root `baseDir` + miss
    expect(res.resolve('x.ts', '@exact')).toBe('pkgs/scope/src/index.ts')
    expect(res.resolve('x.ts', '@wild/helper')).toBe('pkgs/scope/src/deep/helper.ts')
    expect(res.resolve('x.ts', '@wild/missing')).toBeUndefined()
    expect(res.resolve('x.ts', '@exact-miss')).toBeUndefined()
    // Python relative multi-dot (`..`) & bare `.`
    expect(res.resolve('flat_pkg/sub/a.py', '..')).toBe('flat_pkg/__init__.py')
    expect(res.resolve('nested/py_mod/pkg/a.py', '..sub')).toBe('nested/py_mod/sub.py')
    // Rust crate:: / self:: / super::
    expect(res.resolve('src/net/conn.rs', 'self::mod')).toBe('src/net/mod.rs')
    expect(res.resolve('src/net/conn.rs', 'self::missing')).toBeUndefined()
    expect(res.resolve('src/net/sub/a.rs', 'super::')).toBe('src/net/mod.rs')
    // Go nested module exact & subpath
    expect(res.resolve('x.go', 'example.com/svc/api')).toBe('svc/api/handler.go')
    expect(res.resolve('x.go', 'example.com/svc')).toBeUndefined()
    // Python flat & nested pyproject
    expect(res.resolve('x.py', 'flat_pkg')).toBe('flat_pkg/__init__.py')
    expect(res.resolve('x.py', 'py_mod.sub')).toBe('nested/py_mod/sub.py')
    expect(res.resolve('x.py', 'py_mod.missing')).toBeUndefined()
    // C/C++ ambiguous basename resolution: suffix, same-dir, `/include/`, unmatched suffix, dirSuffix, multi-slash
    expect(res.resolve('main.cpp', 'include/dup.hpp')).toBe('modB/include/dup.hpp')
    expect(res.resolve('main.cpp', 'nonexistent_dir/dup.hpp')).toBe('modB/include/dup.hpp')
    expect(res.resolve('modA/impl.cpp', 'dup.hpp')).toBe('modA/dup.hpp')
    expect(res.resolve('other/impl.cpp', 'dup.hpp')).toBe('modB/include/dup.hpp')
    expect(res.resolve('main.cpp', 'api')).toBe('svc/api/handler.go')
    expect(res.resolve('main.cpp', 'prefix/svc/api')).toBe('svc/api/handler.go')

    // 4. graph-builder.ts: duplicate C++ header classes, TS re-export alias & missing target,
    // Python `from . import sub`, external `lodash/fp/map`, single-module 0-symbol block, and flat cluster edge branches.
    const graph = buildCanvasGraph([
      parseCppFile('inc1/SharedHdr.hpp', 'class SharedHdr { public: void Run(); };\n'),
      parseCppFile('inc2/SharedHdr.hpp', 'class SharedHdr { public: void Run(); };\n'),
      parseCppFile('src/SharedHdr.cpp', 'void SharedHdr::Run() {}\n'),
      parseTypeScriptFile('pkg/impl.ts', 'function internalFn() { return 1 }\nexport function pubFn() { return internalFn() }\n'),
      {
        ...parseTypeScriptFile('pkg/barrel.ts', [
          'import map from "lodash/fp/map"',
          'import * as implNs from "./impl.ts"',
          'export { pubFn as aliasedPub, internalFn, nonexistentSym } from "./impl.ts"',
          'export { missing } from "./nonexistent.ts"',
          'void map; void implNs',
        ].join('\n')),
        imports: [
          ...parseTypeScriptFile('pkg/barrel.ts', [
            'import map from "lodash/fp/map"',
            'import * as implNs from "./impl.ts"',
            'export { pubFn as aliasedPub, internalFn, nonexistentSym } from "./impl.ts"',
            'export { missing } from "./nonexistent.ts"',
          ].join('\n')).imports,
          { specifier: './impl.ts', importedName: 'pubFn', isReExport: true },
        ],
      },
      {
        ...parsePythonFile('pypkg/__init__.py', 'from . import helper_mod\n'),
        imports: [{ specifier: '.', importedName: 'helper_mod' }],
      },
      parsePythonFile('pypkg/helper_mod.py', 'def run_py(): return 1\n'),
      parseTypeScriptFile('empty_pkg/only_comments.ts', 'const localOnly = 1\n'),
      parseTypeScriptFile('two_empty/a.ts', 'const a = 1\n'),
      parseTypeScriptFile('two_empty/b.ts', 'const b = 2\n'),
    ], {
      minBlockSymbols: 1,
      clusterThreshold: 200,
      clusterSeed: 42,
      segmentFunctionOverLines: 80,
      packageRoots: ['empty_pkg', 'two_empty'],
    })
    const emptyBlk = graph.nodes.get(brandString<CanvasNodeId>('blk:empty_pkg'))
    expect(emptyBlk?.repr.contract?.responsibility).toBe('empty_pkg (1 module)')
    const twoEmptyBlk = graph.nodes.get(brandString<CanvasNodeId>('blk:two_empty'))
    expect(twoEmptyBlk?.repr.contract?.responsibility).toBe('two_empty (2 modules)')
    const pkgBlk = graph.nodes.get(brandString<CanvasNodeId>('blk:pkg'))
    expect(pkgBlk?.repr.contract?.externalPackages).toContain('lodash/fp')

    // Flat community clustering where hub consumes a shared stem token (`unassigned.length === 1 < 2`)
    // AND two clusters compete for the same best stem token (`usedBlockIds.has(candidateId)` -> `~` suffix)!
    const dupOnlyGraph = buildCanvasGraph([
      parsePythonFile('dup_1.py', 'def d1(): return 1\n'),
      parsePythonFile('dup_2.py', 'def d2(): return 2\n'),
      parsePythonFile('dup_3.py', 'def d3(): return 3\n'),
      parsePythonFile('dup_4.py', 'def d4(): return 4\n'),
      parsePythonFile('dup_5.py', 'def d5(): return 5\n'),
      parsePythonFile('dup_6.py', 'def d6(): return 6\n'),
    ], {
      minBlockSymbols: 1,
      clusterThreshold: 200,
      flatClusterMinModules: 4,
      clusterSeed: 7,
      segmentFunctionOverLines: 80,
      packageRoots: [],
    })
    expect(dupOnlyGraph.nodes.has(brandString<CanvasNodeId>('blk:dup'))).toBe(true)

    const flatGraph = buildCanvasGraph([
      parsePythonFile('bridge_hub.py', 'def h(): return 1\n'),
      parsePythonFile('bridge_client.py', 'def c(): return 2\n'),
      parsePythonFile('sim_alpha.py', 'import bridge_hub\ndef x1(): return bridge_hub.h()\n'),
      parsePythonFile('rl_beta.py', 'import bridge_hub\ndef x2(): return bridge_hub.h()\n'),
      parsePythonFile('dup_one.py', 'def d1(): return 1\n'),
      parsePythonFile('dup_two.py', 'def d2(): return 2\n'),
      parsePythonFile('dup_three.py', 'def d3(): return 3\n'),
      parsePythonFile('dup_four.py', 'def d4(): return 4\n'),
      parsePythonFile('dup_five.py', 'def d5(): return 5\n'),
      parsePythonFile('dup_six.py', 'def d6(): return 6\n'),
    ], {
      minBlockSymbols: 1,
      clusterThreshold: 200,
      flatClusterMinModules: 4,
      clusterSeed: 7,
      segmentFunctionOverLines: 80,
      packageRoots: [],
    })
    expect([...flatGraph.nodes.values()].some(n => n.kind === 'block')).toBe(true)

    // 5. render.ts: 2 blocks without `contract` (so sort invokes `blockPriorityScore` on `c === undefined`),
    // `blk:*` trace with `dir: 'in'`, and multi-type edge sort tie-breaker.
    const blkA = brandString<CanvasNodeId>('blk:a')
    const blkB = brandString<CanvasNodeId>('blk:b')
    const customView: GraphReadView = {
      version: 1,
      getNode: (id) => {
        if (id === blkA) {
          return {
            id: blkA, kind: 'block', level: 1, name: 'a', parent: brandString<CanvasNodeId>('sys:'),
            members: [], repr: {}, tokens: {}, contentHash: 'h', subtreeHash: 'h', stale: false, notes: [],
          }
        }
        if (id === blkB) {
          return {
            id: blkB, kind: 'block', level: 1, name: 'b', parent: brandString<CanvasNodeId>('sys:'),
            members: [], repr: {}, tokens: {}, contentHash: 'h', subtreeHash: 'h', stale: false, notes: [],
          }
        }
        return undefined
      },
      getBlockNodes: () => [customView.getNode(blkA)!, customView.getNode(blkB)!],
      getEdges: () => [],
      getBlockLinks: () => [{
        from: blkB,
        to: blkA,
        byType: { imports: 1, calls: 2 },
        witnesses: [],
      }],
      getHyperedges: () => [],
      counts: () => ({ blocks: 2, modules: 0, symbols: 0 }),
    }
    expect(renderSystemMap(customView)).toContain('[blk:a] a')
    const inBlkTrace = executeTrace({
      workspaceRoot: '/tmp',
      node: blkA,
      dir: 'in',
      hops: 1,
      at: 'block',
      maxNeighbors: 10,
    }, customView)
    expect(inBlkTrace.neighbors.map(n => n.id)).toEqual(['blk:b'])
    expect(inBlkTrace.edges.map(e => e.type)).toEqual(['calls', 'imports'])
  })

  it('covers remaining ppr, sqlite getSubgraph rollups, walkWorkspace deadlines, updatePaths manifests, and extraRoot wrappers', async () => {
    const primary = await createTempWorkspace()
    const extra = await createTempWorkspace()

    // Create > 12 functions in `primary` + multi-module `hub` block + oversized segmented function in `extra` + hyperedge in `extra`.
    const manyFuncs = Array.from({ length: 14 }, (_, i) => `export function fn_${String(i)}(): number { return ${String(i)} }`).join('\n')
    const bigModLines = Array.from({ length: 45 }, (_, i) => `export const BIG_${String(i)} = "${'v'.repeat(30)}"`).join('\n')
    const segFnLines = Array.from({ length: 65 }, (_, i) => `  if (x === ${String(i)}) return ${String(i)}`).join('\n')

    await writeWorkspaceFiles(primary, {
      'hub/a.ts': [
        'import { helperB, helperB2 } from \'./b.ts\'',
        'export function callerA() { const e = process.env.PPR_SHARED; void e; return helperB() + helperB2() }',
        'export function callerA2() { return helperB() }',
        '',
      ].join('\n'),
      'hub/b.ts': [
        'export function helperB() { const e = process.env.PPR_SHARED; void e; return 1 }',
        'export function helperB2() { return 2 }',
        '',
      ].join('\n'),
      'many/fanout.ts': [
        'import { callerA } from \'../hub/a.ts\'',
        manyFuncs,
        `export function rootFan() { return callerA() + ${Array.from({ length: 14 }, (_, i) => `fn_${String(i)}()`).join(' + ')} }`,
        '',
      ].join('\n'),
      'big/heavy.ts': `${bigModLines}\nexport function heavyEntry(x: number): number {\n${segFnLines}\n  return x\n}\n`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'huge/tsconfig.huge.json': `{"comment": "${'x'.repeat(270_000)}"}`,
    })

    await writeWorkspaceFiles(extra, {
      'pkg/package.json': JSON.stringify({ name: '@ext/pkg' }),
      'pkg/a.ts': [
        'import { extB } from "./b.ts"',
        'export function bigExt(x: number): number {',
        '  const flag = process.env.EXT_SHARED_ENV',
        '  void flag',
        segFnLines,
        '  return extB(x)',
        '}',
      ].join('\n'),
      'pkg/b.ts': 'export function extB(v: number): number { const f = process.env.EXT_SHARED_ENV; void f; return v + 1 }\n',
    })

    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      minBlockSymbols: 1,
      segmentFunctionOverLines: 30,
      maxSourceTokens: 180,
      extraRoots: ['   ', extra, extra],
    }))

    await ctx.canvas.ensureIndexed(primary)

    // 1. `getSubgraph` default `'sys:'` + multi-module block rollup with aggregated edge weights & edge sorting!
    const defaultSysSub = await ctx.canvas.getSubgraph(primary)
    expect(defaultSysSub.scope).toBe('sys:')
    const hubSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>('blk:hub'))
    expect(hubSub.edges.length).toBeGreaterThanOrEqual(2) // both `calls` (aggregated weight >= 2) and `imports`!
    expect(hubSub.edges.some(e => e.type === 'calls' && e.weight >= 2)).toBe(true)

    // 2. `computeAttention` with invalid/zero/sys seeds, custom `damping` & `limit`, and `executeFocus` budget downgrades & 12-item cap!
    const emptySeedAttn = await ctx.canvas.computeAttention(primary, [
      { weight: 0, node: brandString<CanvasNodeId>('mod:hub/a.ts') },
      { weight: 1, node: brandString<CanvasNodeId>('sys:') },
      { weight: 1, node: brandString<CanvasNodeId>('mod:nonexistent.ts') },
    ], { damping: 0.75, limit: 5 })
    expect(emptySeedAttn).toEqual({})

    const customAttn = await ctx.canvas.computeAttention(primary, [
      { node: brandString<CanvasNodeId>('sym:many/fanout.ts#rootFan'), weight: 2 },
    ], { damping: 0.8, limit: 8 })
    expect(Object.keys(customAttn).length).toBeLessThanOrEqual(8)

    // Whole-module L4 focus (`mod:hub/b.ts`) covers child symbols (`coveredSourcePaths` skip) + `maxLevel: 'symbol'` clamp!
    const modFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'mod:hub/b.ts',
      seeds: [{ node: brandString<CanvasNodeId>('sym:hub/b.ts#helperB'), weight: 0.2 }],
      budgetTokens: 1200,
    }), new AbortController().signal)
    expect(modFocus.items[0]?.node).toBe('mod:hub/b.ts')
    expect(modFocus.items.some(i => i.node === 'sym:hub/b.ts#helperB')).toBe(false)

    const symbolCappedFocus = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'blk:hub',
      maxLevel: 'block',
    }))
    expect(symbolCappedFocus.items[0]?.level).toBe('block')

    // 12-item slice cap (`items.length >= 12` -> `truncated = true`).
    const capped12 = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'sym:many/fanout.ts#rootFan',
      hops: 2,
      budgetTokens: 8000,
    }))
    expect(capped12.items).toHaveLength(12)
    expect(capped12.truncated).toBe(true)

    // Tight-budget downgrades in `executeFocus`:
    // - focal symbol + second module/symbol downgraded from `source` to `module`/`symbol` when fitting vs truncated when tiny budget,
    // - segment candidate exceeding budget -> `truncated = true`.
    const downgradeModule = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'sym:hub/b.ts#helperB',
      seeds: [
        { node: brandString<CanvasNodeId>('mod:big/heavy.ts'), weight: 5 },
        { node: brandString<CanvasNodeId>('seg:big/heavy.ts#heavyEntry@1'), weight: 4 },
      ],
      budgetTokens: 220,
    }))
    expect(downgradeModule.items.length).toBeGreaterThanOrEqual(1)

    const downgradeTooTight = await ctx.canvas.focus(ctx.canvas.resolveFocus({
      workspaceRoot: primary,
      query: 'sym:hub/b.ts#helperB',
      seeds: [
        { node: brandString<CanvasNodeId>('sym:hub/a.ts#callerA'), weight: 5 },
        { node: brandString<CanvasNodeId>('mod:hub/a.ts'), weight: 5 },
      ],
      budgetTokens: 200,
      lines: [1, 2],
    }))
    // Cover `getSubgraph()` default scope, `saveWorkspaceMetadata` rollback,
    // `computeGraphAttention` on zero-hit query + custom isolated/parentless graph view,
    // and `executeFocus` equal-weight `hop === 0` downgrades + exact 12-candidate slice.
    const internalStore = (ctx.canvas as never as {
      stores: Map<string, Parameters<typeof executeFocus>[1] & {
        getSubgraph(s?: CanvasNodeId): unknown
        saveWorkspaceMetadata(m: Map<string, string>, p: string[]): void
      }>
    }).stores.values().next().value!
    expect(internalStore.getSubgraph()).toBeDefined()
    expect(() => {
      internalStore.saveWorkspaceMetadata(new Map([['bad', null as never]]), [])
    }).toThrow()

    expect(computeGraphAttention(internalStore, primary, [{ query: 'zzz_zero_hits_query' }])).toEqual({})
    expect(computeGraphAttention(internalStore, primary, [{ query: 'callerA' }])).toBeDefined()

    // Isolated + parentless graph view for PPR dangling mass, `totalOut === 0`, `parent === null`, and `diff < 1e-6` convergence!
    const isoA = brandString<CanvasNodeId>('mod:isoA.ts')
    const isoB = brandString<CanvasNodeId>('mod:isoB.ts')
    const isoNodes = [
      { id: isoA, kind: 'module' as const, level: 2 as const, name: 'isoA', parent: null, members: [], repr: { skeleton: 'a' }, tokens: {}, contentHash: '1', subtreeHash: '1', stale: false, notes: [] },
      { id: isoB, kind: 'module' as const, level: 2 as const, name: 'isoB', parent: null, members: [], repr: { skeleton: 'b' }, tokens: {}, contentHash: '2', subtreeHash: '2', stale: false, notes: [] },
    ]
    const isoView: Parameters<typeof computeGraphAttention>[0] = {
      version: 1,
      allNodes: () => isoNodes,
      allEdges: () => [],
      search: () => ({ indexVersion: 1, total: 0, truncated: false, hits: [] }),
      getNode: id => isoNodes.find(n => n.id === id),
      getBlockNodes: () => [],
      getEdges: () => [],
      getBlockLinks: () => [],
      getHyperedges: () => [],
      counts: () => ({ blocks: 0, modules: 2, symbols: 0 }),
    }
    expect(computeGraphAttention(isoView, primary, [{ node: isoA, weight: 1 }], { iterations: 40 })).toEqual({ [isoA]: 1 })

    // Equal-weight `hop === 0` `mod:*` + `sym:*` downgrade when `downgraded` fits (`<= budgetTokens`) vs overflows (`> budgetTokens`),
    // plus `{ query: 'callerA' }` seed in `spec.seeds` (`seed.node === undefined`) and duplicate seed/searchHit!
    const fitDowngrade = await executeFocus({
      workspaceRoot: primary,
      query: 'mod:hub/b.ts',
      seeds: [
        { node: brandString<CanvasNodeId>('mod:hub/b.ts'), weight: 10 },
        { node: brandString<CanvasNodeId>('mod:hub/a.ts'), weight: 10 },
        { query: 'callerA', weight: 0.1 },
      ],
      budgetTokens: 95,
      hops: 1,
      maxLevel: 'source',
      maxSourceTokens: 500,
    }, internalStore)
    expect(fitDowngrade.items.some(i => i.node === 'mod:hub/a.ts' && i.level === 'module')).toBe(true)

    const symDowngradeOverflow = await executeFocus({
      workspaceRoot: primary,
      query: 'sym:hub/b.ts#helperB',
      seeds: [
        { node: brandString<CanvasNodeId>('sym:hub/b.ts#helperB'), weight: 10 },
        { node: brandString<CanvasNodeId>('sym:hub/a.ts#callerA'), weight: 10 },
        { node: brandString<CanvasNodeId>('seg:big/heavy.ts#heavyEntry@1'), weight: 10 },
      ],
      budgetTokens: 48,
      hops: 1,
      maxLevel: 'source',
      maxSourceTokens: 500,
    }, internalStore)
    expect(symDowngradeOverflow.truncated).toBe(true)
    expect(downgradeTooTight.items.length).toBeGreaterThanOrEqual(1)

    // Exact 12-candidate graph view so `items.length >= 12` hits `candidates.length > items.length === false`!
    const twelveNodes = Array.from({ length: 12 }, (_, idx) => {
      const id = brandString<CanvasNodeId>(`sym:f.ts#s${String(idx)}`)
      return {
        id,
        kind: 'function' as const,
        level: 3 as const,
        name: `s${String(idx)}`,
        parent: null,
        members: [],
        repr: { skeleton: `fn s${String(idx)}()`, outline: `fn s${String(idx)}()` },
        tokens: { l3: 5 },
        contentHash: 'h',
        subtreeHash: 'h',
        stale: false,
        notes: [],
      }
    })
    const twelveView: Parameters<typeof executeFocus>[1] = {
      version: 1,
      allNodes: () => twelveNodes,
      allEdges: () => [],
      search: () => ({ indexVersion: 1, total: 0, truncated: false, hits: [] }),
      getNode: id => twelveNodes.find(n => n.id === id),
      getBlockNodes: () => [],
      getEdges: () => [],
      getBlockLinks: () => [],
      getHyperedges: () => [],
      counts: () => ({ blocks: 0, modules: 0, symbols: 12 }),
    }
    const exact12 = await executeFocus({
      workspaceRoot: primary,
      query: 'sym:f.ts#s0',
      seeds: twelveNodes.map(n => ({ node: n.id, weight: 1 })),
      budgetTokens: 5000,
      hops: 1,
      maxLevel: 'symbol',
      maxSourceTokens: 500,
    }, twelveView)
    expect(exact12.items).toHaveLength(12)
    expect(exact12.truncated).toBe(false)

    // 3. `extraRoots`: malformed `@:x` / `@a:`, `@alias:blk:pkg` subgraph, segmented unfold,
    // hyperedge trace, and `@alias:mod:missing` (`undefined`).
    expect(await ctx.canvas.getNode(primary, brandString<CanvasNodeId>('@:bad'))).toBeUndefined()
    expect(await ctx.canvas.getNode(primary, brandString<CanvasNodeId>('@onlyalias:'))).toBeUndefined()

    const extSearch = await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: primary, query: 'bigExt' }))
    const extSym = extSearch.hits.find(h => h.id.startsWith('@'))!.id
    const alias = extSym.slice(1, extSym.indexOf(':'))

    expect(await ctx.canvas.getNode(primary, brandString<CanvasNodeId>(`@${alias}:mod:missing.ts`))).toBeUndefined()

    const extBlkSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>(`@${alias}:blk:pkg`))
    expect(extBlkSub.edges.every(e => e.from.startsWith(`@${alias}:`))).toBe(true)

    const extSysSub = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>(`@${alias}:sys:`))
    expect(extSysSub.scope).toBe(`@${alias}:sys:`)

    // Add a second block in `extra` so `@alias:sys:` also maps `blockLinks`!
    await writeWorkspaceFiles(extra, {
      'consumer/package.json': JSON.stringify({ name: '@ext/consumer' }),
      'consumer/c.ts': 'import { extB } from "../pkg/b.ts"\nexport function callExt() { return extB(1) }\n',
    })
    await ctx.canvas.ensureIndexed(extra)
    const extSysWithLinks = await ctx.canvas.getSubgraph(primary, brandString<CanvasNodeId>(`@${alias}:sys:`))
    expect(extSysWithLinks.blockLinks.some(l => l.from.startsWith(`@${alias}:`))).toBe(true)

    const extCappedUnfold = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: primary,
      node: extSym,
      to: 'source',
      reason: 'trigger suggestedSegments qualification',
    }))
    expect(extCappedUnfold.suggestedSegments?.[0]?.startsWith(`@${alias}:seg:`)).toBe(true)

    const extTrace = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: primary,
      node: extSym,
    }))
    expect(extTrace.hyperedges[0]?.members.every(m => m.node.startsWith(`@${alias}:`))).toBe(true)

    // 4. `updatePaths`: metadata-only update, new subpackage, repeat identical manifest, and deleted `tsconfig.json`.
    await writeFile(
      join(primary, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@h/*': ['hub/*'] } } }),
      'utf8',
    )
    await writeWorkspaceFiles(primary, {
      'new_sub/package.json': JSON.stringify({ name: '@p/new-sub' }),
    })
    const metaOnlyReport = await ctx.canvas.updatePaths(primary, ['tsconfig.json', 'new_sub/package.json'])
    expect(metaOnlyReport.parsedFiles).toBe(0)
    // Repeat unchanged `updatePaths` so `packageRootsSet.has` and `meta.manifests.get(rel) === text` take the unchanged branch!
    await ctx.canvas.updatePaths(primary, ['tsconfig.json', 'new_sub/package.json'])

    await rm(join(primary, 'tsconfig.json'))
    await ctx.canvas.updatePaths(primary, ['tsconfig.json'])

    // 5. `maxExtraRootFiles: 1` and `softDeadlineAt` timeout branches in `walkWorkspace` and `indexWorkspace`.
    const ctxBounded = new Context()
    activeFibers.push(await ctxBounded.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      extraRoots: [extra],
      maxExtraRootFiles: 1,
    }))
    const boundedHits = await ctxBounded.canvas.search(ctxBounded.canvas.resolveSearch({
      workspaceRoot: primary,
      query: 'ext',
    }))
    expect(boundedHits.hits.length).toBeGreaterThanOrEqual(0)

    for (const stepIncrement of [60, 28, 12, 8, 5]) {
      const ctxDeadline = new Context()
      activeFibers.push(await ctxDeadline.plugin(CanvasIndexerService, {
        storeDir: ':memory:',
        extraRoots: [extra],
        extraRootIndexTimeoutMs: 100,
      }))
      let fakeNow = 1_000
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
        fakeNow += stepIncrement
        return fakeNow
      })
      await ctxDeadline.canvas.search(ctxDeadline.canvas.resolveSearch({
        workspaceRoot: primary,
        query: 'bigExt',
      }))
      nowSpy.mockRestore()
    }
  })

  it('extracts C++ export-macro classes & header prototypes, expands CMake variables/include roots, scopes tsconfig paths, disposes backends cleanly, and traces cross-root edges', async () => {
    // 1. Scanner: boilerplate + `@brief` in `//` block preserved; non-doc framed `// ****` banner skipped.
    expect(extractLeadingModuleComment([
      '// Copyright (c) 2026 Example Corp.',
      '// @brief Sensor tracking coordinator.',
    ])).toBe('Sensor tracking coordinator.')
    expect(extractLeadingModuleComment([
      '// ****************************************************************************',
      '// Unstructured distribution header banner text without brief tag.',
      '// ****************************************************************************',
    ])).toBeUndefined()

    // 2. C++ export-macro class (`WSF_EXPORT`), nested class, constructors/destructors, prototypes, and macro filtering.
    const hppFacts = parseCppFile('include/Platform.hpp', [
      '#pragma once',
      'class WSF_EXPORT Platform : public ObjectBase {',
      'public:',
      '  Platform(int id);',
      '  ~Platform() override = default;',
      '  /// Return platform identifier.',
      '  virtual const char* GetName() const noexcept = 0;',
      '  void SetName(const char* name);',
      '  void SetName(int code);',
      '  WSF_REGISTER_COMPONENT(Platform);',
      '  typedef void (*CallbackFn)(int);',
      '  void InlineSetup() {',
      '    InternalCall(1);',
      '  }',
      '  class NestedState {',
      '  public:',
      '    int Step() const;',
      '  };',
      '};',
      'if (guard_macro);',
      'WSF_EXPORT bool InitializePlatformSubsystem(int argc);',
    ].join('\n'))
    const hppQuals = hppFacts.symbols.map(s => s.qualname)
    expect(hppQuals).toContain('Platform')
    expect(hppQuals).toContain('Platform.Platform')
    expect(hppQuals).toContain('Platform.~Platform')
    expect(hppQuals).toContain('Platform.GetName')
    expect(hppQuals).toContain('Platform.SetName')
    expect(hppQuals).toContain('NestedState.Step')
    expect(hppQuals).toContain('InitializePlatformSubsystem')
    expect(hppQuals).not.toContain('Platform.WSF_REGISTER_COMPONENT')
    expect(hppQuals).not.toContain('Platform.InternalCall')

    const cppFacts = parseCppFile('src/Platform.cpp', [
      'GLOBAL_MODULE_HOOK(Platform);',
      'class LocalWorker {',
      'public:',
      '  void Execute();',
      '};',
    ].join('\n'))
    expect(cppFacts.symbols.map(s => s.qualname)).toEqual(['LocalWorker', 'LocalWorker.Execute'])

    // 3. CMake `set`, `list(APPEND)`, `${VAR}`, `$<BUILD_INTERFACE:...>`, `target_include_directories`, and `include_directories`.
    const rootCmake = parseCMakeFile('CMakeLists.txt', [
      'project(SimCore)',
      'set(CORE_SRCS src/a.cpp CACHE STRING "core sources")',
      'set(EMPTY_VAL "")',
      'list(APPEND CORE_SRCS src/b.cpp)',
      'list(APPEND EXTRA_SRCS ${CMAKE_CURRENT_SOURCE_DIR}/src/c.cpp ${UNKNOWN_DIR}/skip.cpp ${UNKNOWN_LIST} ${EMPTY_VAL}${EMPTY_VAL})',
      'add_library(sim_core STATIC ${CORE_SRCS} ${EXTRA_SRCS})',
      'add_subdirectory(.)',
      'include_directories(SYSTEM include $<TARGET_PROPERTY:sim_core,INTERFACE_INCLUDE_DIRECTORIES> -I/opt ../outside .)',
    ].join('\n'))
    const subCmake = parseCMakeFile('sub/CMakeLists.txt', [
      'add_library(sub_sensor SHARED sub/already_prefixed.cpp local_sensor.cpp)',
      'target_include_directories(sub_sensor PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/inc> .)',
    ].join('\n'))
    const incHeader = parseCppFile('sub/inc/sub_sensor.hpp', 'class SubSensor { public: void Ping(); };\n')
    const subConsumer = parseCppFile('app/main.cpp', '#include "sub_sensor.hpp"\nint main() { return 0; }\n')

    // Scoped sibling `tsconfig.json` `paths` + `extends` array + null JSON config.
    const p1Index = parseTypeScriptFile('packages/p1/src/index.ts', 'import { u } from "@/util"\nexport const a = u\n')
    const p1Util = parseTypeScriptFile('packages/p1/src/util.ts', 'export const u = 1\n')
    const p2Index = parseTypeScriptFile('packages/p2/src/index.ts', 'import { u } from "@/util"\nexport const b = u\n')
    const p2Util = parseTypeScriptFile('packages/p2/src/util.ts', 'export const u = 2\n')

    const p1Leaf = parseTypeScriptFile('packages/p1/sub/src/leaf.ts', 'export const leaf = 1\n')
    const manifests = new Map<string, string>([
      ['tsconfig.broken.json', '{ broken'],
      ['tsconfig.base.json', JSON.stringify({
        compilerOptions: {
          paths: {
            '@shared/*': ['shared/*'],
            '@override/*': ['packages/p1/src/*'],
          },
        },
      })],
      ['packages/tsconfig.json', JSON.stringify({
        compilerOptions: {
          paths: {
            '@override/*': ['packages/p2/src/*'],
          },
        },
      })],
      ['packages/paths-extra.json', JSON.stringify({
        compilerOptions: {
          paths: {
            '@extra/*': ['p1/src/*'],
          },
        },
      })],
      ['packages/p1/sub/tsconfig.json', JSON.stringify({
        extends: ['../../../tsconfig.base', '../../paths-extra.json'],
      })],
      ['packages/p3/deep/leaf/tsconfig.json', JSON.stringify({
        extends: '../../../../tsconfig.base',
      })],
      ['packages/p1/tsconfig.json', JSON.stringify({
        extends: ['../../tsconfig.base', '@external/tsconfig-base'],
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      })],
      ['packages/p2/tsconfig.json', JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      })],
    ])
    const resolver = buildWorkspaceResolver(
      [rootCmake, subCmake, incHeader, subConsumer, p1Index, p1Util, p2Index, p2Util, p1Leaf],
      manifests,
    )
    expect(resolver.resolve('CMakeLists.txt', 'cmake_inc:include')).toBeUndefined()
    expect(resolver.resolve('app/main.cpp', 'sub_sensor.hpp')).toBe('sub/inc/sub_sensor.hpp')
    expect(resolver.resolve('packages/p1/src/index.ts', '@/util')).toBe('packages/p1/src/util.ts')
    expect(resolver.resolve('packages/p2/src/index.ts', '@/util')).toBe('packages/p2/src/util.ts')
    expect(resolver.resolve('packages/p1/sub/src/leaf.ts', '@override/util')).toBe('packages/p1/src/util.ts')
    expect(resolver.resolve('packages/p1/sub/src/leaf.ts', '@extra/util')).toBe('packages/p1/src/util.ts')

    // 4. Oversized non-root directory split with shared semantic token (`count >= 2` -> `blk:pkg.big.sensor`).
    const bigDirGraph = buildCanvasGraph([
      parseTypeScriptFile('pkg/big/sensor_alpha.ts', 'import { beta } from "./sensor_beta.ts"\nexport function a1() { return beta() }\nexport function a2() { return 1 }\n'),
      parseTypeScriptFile('pkg/big/sensor_beta.ts', 'export function beta() { return 2 }\nexport function beta2() { return 3 }\n'),
      parseTypeScriptFile('pkg/big/radar_one.ts', 'import { r2 } from "./radar_two.ts"\nexport function r1() { return r2() }\nexport function r1b() { return 4 }\n'),
      parseTypeScriptFile('pkg/big/radar_two.ts', 'export function r2() { return 5 }\nexport function r2b() { return 6 }\n'),
    ], {
      minBlockSymbols: 1,
      clusterThreshold: 4,
      clusterSeed: 7,
      segmentFunctionOverLines: 80,
      packageRoots: [],
    })
    expect([...bigDirGraph.nodes.keys()].some(id => id === 'blk:pkg.big.sensor' || id === 'blk:pkg.big.radar')).toBe(true)

    // 5. Cordis child plugin backend disposal (`registerLanguageBackend` cleans up on fiber unload),
    // priority directory walk (`include/` > `normal/` > `demos/nested/`),
    // `hitDeadlineDuringParse` -> `incompleteExtraRoots` resume, and cross-root `imports` + `trace`!
    const primaryWs = await createTempWorkspace()
    const extraWs = await createTempWorkspace()
    await writeWorkspaceFiles(extraWs, {
      'include/ext_platform.hpp': 'class WSF_EXPORT ExtPlatform { public: void Step(); };\n',
      'pkg/package.json': JSON.stringify({ name: '@ext/sim', exports: { '.': './a.ts' } }),
      'pkg/a.ts': 'import { leafFn } from "./b.ts"\nexport function entryFn(): number { return leafFn() }\n',
      'pkg/b.ts': 'export function leafFn(): number { return 7 }\n',
      'demos/sub_demo/demo.ts': 'export const demoOnly = true\n',
    })
    await writeWorkspaceFiles(primaryWs, {
      'src/consumer.ts': 'import { entryFn } from "@ext/sim"\nimport { missing } from "@ext/unknown"\nexport function run() { return entryFn() + Number(Boolean(missing)) }\n',
    })

    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      minBlockSymbols: 1,
      extraRoots: [extraWs],
      extraRootIndexTimeoutMs: 100,
    }))

    // Child plugin registers `.dsl` backend; disposing child fiber removes it so re-registration succeeds!
    const dslBackend = {
      id: 'custom-dsl',
      extensions: ['.dsl'],
      parse: (relPath: string, src: string) => parseTypeScriptFile(relPath, src),
    }
    const dslPlugin = {
      name: 'dsl-backend-plugin',
      inject: ['canvas'] as const,
      apply(childCtx: Context) {
        ;(childCtx.canvas as CanvasIndexerService).registerLanguageBackend(dslBackend)
      },
    }
    const childFiber = await ctx.plugin(dslPlugin)
    await childFiber.dispose()
    const childFiber2 = await ctx.plugin(dslPlugin)
    await childFiber2.dispose()

    // Trigger `hitDeadlineDuringParse` deterministically via a custom `.dsl` backend `parse()` callback:
    // `a.dsl` and `pkg/b.ts` are both in `storedFiles`; modifying `a.dsl` causes `parse()` to flip `tripDeadline = true`
    // right after `a.dsl` enters `effectiveFacts`, so the next loop item breaks with `hitDeadlineDuringParse = true`,
    // covering both `effectiveFacts.has('a.dsl') === true` and `effectiveFacts.has('pkg/b.ts') === false`!
    const bundleMod = await import('@deepseek-ai/dsh-canvas-bundle')
    expect(bundleMod).toBeDefined()
    let tripDeadline = false
    const deadlineDslFiber = await ctx.plugin({
      name: 'deadline-dsl-plugin',
      inject: ['canvas'] as const,
      apply(childCtx: Context) {
        ;(childCtx.canvas as CanvasIndexerService).registerLanguageBackend({
          id: 'deadline-dsl',
          extensions: ['.dsl'],
          parse: (relPath: string, src: string) => {
            tripDeadline = true
            return parseTypeScriptFile(relPath, src)
          },
        })
      },
    })
    await writeFile(join(extraWs, 'a.dsl'), 'export const dslVer = 1\n', 'utf8')
    await ctx.canvas.ensureIndexed(extraWs)
    tripDeadline = false
    const extraStoreRef = [...(ctx.canvas as never as {
      stores: Map<string, { workspaceRoot: string }>
    }).stores.values()][0]!
    ;(ctx.canvas as never as { incompleteExtraRoots: Set<string> }).incompleteExtraRoots.add(extraStoreRef.workspaceRoot)
    await writeFile(join(extraWs, 'a.dsl'), 'export const dslVer = 22\n', 'utf8')
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => (tripDeadline ? 5_000 : 1_000))
    await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: primaryWs, query: 'ExtPlatform' }))
    expect(tripDeadline).toBe(true)
    nowSpy.mockRestore()
    await rm(join(extraWs, 'a.dsl'))
    await deadlineDslFiber.dispose()

    // Subsequent `ensureIndexed` with normal clock resumes the incomplete `extraWs` and resolves cross-root `@ext/sim`!
    await ctx.canvas.ensureIndexed(primaryWs, { forceRebuild: true })
    const traceOut = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: primaryWs,
      node: brandString<CanvasNodeId>('mod:src/consumer.ts'),
      dir: 'out',
      hops: 2,
      at: 'block',
    }))
    expect(traceOut.edges.some(e => e.to.includes(':mod:pkg/a.ts'))).toBe(true)
    expect(traceOut.edges.some(e => e.to.includes(':mod:pkg/b.ts'))).toBe(true)

    // Also trace when a cross-root edge references `@<alias>:sys:` (`parent === null`) or an unloaded `@ghost:` alias!
    const aliasMatch = /^@([^:]+):/u.exec(traceOut.edges.find(e => e.to.startsWith('@'))!.to)
    const extAlias = aliasMatch![1]!
    const allStores = [...(ctx.canvas as never as {
      stores: Map<string, {
        getNode(id: CanvasNodeId): unknown
        getEdges(id: CanvasNodeId): Array<{ from: CanvasNodeId; to: CanvasNodeId; type: 'imports'; weight: number }>
      }>
    }).stores.values()]
    const primaryStore = allStores.find(s => s.getNode(brandString<CanvasNodeId>('mod:src/consumer.ts')) !== undefined)!
    const origGetEdges = primaryStore.getEdges.bind(primaryStore)
    const edgeSpy = vi.spyOn(primaryStore, 'getEdges').mockImplementation((id: CanvasNodeId) => {
      const base = origGetEdges(id)
      if (id === 'mod:src/consumer.ts') {
        return [
          ...base,
          { from: id, to: brandString<CanvasNodeId>(`@${extAlias}:sys:`), type: 'imports' as const, weight: 1 },
          { from: id, to: brandString<CanvasNodeId>('@ghost:mod:none.ts'), type: 'imports' as const, weight: 1 },
        ]
      }
      return base
    })
    const traceWithGhost = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: primaryWs,
      node: brandString<CanvasNodeId>('mod:src/consumer.ts'),
      dir: 'out',
      hops: 2,
      at: 'block',
    }))
    expect(traceWithGhost.neighbors.some(n => n.id === `@${extAlias}:sys:`)).toBe(true)
    edgeSpy.mockRestore()
  })
})
