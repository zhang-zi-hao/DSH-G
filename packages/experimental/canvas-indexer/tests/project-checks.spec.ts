import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CanvasError, type CanvasHyperedgeId, type CanvasNode, type CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import { afterEach, describe, expect, it } from 'vitest'
import CanvasIndexerService, {
  discoverWorkspaceProjectChecks,
  inspectProjectChecks,
  isProjectCheckManifestFilename,
  isProjectCheckPresenceFilename,
  isVerificationScript,
} from '../src/index.ts'
import { isPathOutsideRoot } from '../src/project-checks.ts'
import { buildPprCsrGraph, computeGraphAttention, type SearchableGraphView } from '../src/ppr.ts'
import { buildLineOffsets, maskCommentsAndStrings } from '../src/scanner.ts'

const tempDirs: string[] = []
const activeFibers: Array<{ dispose(): Promise<void> | void }> = []

async function createTempDir(prefix = 'dsh-canvas-checks-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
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

describe('static project_checks discovery and workspace confinement', () => {
  it('classifies manifest filenames and verification script names accurately', () => {
    expect(isProjectCheckManifestFilename('package.json')).toBe(true)
    expect(isProjectCheckManifestFilename('pyproject.toml')).toBe(true)
    expect(isProjectCheckManifestFilename('setup.cfg')).toBe(true)
    expect(isProjectCheckManifestFilename('tox.ini')).toBe(true)
    expect(isProjectCheckManifestFilename('cmakelists.txt')).toBe(true)
    expect(isProjectCheckManifestFilename('readme.md')).toBe(false)

    expect(isProjectCheckPresenceFilename('pnpm-lock.yaml')).toBe(true)
    expect(isProjectCheckPresenceFilename('yarn.lock')).toBe(true)
    expect(isProjectCheckPresenceFilename('package-lock.json')).toBe(true)
    expect(isProjectCheckPresenceFilename('npm-shrinkwrap.json')).toBe(true)
    expect(isProjectCheckPresenceFilename('bun.lock')).toBe(true)
    expect(isProjectCheckPresenceFilename('bun.lockb')).toBe(true)
    expect(isProjectCheckPresenceFilename('pytest.ini')).toBe(true)
    expect(isProjectCheckPresenceFilename('cargo.toml')).toBe(true)
    expect(isProjectCheckPresenceFilename('go.mod')).toBe(true)
    expect(isProjectCheckPresenceFilename('index.ts')).toBe(false)

    expect(isVerificationScript('test')).toBe(true)
    expect(isVerificationScript('test:unit')).toBe(true)
    expect(isVerificationScript('check:ci')).toBe(true)
    expect(isVerificationScript('build')).toBe(true)
    expect(isVerificationScript('lint:fix')).toBe(true)
    expect(isVerificationScript('typecheck')).toBe(true)
    expect(isVerificationScript('test-unit')).toBe(false)
    expect(isVerificationScript('dev')).toBe(false)
    expect(isVerificationScript('test:foo bar')).toBe(false)
    expect(isVerificationScript('test:foo;rm')).toBe(false)
  })

  it('discovers Node, Python, Rust, Go, and CMake checks with monorepo inheritance and diagnostics', () => {
    const manifests = new Map<string, string>([
      ['package.json', `\uFEFF${JSON.stringify({
        packageManager: 'pnpm@10.0.0',
        scripts: {
          test: 'vitest run',
          'test:e2e': 'vitest run e2e',
          typecheck: 'tsc --noEmit',
          lint: 'oxlint',
          check: 'pnpm run lint',
          build: 'tsdown',
          dev: 'vite',
          'bad-nonstring': 123,
        },
      })}`],
      ['packages/sub/package.json', JSON.stringify({
        scripts: { test: 'vitest run' },
      })],
      ['packages/deep/nested/package.json', JSON.stringify({
        scripts: { build: 'tsc' },
      })],
      ['packages/conflict/package.json', JSON.stringify({
        scripts: { test: 'jest' },
      })],
      ['packages/bad-json/package.json', '{ invalid'],
      ['packages/array-json/package.json', '["not-an-object"]'],
      ['packages/bad-pm/package.json', JSON.stringify({
        packageManager: 'poetry@1.8.0',
        scripts: { test: 'x' },
      })],
      ['packages/npm-dual/package.json', JSON.stringify({
        scripts: { test: 'node --test' },
      })],
      ['py-pyproject/pyproject.toml', [
        '\uFEFF# leading comment',
        '[project]',
        'name = "demo" # inline # comment',
        'description = """',
        'multi-line doc',
        '"""',
        'arr_multi = ["""',
        'inside array',
        '"""]',
        'single_tri = \'\'\'one line\'\'\'',
        'escaped = "hello \\"world\\" # not a comment"',
        'single_q = \'a # b\'',
        'deps = [',
        '  "pytest",',
        ']',
        '[tool.pytest.ini_options]',
        'testpaths = ["tests"]',
      ].join('\r\n')],
      ['py-inline/pyproject.toml', '[tool]\npytest = { minversion = "8.0" }\n'],
      ['py-top/pyproject.toml', 'tool.pytest = { addopts = "-q" }\n'],
      ['py-top-sub/pyproject.toml', 'tool.pytest.ini_options = { addopts = "-q" }\n'],
      ['py-no-pytest/pyproject.toml', '[project]\nname = "no-pytest"\n'],
      ['py-no-pytest/setup.cfg', '[metadata]\nname = x\n'],
      ['py-array-table/pyproject.toml', '[[tool.pytest.plugins]]\nname = "x"\n'],
      ['py-bad-unclosed/pyproject.toml', '[tool.pytest\naddopts = "-q"\n'],
      ['py-bad-empty/pyproject.toml', '[]\n'],
      ['py-bad-seg/pyproject.toml', '[tool..pytest]\n'],
      ['py-bad-kv/pyproject.toml', '[tool]\nmissing_equals\n'],
      ['py-bad-str/pyproject.toml', '[tool]\nname = "unterminated\n'],
      ['py-setup/setup.cfg', '[metadata]\nname = x\r\n[tool:pytest]\r\naddopts = -q\r\n'],
      ['py-tox/tox.ini', '[tox]\nenvlist = py312\n[pytest]\naddopts = -q\n'],
      ['py-ini/pyproject.toml', '[project]\nname = "x"\n'],
      ['rust-pkg/Cargo.toml', '[package]\nname = "demo"\n'],
      ['go-pkg/go.mod', 'module example.com/demo\n'],
      ['cmake-plain/CMakeLists.txt', 'project(demo)\n# enable_testing()\nadd_library(demo a.cpp)\n'],
      ['cmake-test/CMakeLists.txt', 'project(demo)\nenable_testing()\nadd_test(NAME t1 COMMAND demo)\n'],
      ['ignored/readme.md', '# ignored\n'],
    ])
    const present = new Set<string>([
      'packages/conflict/pnpm-lock.yaml',
      'packages/conflict/package-lock.json',
      'packages/npm-dual/package-lock.json',
      'packages/npm-dual/npm-shrinkwrap.json',
      'py-ini/pytest.ini',
      'ignored/notes.txt',
    ])

    const index = discoverWorkspaceProjectChecks(manifests, present)

    // Root inherits pnpm from packageManager and filters only verification scripts.
    const rootLoc = index.resolveForDirectory('')
    expect(rootLoc?.directory).toBe('.')
    expect(rootLoc?.checks.map(c => c.argv.join(' '))).toEqual([
      'pnpm run build',
      'pnpm run check',
      'pnpm run lint',
      'pnpm run test',
      'pnpm run test:e2e',
      'pnpm run typecheck',
    ])
    expect(rootLoc?.checks[0]?.managerSource).toBe('package.json')

    // Subpackage inherits pnpm from root across intermediate directories.
    expect(index.resolveForDirectory('packages/sub/src')?.checks).toEqual([
      { argv: ['pnpm', 'run', 'test'], cwd: 'packages/sub', source: 'packages/sub/package.json', managerSource: 'package.json' },
    ])
    expect(index.resolveForDirectory('packages/deep/nested')?.checks).toEqual([
      { argv: ['pnpm', 'run', 'build'], cwd: 'packages/deep/nested', source: 'packages/deep/nested/package.json', managerSource: 'package.json' },
    ])

    // Conflicting lockfiles suppress scripts and emit diagnostic.
    const conflict = index.resolveForDirectory('packages/conflict')
    expect(conflict?.checks).toEqual([])
    expect(conflict?.issues[0]).toContain('Conflicting package-manager lockfiles')

    // Non-conflicting npm lockfiles (package-lock.json + npm-shrinkwrap.json) resolve cleanly.
    expect(index.resolveForDirectory('packages/npm-dual')?.checks).toEqual([
      { argv: ['npm', 'run', 'test'], cwd: 'packages/npm-dual', source: 'packages/npm-dual/package.json', managerSource: 'packages/npm-dual/npm-shrinkwrap.json' },
    ])

    // Invalid JSON, non-object JSON, unrecognized packageManager.
    expect(index.resolveForDirectory('packages/bad-json')?.issues[0]).toContain('Invalid package.json')
    expect(index.resolveForDirectory('packages/array-json')?.issues).toEqual(['package.json must contain an object'])
    expect(index.resolveForDirectory('packages/bad-pm')?.issues).toEqual(['Unrecognized packageManager in package.json'])

    // Python variants and TOML errors.
    expect(index.resolveForDirectory('py-pyproject')?.checks).toEqual([
      { argv: ['python', '-m', 'pytest'], cwd: 'py-pyproject', source: 'py-pyproject/pyproject.toml' },
    ])
    expect(index.resolveForDirectory('py-inline')?.checks[0]?.source).toBe('py-inline/pyproject.toml')
    expect(index.resolveForDirectory('py-top')?.checks[0]?.source).toBe('py-top/pyproject.toml')
    expect(index.resolveForDirectory('py-top-sub')?.checks[0]?.source).toBe('py-top-sub/pyproject.toml')
    expect(index.resolveForDirectory('py-no-pytest')?.directory).toBe('.')
    expect(index.resolveForDirectory('/')?.directory).toBe('.')
    expect(index.resolveForDirectory('py-array-table')?.checks[0]?.source).toBe('py-array-table/pyproject.toml')
    expect(index.resolveForDirectory('py-setup')?.checks[0]?.source).toBe('py-setup/setup.cfg')
    expect(index.resolveForDirectory('py-tox')?.checks[0]?.source).toBe('py-tox/tox.ini')
    expect(index.resolveForDirectory('py-ini')?.checks[0]?.source).toBe('py-ini/pytest.ini')
    expect(index.resolveForDirectory('py-bad-unclosed')?.issues[0]).toContain('unclosed table header')
    expect(index.resolveForDirectory('py-bad-empty')?.issues[0]).toContain('empty table header')
    expect(index.resolveForDirectory('py-bad-seg')?.issues[0]).toContain('invalid table header')
    expect(index.resolveForDirectory('py-bad-kv')?.issues[0]).toContain('expected key = value')
    expect(index.resolveForDirectory('py-bad-str')?.issues[0]).toContain('unterminated string')

    // Rust, Go, CMake.
    expect(index.resolveForDirectory('rust-pkg')?.checks).toEqual([
      { argv: ['cargo', 'test'], cwd: 'rust-pkg', source: 'rust-pkg/Cargo.toml' },
    ])
    expect(index.resolveForDirectory('go-pkg')?.checks).toEqual([
      { argv: ['go', 'test', './...'], cwd: 'go-pkg', source: 'go-pkg/go.mod' },
    ])
    expect(index.resolveForDirectory('cmake-plain')?.checks.map(c => c.argv.join(' '))).toEqual([
      'cmake --build build',
    ])
    expect(index.resolveForDirectory('cmake-test')?.checks.map(c => c.argv.join(' '))).toEqual([
      'cmake --build build',
      'ctest --test-dir build --output-on-failure',
    ])

    // Empty workspace returns undefined on lookup; presentFiles without text skips cleanly.
    expect(discoverWorkspaceProjectChecks(new Map()).resolveForDirectory('a/b')).toBeUndefined()
    expect(discoverWorkspaceProjectChecks(new Map(), new Set(['package.json', 'pyproject.toml', 'setup.cfg'])).byDirectory.size).toBe(0)
  })

  it('inspects filesystem manifests nearest-first and enforces symlink confinement', async () => {
    const root = await createTempDir()
    const outside = await createTempDir('dsh-canvas-outside-')
    await writeFiles(outside, {
      'secret-package.json': JSON.stringify({ packageManager: 'yarn@4.0.0', scripts: { test: 'echo leaked' } }),
      'outside.txt': 'secret\n',
    })
    await writeFiles(root, {
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'package.json': JSON.stringify({ scripts: { test: 'vitest', lint: 'oxlint' } }),
      'packages/app/package.json': JSON.stringify({ scripts: { build: 'tsc' } }),
      'packages/app/src/main.ts': 'export const x = 1\n',
      'packages/empty/src/file.ts': 'export const y = 2\n',
      'packages/escape/src/keep.ts': 'export const z = 3\n',
    })

    // Directory named `package.json` is skipped (`!fileInfo.isFile()`), and directory junction pointing outside workspace is ignored.
    await mkdir(join(root, 'packages/dir-named/package.json'), { recursive: true })
    const fromDirNamed = await inspectProjectChecks(root, 'packages/dir-named', new AbortController().signal)
    expect(fromDirNamed.map(l => l.directory)).toEqual(['.'])

    // Directory with only a `package.json` that has no scripts/issues produces no location of its own.
    await writeFiles(root, { 'packages/no-scripts/package.json': JSON.stringify({ name: 'empty' }) })
    const fromNoScripts = await inspectProjectChecks(root, 'packages/no-scripts')
    expect(fromNoScripts.map(l => l.directory)).toEqual(['.'])

    // In-workspace path starting with `..` (e.g. `..config`) MUST NOT be falsely rejected, while `..` and `../` are rejected.
    expect(isPathOutsideRoot(root, join(root, '..config', 'package.json'))).toBe(false)
    expect(isPathOutsideRoot(root, dirname(root))).toBe(true)
    expect(isPathOutsideRoot(root, join(dirname(root), 'sibling'))).toBe(true)
    if (process.platform === 'win32') {
      const otherDrive = root[0]?.toUpperCase() === 'Z' ? 'Y:\\escape' : 'Z:\\escape'
      expect(isPathOutsideRoot(root, otherDrive)).toBe(true)
    }

    await writeFiles(root, { '..config/package.json': JSON.stringify({ scripts: { test: 'vitest' } }) })
    const fromDotDotDir = await inspectProjectChecks(root, '..config')
    expect(fromDotDotDir.map(l => l.directory)).toEqual(['..config', '.'])

    // Symlink/junction confinement test.
    const fromFile = await inspectProjectChecks(root, 'packages/app/src/main.ts')
    expect(fromFile.map(l => l.directory)).toEqual(['packages/app', '.'])
    expect(fromFile[0]?.checks).toEqual([
      { argv: ['pnpm', 'run', 'build'], cwd: 'packages/app', source: 'packages/app/package.json', managerSource: 'pnpm-lock.yaml' },
    ])

    const fromRoot = await inspectProjectChecks(root)
    expect(fromRoot).toHaveLength(1)
    expect(fromRoot[0]?.directory).toBe('.')

    // Error handling: outside target, missing target, missing root, file-as-root, aborted signal.
    await expect(inspectProjectChecks(root, join(outside, 'outside.txt'))).rejects.toThrow(CanvasError)
    await expect(inspectProjectChecks(root, 'does/not/exist.ts')).rejects.toThrow(CanvasError)
    await expect(inspectProjectChecks(join(root, 'missing-root'))).rejects.toThrow(CanvasError)
    await expect(inspectProjectChecks(join(root, 'package.json'))).rejects.toThrow(CanvasError)

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(inspectProjectChecks(root, undefined, aborted.signal)).rejects.toThrow('cancelled')
  })

  it('wires static checks into CanvasIndexerService, <canvas-map>, unfold(block/boundary), and incremental updates', async () => {
    const root = await createTempDir()
    const outside = await createTempDir('dsh-canvas-outside-src-')
    await writeFiles(outside, { 'secret.ts': 'export const secret = 42\n' })
    await writeFiles(root, {
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'package.json': JSON.stringify({
        name: 'workspace-root',
        scripts: {
          test: 'vitest run',
          typecheck: 'tsc --noEmit',
          lint: 'oxlint',
          check: 'pnpm run lint',
          build: 'tsdown',
        },
      }),
      'packages/alpha/package.json': JSON.stringify({
        name: '@demo/alpha',
        scripts: { test: 'vitest run', build: 'tsc' },
      }),
      'packages/alpha/src/index.ts': 'export function alpha() { return 1 }\n',
      'packages/alpha/test/a.ts': 'import { alpha } from "../src/index.ts"\nexport function runAlpha() { return alpha() }\n',
      'packages/broken/package.json': '{ broken json',
      'packages/broken/src/index.ts': 'export function broken() { return 0 }\n',
      'a_sub/root_b.ts': 'export function rootB() { return 2 }\n',
      'z_root.ts': 'export function zRoot() { return 3 }\n',
    })

    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 10 }))
    await ctx.canvas.ensureIndexed(root)

    const alphaId = brandString<CanvasNodeId>('blk:packages.alpha')
    const brokenId = brandString<CanvasNodeId>('blk:packages.broken')
    const alphaNode = await ctx.canvas.getNode(root, alphaId)
    expect(alphaNode?.repr.contract?.checks).toEqual([
      { argv: ['pnpm', 'run', 'build'], cwd: 'packages/alpha', source: 'packages/alpha/package.json', managerSource: 'pnpm-lock.yaml' },
      { argv: ['pnpm', 'run', 'test'], cwd: 'packages/alpha', source: 'packages/alpha/package.json', managerSource: 'pnpm-lock.yaml' },
    ])

    const brokenNode = await ctx.canvas.getNode(root, brokenId)
    expect(brokenNode?.repr.contract?.checkIssues?.[0]).toContain('Invalid package.json')

    // `<canvas-map>` surfaces compact checks and check-issues deterministically.
    const snap1 = await ctx.canvas.getSnapshot(root)
    const snap2 = await ctx.canvas.getSnapshot(root)
    expect(snap1.mapText).toBe(snap2.mapText)
    expect(snap1.mapText).toContain('checks: (packages/alpha) pnpm run test, (packages/alpha) pnpm run build')
    expect(snap1.mapText).toContain('check-issues: 1')

    // `unfold(block)` and `unfold(boundary)` surface full checks and issues.
    const blockDetail = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: root, node: alphaId, to: 'block', reason: 'inspect checks',
    }))
    expect(blockDetail.text).toContain('checks: (packages/alpha) pnpm run build; (packages/alpha) pnpm run test')

    const brokenDetail = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: root, node: brokenId, to: 'block', reason: 'inspect check issues',
    }))
    expect(brokenDetail.text).toContain('checkIssues: Invalid package.json')

    const boundaryDetail = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: root, node: brokenId, to: 'boundary', reason: 'inspect boundary issues',
    }))
    expect(boundaryDetail.text).toContain('checkIssues: Invalid package.json')

    const alphaBoundary = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: root, node: alphaId, to: 'boundary', reason: 'inspect boundary checks',
    }))
    expect(alphaBoundary.text).toContain('checks: (packages/alpha) pnpm run test, (packages/alpha) pnpm run build')

    // Incremental `updatePaths` detects a newly added lockfile conflict and updates block contract.
    await writeFile(join(root, 'packages/alpha/package-lock.json'), '{}', 'utf8')
    await writeFile(join(root, 'packages/alpha/yarn.lock'), '', 'utf8')
    await ctx.canvas.updatePaths(root, ['packages/alpha/package-lock.json', 'packages/alpha/yarn.lock'])
    const conflictAlpha = await ctx.canvas.getNode(root, alphaId)
    expect(conflictAlpha?.repr.contract?.checkIssues?.[0]).toContain('Conflicting package-manager lockfiles')

    // `setSummary` clears `stale` in-place when updating a stale block after an edit!
    await ctx.canvas.setSummary(root, alphaId, 'Initial alpha summary.')
    await writeFile(join(root, 'packages/alpha/src/index.ts'), 'export function alpha() { return 2 }\n', 'utf8')
    await ctx.canvas.updatePaths(root, ['packages/alpha/src/index.ts'])
    const staleAlpha = await ctx.canvas.getNode(root, alphaId)
    expect(staleAlpha?.stale).toBe(true)
    const refreshedAlpha = await ctx.canvas.setSummary(root, alphaId, 'Updated alpha summary.')
    expect(refreshedAlpha.stale).toBe(false)
    expect((await ctx.canvas.getSnapshot(root)).staleNodes).not.toContain(alphaId)

    // Exercise concurrent consumer leases releasing without active disposal waiters.
    const releaseA = ctx.canvas.retainConsumer()
    const releaseB = ctx.canvas.retainConsumer()
    releaseA()
    releaseB()

    // Distance with maxHops <= 0 fast-path.
    expect(await ctx.canvas.distance(root, alphaId, brokenId, 0)).toBe(Infinity)

    // Directory junction pointing outside workspace works on Windows without Developer Mode and on POSIX!
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await symlink(outside, join(root, 'packages/alpha/linked-out'), linkType)
    await ctx.canvas.updatePaths(root, ['packages/alpha/linked-out/secret.ts'])
    expect(await ctx.canvas.getNode(root, brandString<CanvasNodeId>('mod:packages/alpha/linked-out/secret.ts'))).toBeUndefined()

    // Replace an indexed subdirectory with a junction pointing outside workspace -> `unfold(source)` rejects!
    await rm(join(root, 'packages/alpha/src'), { recursive: true, force: true })
    await symlink(outside, join(root, 'packages/alpha/src'), linkType)
    await writeFile(join(outside, 'index.ts'), 'export const leaked = true\n', 'utf8')
    await expect(ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: root,
      node: brandString<CanvasNodeId>('mod:packages/alpha/src/index.ts'),
      to: 'source',
      reason: 'verify junction escape rejection',
    }))).rejects.toThrow(CanvasError)
  })

  it('exercises optimized scanner, PPR large-hyperedge star+ring backbone, and NaN guards', () => {
    // Scanner: astral Unicode preserves exact UTF-16 length; unclosed raw/block literals; no-comment fast path.
    const cleanCode = 'int main() { return 0; }\n'
    expect(maskCommentsAndStrings(cleanCode, 'cpp')).toBe(cleanCode)

    const withAstral = '// 🚀 comment\nconst char* s = "🎉";\nint x = 1;\n'
    const maskedAstral = maskCommentsAndStrings(withAstral, 'cpp')
    expect(maskedAstral.length).toBe(withAstral.length)
    expect(maskedAstral).toContain('int x = 1;')
    expect(buildLineOffsets(withAstral)).toEqual([0, 14, 36, 47])

    const unclosedBlock = 'int a = 1; /* unclosed\n\nline2'
    expect(maskCommentsAndStrings(unclosedBlock, 'cpp').length).toBe(unclosedBlock.length)
    expect(maskCommentsAndStrings('int a = 1; // eof comment', 'cpp')).toBe('int a = 1;               ')

    const unclosedGo = 'x := `unclosed\nline2'
    expect(maskCommentsAndStrings(unclosedGo, 'go').length).toBe(unclosedGo.length)

    const unclosedRust = 'let s = r#"unclosed\nline2'
    expect(maskCommentsAndStrings(unclosedRust, 'rust').length).toBe(unclosedRust.length)

    const unclosedCpp = 'auto s = R"(unclosed\nline2'
    expect(maskCommentsAndStrings(unclosedCpp, 'cpp').length).toBe(unclosedCpp.length)

    // PPR: hyperedge with > 16 members uses O(K) star+ring backbone, plus NaN damping/iterations & topScore <= 0 guards.
    const nodes: CanvasNode[] = Array.from({ length: 20 }, (_, i) => ({
      id: brandString<CanvasNodeId>(`sym:f.ts#fn${String(i)}`),
      kind: 'function',
      level: 3,
      name: `fn${String(i)}`,
      parent: null,
      members: [],
      repr: { skeleton: `fn${String(i)}()` },
      tokens: { l2: 4 },
      contentHash: `h${String(i)}`,
      subtreeHash: `h${String(i)}`,
      stale: false,
      notes: [],
    }))
    const bigHyper = {
      id: brandString<CanvasHyperedgeId>('he:env:BIG'),
      label: 'BIG',
      resource: 'env' as const,
      members: nodes.map(n => ({ node: n.id, role: 'read' as const })),
    }
    const csr = buildPprCsrGraph(nodes, [], [bigHyper])
    // 20 members in star+ring has 2*(19 + 18) = 74 transitions instead of 20*19 = 380!
    expect(csr.colIdx.length).toBe(74)

    const nodeById = new Map(nodes.map(n => [n.id, n]))
    const mockView: SearchableGraphView = {
      version: 1,
      getNode: id => nodeById.get(id),
      getBlockNodes: () => [],
      getEdges: () => [],
      getBlockLinks: () => [],
      getHyperedges: () => [bigHyper],
      counts: () => ({ blocks: 0, modules: 0, symbols: nodes.length }),
      allNodes: () => nodes,
      allEdges: () => [],
      search: () => ({
        indexVersion: 1,
        hits: [{ id: nodes[0]!.id, kind: 'function', score: 0, why: 'zero', preview: 'fn0' }],
        truncated: false,
        total: 1,
      }),
      getPprCsr: () => csr,
    }
    const attn = computeGraphAttention(
      mockView,
      '/ws',
      [{ node: nodes[0]!.id, weight: 1 }, { query: 'fn0', weight: 1 }],
      { damping: Number.NaN, iterations: Number.NaN },
    )
    expect(attn[nodes[0]!.id]).toBe(1)
    expect(attn[nodes[1]!.id]).toBeGreaterThan(0.05)
  })
})
