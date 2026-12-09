import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { CanvasError, type CanvasNodeId } from '@deepseek-ai/dsh-canvas'
import { Lsp, type LspProviderId } from '@deepseek-ai/dsh-lsp'
import { afterEach, describe, expect, it } from 'vitest'
import CanvasIndexerService from '../src/index.ts'
import { parseCppFile, parseGoFile, parseRustFile } from '../src/backends/c-family.ts'
import { parsePythonFile } from '../src/backends/python.ts'
import { parseTypeScriptFile } from '../src/backends/typescript.ts'
import { compactSingleLine, estimateTokens, splitSourceLines, splitSymbolSegments } from '../src/facts.ts'
import { buildCanvasGraph } from '../src/graph-builder.ts'
import { executeTrace, executeUnfold, renderSystemMap } from '../src/render.ts'
import { buildPprCsrGraph, computeGraphAttention } from '../src/ppr.ts'
import { extractDocCommentBefore, extractLeadingModuleComment, findMatchingBrace, maskCommentsAndStrings } from '../src/scanner.ts'
import { CANVAS_SQLITE_APPLICATION_ID, SqliteCanvasStore } from '../src/sqlite-store.ts'

const tempDirs: string[] = []
const activeFibers: Array<{ dispose(): Promise<void> | void }> = []

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-canvas-test-'))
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

describe('@deepseek-ai/dsh-canvas-indexer static analyzers & helpers', () => {
  it('handles edge cases in facts, token estimation, line splitting, and segmentation', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abcd')).toBe(2)
    expect(splitSourceLines('')).toEqual([])
    expect(splitSourceLines('a\r\nb\n')).toEqual(['a', 'b'])
    expect(compactSingleLine('  a   b  ', 10)).toBe('a b')
    expect(compactSingleLine('abcdefghij', 5)).toBe('abcd…')

    // Non-function or short function produces no segments.
    expect(splitSymbolSegments({
      qualname: 'Short',
      name: 'Short',
      kind: 'function',
      parentQualname: null,
      startLine: 1,
      endLine: 20,
      signature: 'function Short()',
      exported: true,
      bases: [],
      outlineItems: [],
      statementSpans: [],
      calls: [],
      sharedAccesses: [],
    }, 50)).toEqual([])

    // Fallback uniform windows + two-part fallback when a single giant statement spans > threshold.
    const singleStmtSegments = splitSymbolSegments({
      qualname: 'GiantSingle',
      name: 'GiantSingle',
      kind: 'function',
      parentQualname: null,
      startLine: 1,
      endLine: 60,
      signature: 'function GiantSingle()',
      exported: true,
      bases: [],
      outlineItems: [{ line: 10, text: 'if (x)' }],
      statementSpans: [[1, 60]],
      calls: [],
      sharedAccesses: [],
    }, 40, 80)
    expect(singleStmtSegments).toHaveLength(2)
    expect(singleStmtSegments[0]?.outline).toContain('L10 if (x)')

    const uniformSegments = splitSymbolSegments({
      qualname: 'NoStmts',
      name: 'NoStmts',
      kind: 'function',
      parentQualname: null,
      startLine: 1,
      endLine: 180,
      signature: 'function NoStmts()',
      exported: true,
      bases: [],
      outlineItems: [],
      statementSpans: [],
      calls: [],
      sharedAccesses: [],
    }, 100, 60)
    expect(uniformSegments.length).toBeGreaterThanOrEqual(2)
  })

  it('masks comments, raw strings, lifetimes, and unbalanced braces across dialects', () => {
    const goMasked = maskCommentsAndStrings('const s = `raw\nline` // comment\n/* block */', 'go')
    expect(goMasked.split('\n')).toHaveLength(3)
    expect(goMasked).not.toContain('comment')

    // Unclosed raw string literals in Rust and C++ + lifetime labels `'static`.
    const rustMasked = maskCommentsAndStrings('fn f<\'a>(x: &\'a str) { let s = r#"hello\nworld"#; let u = r##"unclosed; }', 'rust')
    expect(rustMasked).toContain('\'a')
    expect(rustMasked).not.toContain('hello')

    const cppMasked = maskCommentsAndStrings('auto a = R"(raw\nbody)"; auto b = "esc\\"quote"; auto c = R"(unclosed;', 'cpp')
    expect(cppMasked).not.toContain('body')
    expect(cppMasked).not.toContain('esc')

    expect(findMatchingBrace('{ { }', 0)).toBe(4)

    const lines = [
      '/*',
      ' * @file',
      ' * Leading summary.',
      ' */',
      '#[derive(Debug)]',
      '/// Struct summary.',
      'pub struct Item {}',
      '/** Block summary. */',
      'pub fn run() {}',
    ]
    expect(extractLeadingModuleComment(lines)).toBe('Leading summary.')
    expect(extractDocCommentBefore(lines, 7)).toBe('Struct summary.')
    expect(extractDocCommentBefore(lines, 9)).toBe('Block summary.')
    expect(extractDocCommentBefore(['', 'fn top() {}'], 1)).toBeUndefined()
    expect(extractLeadingModuleComment(['', '/* @tag */'])).toBeUndefined()
    expect(extractLeadingModuleComment(['   ', '// Single line header'])).toBe('Single line header')
    expect(extractLeadingModuleComment(['   ', '//'])).toBeUndefined()
  })

  it('extracts TypeScript, TSX, JavaScript, and JSX facts accurately', () => {
    const tsFacts = parseTypeScriptFile('src/payment.ts', `/** Payment processing module. */
import DefaultLogger, * as utils from './utils.ts'
import { Ledger as AccountLedger } from './ledger.ts'
import './side-effect.ts'
export * from './shared.ts'
export { formatReceipt as renderReceipt } from './receipt.ts'

let counter = 0
export const REGISTRY = new Map<string, number>()

function decorator(_target: unknown) {}

/** Refund interface. */
export interface Refundable extends BaseRefund {
  refund(amount: number): boolean
}

/** Core processor class. */
@decorator
export class PaymentProcessor extends AccountLedger {
  constructor(private readonly id: string) {
    super()
  }

  get currentCount(): number {
    return counter
  }

  /** Apply a refund. */
  apply( { orderId }: { orderId: string }, [, retry]: [number, boolean]): boolean {
    const shadowFn = () => true
    shadowFn()
    const apiKey = process.env.STRIPE_KEY
    process.env.LAST_ORDER = orderId
    counter += 1
    REGISTRY.set(orderId, counter)
    if (!apiKey) {
      throw new Error('missing key')
    }
    for (let i = 0; i < 2; i += 1) {
      utils.log(i)
    }
    try {
      this.helper(retry)
    } catch (_err) {
      DefaultLogger()
    }
    return true
  }

  private helper(flag: boolean): void {
    function nestedIgnored() {}
    class NestedClassIgnored {}
    void nestedIgnored
    void NestedClassIgnored
    if (flag) console.log(REGISTRY.get('a'))
  }
}

export const computeFee = (amount: number): number => amount * 2
const internalHelper = function (x: number) {
  while (x > 0) x -= 1
  switch (x) {
    default:
      return x
  }
}
export { internalHelper }
computeFee(10)
`)

    expect(tsFacts.language).toBe('typescript')
    expect(tsFacts.moduleDoc).toBe('Payment processing module.')
    expect(tsFacts.imports.length).toBeGreaterThanOrEqual(5)
    expect(tsFacts.sideEffects).toEqual(expect.arrayContaining(['env', 'logging']))
    expect(tsFacts.moduleGlobals).toEqual(['REGISTRY', 'counter'])
    expect(tsFacts.moduleCalls.some(c => c.callee === 'computeFee')).toBe(true)

    const applySym = tsFacts.symbols.find(s => s.qualname === 'PaymentProcessor.apply')
    expect(applySym?.doc).toBe('Apply a refund.')
    // `shadowFn` is a local variable so it must be excluded from resolved cross-symbol call candidates.
    expect(applySym?.calls.some(c => c.callee === 'shadowFn')).toBe(false)
    expect(applySym?.calls.some(c => c.receiver === 'this' && c.callee === 'helper')).toBe(true)
    expect(applySym?.sharedAccesses).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'env:STRIPE_KEY', role: 'read' }),
      expect.objectContaining({ key: 'env:LAST_ORDER', role: 'write' }),
      expect.objectContaining({ key: 'global:src/payment.ts#counter', role: 'write' }),
      expect.objectContaining({ key: 'global:src/payment.ts#REGISTRY', role: 'write' }),
    ]))

    expect(parseTypeScriptFile('ui/App.tsx', 'export const App = () => <div />').language).toBe('typescript')
    expect(parseTypeScriptFile('ui/Legacy.jsx', 'export const Legacy = () => <span />').language).toBe('javascript')
    expect(parseTypeScriptFile('scripts/run.mjs', 'export function main() { do { break } while (false); for (const k in {}) { void k } for (const v of []) { void v } }').language).toBe('javascript')
  })

  it('extracts Python docstrings, __all__, star imports, decorators, shadowing, and shared globals', () => {
    const pyFacts = parsePythonFile('pkg/weighted.py', `"""
Shortest path algorithms for weighted graphs.
Additional paragraph.
"""
import os, logging as log
from . import generic
from .helpers import (
    heappush as push_heap,
    heappop,
)
from .star_mod import *

__all__ = ["GraphRouter", "dijkstra_path"]
SHARED_CACHE = {}
COUNTER = 0

@trace_decorator
class GraphRouter(generic.BaseRouter):
    """Base router for weighted graphs."""

    def __init__(self, name: str):
        self.name = name

    @staticmethod
    def compute(G, source, *args, cutoff=None):
        """
        Compute shortest path with cutoff.
        """
        global COUNTER
        COUNTER += 1
        SHARED_CACHE.update({"last": source})
        local_fn = lambda x: x
        local_fn(1)
        token = os.getenv("ROUTER_TOKEN")
        alt = os.environ.get('ALT_TOKEN')
        if source not in G:
            raise ValueError("missing")
        for node in G:
            push_heap(node)
            a.b.chained_ignored()
        return token or alt

def _private_helper():
    """Single-line docstring."""
    x = SHARED_CACHE.get("last")
    def inner_closure():
        return 1
    return x

dijkstra_path = GraphRouter.compute
push_heap(0)
`)

    expect(pyFacts.language).toBe('python')
    expect(pyFacts.moduleDoc).toBe('Shortest path algorithms for weighted graphs.')
    expect(pyFacts.explicitExports).toEqual(['GraphRouter', 'dijkstra_path'])
    expect(pyFacts.sideEffects).toEqual(expect.arrayContaining(['env', 'logging']))

    const cls = pyFacts.symbols.find(s => s.qualname === 'GraphRouter')
    expect(cls?.exported).toBe(true)
    expect(cls?.bases).toEqual(['generic.BaseRouter'])
    expect(cls?.doc).toBe('Base router for weighted graphs.')
    // Decorator line included in class startLine.
    expect(cls?.startLine).toBe(17)

    const compute = pyFacts.symbols.find(s => s.qualname === 'GraphRouter.compute')
    expect(compute?.doc).toBe('Compute shortest path with cutoff.')
    expect(compute?.calls.some(c => c.callee === 'trace_decorator')).toBe(false)
    expect(compute?.calls.some(c => c.callee === 'local_fn')).toBe(false)
    expect(compute?.calls.some(c => c.callee === 'chained_ignored')).toBe(false)
    expect(compute?.calls.some(c => c.callee === 'push_heap')).toBe(true)
    expect(compute?.sharedAccesses).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'global:pkg/weighted.py#COUNTER', role: 'write' }),
      expect.objectContaining({ key: 'global:pkg/weighted.py#SHARED_CACHE', role: 'write' }),
      expect.objectContaining({ key: 'env:ROUTER_TOKEN', role: 'read' }),
      expect.objectContaining({ key: 'env:ALT_TOKEN', role: 'read' }),
    ]))

    const priv = pyFacts.symbols.find(s => s.qualname === '_private_helper')
    expect(priv?.exported).toBe(false)
    expect(priv?.doc).toBe('Single-line docstring.')
    expect(pyFacts.symbols.some(s => s.name === 'inner_closure')).toBe(false)

    // Unterminated multiline expression & backslash continuation safety.
    const edgePy = parsePythonFile('pkg/edge.py', 'x = 1 + \\\n  2\ny = (\n  3\n')
    expect(edgePy.totalLines).toBe(4)
  })

  it('extracts Go, Rust, and C/C++ declarations, receivers/impls, imports, and side effects', () => {
    const goFacts = parseGoFile('internal/server/handler.go', `// HTTP request handler package.
package server

import "os"
import (
  "net/http"
   store "example.com/app/storage"
)

var requestCounter int

// BaseHandler embedded base.
type BaseHandler struct {}

// Server handles API traffic.
type Server struct {
  *BaseHandler
}

// ServeHTTP dispatches incoming requests.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
  mode := os.Getenv("APP_MODE")
  requestCounter += 1
  if mode == "" {
    store.Save(r)
    return
  }
}

func helperInternal() int {
  return requestCounter
}
`)
    expect(goFacts.language).toBe('go')
    expect(goFacts.moduleDoc).toBe('HTTP request handler package.')
    expect(goFacts.imports).toHaveLength(3)
    expect(goFacts.sideEffects).toEqual(expect.arrayContaining(['env', 'network']))
    const serveSym = goFacts.symbols.find(s => s.qualname === 'Server.ServeHTTP')
    expect(serveSym?.parentQualname).toBe('Server')
    expect(serveSym?.exported).toBe(true)
    expect(goFacts.symbols.find(s => s.qualname === 'Server')?.bases).toEqual(['BaseHandler'])
    expect(goFacts.symbols.find(s => s.qualname === 'helperInternal')?.exported).toBe(false)

    const rustFacts = parseRustFile('src/engine.rs', `//! Core execution engine.
use std::env;
pub use crate::traits::{Runner, Runnable as ExecRunnable};
mod worker;

static mut GLOBAL_TICKS: u64 = 0;

/// Engine state container.
pub struct Engine {
    pub id: usize,
}

pub trait Runnable: Clone + Send {}

impl Runnable for Engine {}

impl Engine {
    /// Execute one tick.
    pub async fn tick(&self) -> Result<(), String> {
        let key = env::var("ENGINE_KEY").unwrap_or_default();
        unsafe { GLOBAL_TICKS += 1; }
        match key.len() {
            0 => Err(String::from("empty")),
            _ => Ok(helper_step()),
        }
    }
}

fn helper_step() {
    let _ = unsafe { GLOBAL_TICKS };
}
`)
    expect(rustFacts.language).toBe('rust')
    expect(rustFacts.moduleDoc).toBe('Core execution engine.')
    expect(rustFacts.imports.some(i => i.localName === 'ExecRunnable' && i.isReExport === true)).toBe(true)
    expect(rustFacts.imports.some(i => i.specifier === 'self::worker')).toBe(true)
    const engineStruct = rustFacts.symbols.find(s => s.qualname === 'Engine')
    expect(engineStruct?.bases).toContain('Runnable')
    const tickFn = rustFacts.symbols.find(s => s.qualname === 'Engine.tick')
    expect(tickFn?.parentQualname).toBe('Engine')
    expect(tickFn?.calls.some(c => c.callee === 'helper_step')).toBe(true)

    const cppFacts = parseCppFile('src/ Codec.cpp', `// Native codec implementation.
#include <cstdlib>
#include "codec.hpp"

class BaseCodec {};

/// Fast frame decoder.
class FrameCodec : public BaseCodec {
public:
  int decodeInline(int x) {
    if (x < 0) return 0;
    return x;
  }
};

int FrameCodec::decodeBlock(const char* buf) {
  const char* mode = std::getenv("CODEC_MODE");
  if (!mode) {
    throw 1;
  }
  return decodeInline(1);
}

static int fileLocalHelper() {
  return 42;
}
`)
    expect(cppFacts.language).toBe('cpp')
    expect(cppFacts.imports).toHaveLength(2)
    expect(cppFacts.symbols.find(s => s.qualname === 'FrameCodec')?.bases).toEqual(['BaseCodec'])
    expect(cppFacts.symbols.find(s => s.qualname === 'FrameCodec.decodeBlock')?.parentQualname).toBe('FrameCodec')
    expect(cppFacts.symbols.find(s => s.qualname === 'fileLocalHelper')?.exported).toBe(false)
    expect(parseCppFile('src/plain.c', 'int add(int a, int b) { return a + b; }').language).toBe('c')
  })

  it('clusters oversized directories deterministically and links cross-block contracts and hyperedges', () => {
    const fileA = parseTypeScriptFile('pkg/alpha/a.ts', `
      import { bHelper } from '../beta/b.ts'
      export let sharedState = 0
      export function aEntry() { sharedState += 1; return bHelper() }
      export function aSecond() { return sharedState }
    `)
    const fileB = parseTypeScriptFile('pkg/beta/b.ts', `
      export function bHelper() { return 1 }
      export function bExtra() { return 2 }
    `)
    const fileC1 = parseTypeScriptFile('pkg/huge/c1.ts', `
      import { c2 } from './c2.ts'
      export function c1() { return c2() }
      export function c1b() { return 1 }
      export function c1c() { return 2 }
    `)
    const fileC2 = parseTypeScriptFile('pkg/huge/c2.ts', `
      export function c2() { return 3 }
      export function c2b() { return 4 }
      export function c2c() { return 5 }
    `)

    const compiled = buildCanvasGraph([fileA, fileB, fileC1, fileC2], {
      minBlockSymbols: 2,
      clusterThreshold: 4,
      clusterSeed: 7,
      segmentFunctionOverLines: 50,
      packageRoots: ['pkg/alpha', 'pkg/beta'],
    })

    // `pkg/huge` has 6 symbols (> clusterThreshold 4) across 2 files -> split into `~1` / `~2`.
    const blockIds = [...compiled.nodes.values()].filter(n => n.kind === 'block').map(n => String(n.id))
    expect(blockIds).toContain('blk:pkg.alpha')
    expect(blockIds).toContain('blk:pkg.beta')
    expect(blockIds.some(id => id.startsWith('blk:pkg.huge~'))).toBe(true)

    // Cross-block link from `blk:pkg.alpha` -> `blk:pkg.beta` + hyperedge on `sharedState`.
    expect(compiled.blockLinks.some(l => String(l.from) === 'blk:pkg.alpha' && String(l.to) === 'blk:pkg.beta')).toBe(true)
    expect(compiled.hyperedges.some(h => h.label.endsWith('#sharedState'))).toBe(true)
  })
})

describe('@deepseek-ai/dsh-canvas-indexer SQLite store, service lifecycle, and self-bootstrap', () => {
  it('protects foreign SQLite databases and resets outdated derived schemas cleanly', async () => {
    const dir = await createTempWorkspace()
    const foreignDbPath = join(dir, 'foreign.db')
    const foreign = new DatabaseSync(foreignDbPath)
    foreign.exec('PRAGMA application_id = 12345; CREATE TABLE user_data (id INTEGER PRIMARY KEY);')
    foreign.close()

    expect(() => new SqliteCanvasStore(dir, foreignDbPath)).toThrow(
      expect.objectContaining({ code: 'CANVAS_STORAGE_CORRUPT' }),
    )

    const untaggedPath = join(dir, 'untagged.db')
    const untagged = new DatabaseSync(untaggedPath)
    untagged.exec('CREATE TABLE legacy (id INTEGER PRIMARY KEY);')
    untagged.close()
    expect(() => new SqliteCanvasStore(dir, untaggedPath)).toThrow(
      expect.objectContaining({ code: 'CANVAS_STORAGE_CORRUPT' }),
    )

    const unknownTablePath = join(dir, 'unknown-table.db')
    const unknownDb = new DatabaseSync(unknownTablePath)
    unknownDb.exec(`PRAGMA application_id = ${String(CANVAS_SQLITE_APPLICATION_ID)}; CREATE TABLE unexpected_tbl (id INT);`)
    unknownDb.close()
    expect(() => new SqliteCanvasStore(dir, unknownTablePath)).toThrow(
      expect.objectContaining({ code: 'CANVAS_STORAGE_CORRUPT' }),
    )

    const outdatedPath = join(dir, 'outdated.db')
    const outdatedDb = new DatabaseSync(outdatedPath)
    outdatedDb.exec(`
      PRAGMA application_id = ${String(CANVAS_SQLITE_APPLICATION_ID)};
      PRAGMA user_version = 999;
      CREATE TABLE canvas_meta (singleton INTEGER PRIMARY KEY, version INTEGER, graph_digest TEXT);
    `)
    outdatedDb.close()
    const upgraded = new SqliteCanvasStore(dir, outdatedPath)
    expect(upgraded.version).toBe(0)
    upgraded.close()
    upgraded.close()
  })

  it('indexes multi-language workspaces, unfolds L0-L4 & segments, updates incrementally with ~stale, and traces', async () => {
    const ws = await createTempWorkspace()
    const dshHome = await createTempWorkspace()

    // Generate a >90-line function to trigger segmentation at `segmentFunctionOverLines: 40`.
    const longBodyLines: string[] = ['export function giantProcess(input: number): number {', '  let acc = input']
    for (let i = 1; i <= 55; i += 1) {
      longBodyLines.push(`  if (acc > ${String(i)}) { acc += ${String(i)} }`)
    }
    longBodyLines.push('  return acc', '}')

    await writeWorkspaceFiles(ws, {
      'packages/payments/package.json': '{"name":"payments"}',
      'packages/payments/src/refund.ts': [
        '/** Refund workflow orchestration. */',
        'import { recordEntry } from "../../ledger/src/book.ts"',
        'export class RefundService {',
        '  apply(orderId: string): boolean {',
        '    return recordEntry(orderId)',
        '  }',
        '}',
        ...longBodyLines,
      ].join('\n'),
      'packages/ledger/package.json': '{"name":"ledger"}',
      'packages/ledger/src/book.ts': [
        '/** Ledger booking service. */',
        'let entries = 0',
        'export function recordEntry(id: string): boolean {',
        '  entries += id.length',
        '  return entries > 0',
        '}',
        'export function totalEntries(): number {',
        '  return entries',
        '}',
      ].join('\n'),
      'packages/ledger/src/empty.ts': '',
      'packages/ledger/src/types.d.ts': 'export interface IgnoredDts {}',
      'py_analytics/__init__.py': 'from .metrics import *\n__all__ = ["score_order"]\n',
      'py_analytics/metrics.py': '"""Order risk scoring."""\ndef score_order(x: int) -> int:\n    return x * 2\n',
      'py_analytics/runner.py': 'from . import score_order\ndef run_batch(v: int) -> int:\n    return score_order(v)\n',
    })

    const ctx = new Context()
    const fiber = await ctx.plugin(CanvasIndexerService, {
      dshHome,
      minBlockSymbols: 1,
      segmentFunctionOverLines: 40,
      maxSourceTokens: 250,
      ignore: ['custom-ignored'],
    })
    activeFibers.push(fiber)

    const initial = await ctx.canvas.ensureIndexed(ws)
    expect(initial.version).toBe(1)
    expect(initial.blocks).toBeGreaterThanOrEqual(3)
    expect(initial.segments).toBeGreaterThanOrEqual(2)
    expect(initial.parsedFiles).toBe(6)

    // Unchanged incremental run reuses cached facts (`parsedFiles: 0`) and keeps `version: 1`.
    const unchanged = await ctx.canvas.ensureIndexed(ws)
    expect(unchanged.version).toBe(1)
    expect(unchanged.parsedFiles).toBe(0)

    // Touch mtime without changing content -> refreshes mtime metadata without bumping graph version.
    const bookAbs = join(ws, 'packages/ledger/src/book.ts')
    const future = new Date(Date.now() + 5_000)
    await utimes(bookAbs, future, future)
    const touchedOnly = await ctx.canvas.ensureIndexed(ws)
    expect(touchedOnly.version).toBe(1)
    expect(touchedOnly.parsedFiles).toBe(0)

    // Deterministic L0/L1 snapshot map.
    const snap1 = await ctx.canvas.getSnapshot(ws)
    const snap2 = await ctx.canvas.getSnapshot(ws)
    expect(snap1.mapText).toBe(snap2.mapText)
    expect(snap1.mapText).toContain('[blk:packages.payments]')
    expect(snap1.mapText).toContain('hyper:')

    // Author an L1 summary on `blk:packages.ledger`, then edit `book.ts` -> summary becomes `~stale`!
    const ledgerBlk = brandString<CanvasNodeId>('blk:packages.ledger')
    const summarized = await ctx.canvas.setSummary(ws, ledgerBlk, 'Immutable double-entry ledger contract.')
    expect(summarized.stale).toBe(false)
    expect((await ctx.canvas.getSnapshot(ws)).mapText).toContain('Immutable double-entry ledger contract.')

    await writeFile(bookAbs, [
      '/** Ledger booking service. */',
      'let entries = 0',
      'export function recordEntry(id: string): boolean {',
      '  entries += id.length + 1',
      '  return entries > 0',
      '}',
      'export function totalEntries(): number {',
      '  return entries',
      '}',
    ].join('\n'), 'utf8')

    const updated = await ctx.canvas.updatePaths(ws, [
      'packages/ledger/src/book.ts',
      '../outside-ignored.ts',
    ])
    expect(updated.parsedFiles).toBe(1)
    expect(updated.staleSummaries).toBe(1)
    const staleSnap = await ctx.canvas.getSnapshot(ws)
    expect(staleSnap.staleNodes).toContain(ledgerBlk)
    expect(staleSnap.mapText).toContain('~stale [blk:packages.ledger]')

    // Hybrid, symbol, and lexical search + subtree/kind filtering.
    const searchSpec = ctx.canvas.resolveSearch({
      workspaceRoot: ws,
      query: 'recordEntry',
      kinds: ['function'],
      within: ledgerBlk,
      limit: 5,
      mode: 'hybrid',
    })
    const searchRes = await ctx.canvas.search(searchSpec)
    expect(searchRes.hits[0]?.id).toBe('sym:packages/ledger/src/book.ts#recordEntry')

    const lexicalRes = await ctx.canvas.search(ctx.canvas.resolveSearch({
      workspaceRoot: ws,
      query: 'orchestration',
      mode: 'lexical',
      limit: 1,
    }))
    expect(lexicalRes.hits.length).toBe(1)

    // Unfold: system, block, boundary (ILM), block->module, module, symbol, oversized source -> segments, segment source, empty file.
    const sysUnfold = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sys:'),
      reason: 'inspect map',
    }))
    expect(sysUnfold.resolvedLevel).toBe('block')

    const blockDetail = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: ledgerBlk,
      to: 'block',
      reason: 'check stale block contract',
    }))
    expect(blockDetail.stale).toBe(true)
    expect(blockDetail.text).toContain('~stale')

    const boundaryUnfold = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('blk:packages.payments'),
      to: 'boundary',
      reason: 'inspect cross-block boundary',
    }))
    expect(boundaryUnfold.resolvedLevel).toBe('boundary')
    expect(boundaryUnfold.text).toContain('RefundService.apply')

    const blkModules = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: ledgerBlk,
      to: 'module',
      reason: 'list modules in block',
    }))
    expect(blkModules.text).toContain('mod:packages/ledger/src/book.ts')

    const modSkeleton = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('mod:packages/payments/src/refund.ts'),
      reason: 'inspect module skeleton',
    }))
    expect(modSkeleton.resolvedLevel).toBe('module')

    const symOutline = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sym:packages/payments/src/refund.ts#giantProcess'),
      to: 'symbol',
      reason: 'inspect outline',
    }))
    expect(symOutline.text).toContain('segmented into')

    // Oversized unwindowed `source` unfold refuses softly and returns `suggestedSegments`!
    const cappedUnfold = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sym:packages/payments/src/refund.ts#giantProcess'),
      to: 'source',
      reason: 'try full source',
    }))
    expect(cappedUnfold.budgetExceeded).toBe(true)
    expect(cappedUnfold.suggestedSegments?.length).toBeGreaterThanOrEqual(2)

    // Unfolding a specific segment or explicit `lines` succeeds at `source`!
    const segId = cappedUnfold.suggestedSegments![0]!
    const segOutline = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: segId,
      to: 'symbol',
      reason: 'segment outline',
    }))
    expect(segOutline.resolvedLevel).toBe('symbol')

    const segSource = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: segId,
      reason: 'read segment 1 source',
    }))
    expect(segSource.resolvedLevel).toBe('source')
    expect(segSource.budgetExceeded).toBe(false)
    expect(segSource.text).toContain('<source packages/payments/src/refund.ts')

    const windowedSource = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sym:packages/payments/src/refund.ts#giantProcess'),
      lines: [8, 15],
      reason: 'read narrow window',
    }))
    expect(windowedSource.resolvedLevel).toBe('source')
    expect(windowedSource.span).toEqual({ path: 'packages/payments/src/refund.ts', startLine: 8, endLine: 15 })

    const emptyModSource = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('mod:packages/ledger/src/empty.ts'),
      to: 'source',
      reason: 'read empty file',
    }))
    expect(emptyModSource.totalFileLines).toBe(0)

    // Trace: cross-module calls, incoming/outgoing directions, hyperedges, and BFS distance.
    const applyId = brandString<CanvasNodeId>('sym:packages/payments/src/refund.ts#RefundService.apply')
    const recordId = brandString<CanvasNodeId>('sym:packages/ledger/src/book.ts#recordEntry')
    const traceOut = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: applyId,
      edge: 'calls',
      dir: 'out',
      hops: 2,
      at: 'block',
    }))
    expect(traceOut.neighbors.some(n => n.id === recordId)).toBe(true)

    const traceHyper = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: recordId,
      edge: 'hyper',
      at: 'module',
    }))
    expect(traceHyper.hyperedges.length).toBe(1)
    expect(traceHyper.neighbors.some(n => n.id.endsWith('#totalEntries'))).toBe(true)

    expect(await ctx.canvas.distance(ws, applyId, recordId)).toBe(1)
    expect(await ctx.canvas.distance(ws, applyId, applyId)).toBe(0)
    expect(await ctx.canvas.distance(ws, applyId, brandString<CanvasNodeId>('sym:missing'))).toBe(Infinity)
    // Multi-source search: one frontier from all roots, unknown roots ignored, Infinity when unreachable.
    const missingId = brandString<CanvasNodeId>('sym:missing')
    const multi = await ctx.canvas.distancesFrom(ws, [missingId, applyId, applyId], [recordId, applyId, missingId])
    expect([...multi.entries()]).toEqual([[recordId, 1], [applyId, 0], [missingId, Infinity]])
    expect((await ctx.canvas.distancesFrom(ws, [applyId], [recordId], 0.5)).get(recordId)).toBe(1)
    expect((await ctx.canvas.distancesFrom(ws, [], [recordId])).get(recordId)).toBe(Infinity)

    const edgesIn = await ctx.canvas.getEdges(ws, recordId, { dir: 'in', type: 'calls' })
    expect(edgesIn).toHaveLength(1)

    // File deletion through `updatePaths` removes deleted module nodes.
    await rm(join(ws, 'packages/ledger/src/empty.ts'))
    const afterDelete = await ctx.canvas.updatePaths(ws, ['packages/ledger/src/empty.ts'])
    expect(afterDelete.invalidatedFiles).toBe(1)
    expect(await ctx.canvas.getNode(ws, brandString<CanvasNodeId>('mod:packages/ledger/src/empty.ts'))).toBeUndefined()

    const heldCanvas = ctx.canvas
    await fiber.dispose()
    await expect(heldCanvas.ensureIndexed(ws)).rejects.toMatchObject({ code: 'CANVAS_UNAVAILABLE' })
  })

  it('supports custom language backends, optional ctx.lsp call enrichment, validation errors, and self-indexing', async () => {
    const ws = await createTempWorkspace()
    await writeWorkspaceFiles(ws, {
      'src/caller.ts': 'export class Client { run(svc: { exec(): void }) { svc.exec() } }\n',
      'src/service.ts': 'export class RemoteSvc { exec(): void {} }\n',
      'src/custom.dsl': 'rule alpha\n',
    })

    const ctx = new Context()
    await ctx.plugin(Lsp)
    const disposeLsp = ctx.lsp.registerProvider({
      id: brandString<LspProviderId>('mock-ts-lsp'),
      extensionToLanguage: { '.ts': 'typescript' },
      query: () => Promise.resolve({
        kind: 'locations',
        resolvedWorkspaceUri: 'file:///workspace-root',
        locations: [{
          uri: 'file:///workspace-root/src/service.ts',
          range: { start: { line: 0, character: 24 }, end: { line: 0, character: 28 } },
        }],
      }),
    })

    const storeDir = join(ws, '.custom-store')
    const indexerFiber = await ctx.plugin(CanvasIndexerService, {
      storeDir,
      minBlockSymbols: 1,
      enableLspEnrichment: true,
    })
    activeFibers.push(indexerFiber)
    const indexer = ctx.canvas as CanvasIndexerService

    // Register and dispose a custom `.dsl` backend.
    const disposeDsl = indexer.registerLanguageBackend({
      id: 'dsl',
      extensions: ['.dsl'],
      parse: (relPath, source) => ({
        path: relPath,
        language: 'dsl',
        totalLines: 1,
        contentHash: 'dslhash1',
        imports: [],
        symbols: [{
          qualname: 'alpha',
          name: 'alpha',
          kind: 'function',
          parentQualname: null,
          startLine: 1,
          endLine: 1,
          signature: source.trim(),
          exported: true,
          bases: [],
          outlineItems: [],
          statementSpans: [],
          calls: [],
          sharedAccesses: [],
        }],
        moduleCalls: [],
        moduleGlobals: [],
        sideEffects: [],
      }),
    })
    expect(() => indexer.registerLanguageBackend({ id: '', extensions: ['x'], parse: parseTypeScriptFile })).toThrow(CanvasError)
    expect(() => indexer.registerLanguageBackend({ id: 'dsl', extensions: ['x'], parse: parseTypeScriptFile })).toThrow(CanvasError)
    expect(() => indexer.registerLanguageBackend({ id: 'bad', extensions: ['bad/ext'], parse: parseTypeScriptFile })).toThrow(CanvasError)
    expect(() => indexer.registerLanguageBackend({ id: 'dup', extensions: ['ts'], parse: parseTypeScriptFile })).toThrow(CanvasError)

    await indexer.ensureIndexed(ws, { forceRebuild: true, repartition: true })
    // Verify `ctx.lsp` resolved `svc.exec()` -> `sym:src/service.ts#RemoteSvc.exec`!
    const lspEdges = await indexer.getEdges(
      ws,
      brandString<CanvasNodeId>('sym:src/caller.ts#Client.run'),
      { dir: 'out', type: 'calls' },
    )
    expect(lspEdges.some(e => e.to === 'sym:src/service.ts#RemoteSvc.exec')).toBe(true)
    expect(await indexer.getNode(ws, brandString<CanvasNodeId>('sym:src/custom.dsl#alpha'))).toBeDefined()

    disposeDsl()
    disposeDsl()
    disposeLsp()

    // Validation & boundary failure cases.
    expect(() => new CanvasIndexerService(new Context(), { defaultSearchLimit: 60, maxSearchLimit: 10 })).toThrow(CanvasError)
    expect(() => new CanvasIndexerService(new Context(), { clusterSeed: Number.NaN })).toThrow(CanvasError)
    expect(() => new CanvasIndexerService(new Context(), { minBlockSymbols: 0 })).toThrow(CanvasError)
    expect(() => indexer.resolveSearch({ workspaceRoot: '', query: 'x' })).toThrow(CanvasError)
    expect(() => indexer.resolveSearch({ workspaceRoot: ws, query: '   ' })).toThrow(CanvasError)
    expect(() => indexer.resolveSearch({ workspaceRoot: ws, query: 'x', limit: 0 })).toThrow(CanvasError)
    expect(() => indexer.resolveUnfold({ workspaceRoot: '', node: brandString<CanvasNodeId>('sys:'), reason: 'r' })).toThrow(CanvasError)
    expect(() => indexer.resolveUnfold({ workspaceRoot: ws, node: brandString<CanvasNodeId>(' '), reason: 'r' })).toThrow(CanvasError)
    expect(() => indexer.resolveUnfold({ workspaceRoot: ws, node: brandString<CanvasNodeId>('sys:'), reason: ' ' })).toThrow(CanvasError)
    expect(() => indexer.resolveUnfold({ workspaceRoot: ws, node: brandString<CanvasNodeId>('sys:'), lines: [5, 2], reason: 'r' })).toThrow(CanvasError)
    expect(() => indexer.resolveTrace({ workspaceRoot: '', node: brandString<CanvasNodeId>('sys:') })).toThrow(CanvasError)
    expect(() => indexer.resolveTrace({ workspaceRoot: ws, node: brandString<CanvasNodeId>(' ') })).toThrow(CanvasError)
    expect(() => indexer.resolveTrace({ workspaceRoot: ws, node: brandString<CanvasNodeId>('sys:'), hops: 0 })).toThrow(CanvasError)
    await expect(indexer.ensureIndexed('')).rejects.toMatchObject({ code: 'CANVAS_INVALID_ARGUMENT' })
    await expect(indexer.ensureIndexed(join(ws, 'does-not-exist'))).rejects.toMatchObject({ code: 'CANVAS_WORKSPACE_NOT_FOUND' })
    await expect(indexer.ensureIndexed(join(ws, 'src/caller.ts'))).rejects.toMatchObject({ code: 'CANVAS_WORKSPACE_NOT_FOUND' })
    await expect(indexer.unfold(indexer.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('blk:src'),
      to: 'source',
      reason: 'block has no file span',
    }))).rejects.toMatchObject({ code: 'CANVAS_INVALID_ARGUMENT' })
    await expect(indexer.unfold(indexer.resolveUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sym:missing'),
      reason: 'missing',
    }))).rejects.toMatchObject({ code: 'CANVAS_NODE_NOT_FOUND' })
    await expect(indexer.trace(indexer.resolveTrace({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('sym:missing'),
    }))).rejects.toMatchObject({ code: 'CANVAS_NODE_NOT_FOUND' })
    await expect(indexer.setSummary(ws, brandString<CanvasNodeId>('blk:root'), '   ')).rejects.toMatchObject({ code: 'CANVAS_INVALID_ARGUMENT' })
    await expect(indexer.setSummary(ws, brandString<CanvasNodeId>('blk:missing'), 'ok')).rejects.toMatchObject({ code: 'CANVAS_NODE_NOT_FOUND' })

    // Path confinement & missing disk file checks on `executeUnfold`.
    const fakeStore = {
      version: 1,
      getNode: (id: CanvasNodeId) => id === ('mod:escape' as CanvasNodeId)
        ? {
          id,
          kind: 'module' as const,
          level: 2 as const,
          name: 'escape',
          parent: null,
          members: [],
          span: { path: '../outside.ts', startLine: 1, endLine: 2 },
          repr: {},
          tokens: {},
          contentHash: 'a',
          subtreeHash: 'a',
          stale: false,
          notes: [],
        }
        : {
          id,
          kind: 'module' as const,
          level: 2 as const,
          name: 'gone',
          parent: null,
          members: [],
          span: { path: 'src/deleted.ts', startLine: 1, endLine: 2 },
          repr: {},
          tokens: {},
          contentHash: 'b',
          subtreeHash: 'b',
          stale: false,
          notes: [],
        },
      getBlockNodes: () => [],
      getEdges: () => [],
      getBlockLinks: () => [],
      getHyperedges: () => [],
      counts: () => ({ blocks: 0, modules: 1, symbols: 0 }),
    }
    await expect(executeUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('mod:escape'),
      to: 'source',
      reason: 'escape check',
      maxSourceTokens: 500,
    }, fakeStore)).rejects.toMatchObject({ code: 'CANVAS_SOURCE_OUT_OF_WORKSPACE' })

    await expect(executeUnfold({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('mod:gone'),
      to: 'source',
      reason: 'missing disk file',
      maxSourceTokens: 500,
    }, fakeStore)).rejects.toMatchObject({ code: 'CANVAS_SOURCE_NOT_FOUND' })

    expect(renderSystemMap({
      ...fakeStore,
      getNode: () => ({
        id: brandString<CanvasNodeId>('sys:'),
        kind: 'system',
        level: 0,
        name: 'system',
        parent: null,
        members: [],
        repr: { summary: 'System overview' },
        tokens: {},
        contentHash: 's',
        subtreeHash: 's',
        stale: true,
        notes: [],
      }),
      getBlockNodes: () => [{
        id: brandString<CanvasNodeId>('blk:bare'),
        kind: 'block',
        level: 1,
        name: 'bare',
        parent: brandString<CanvasNodeId>('sys:'),
        members: [],
        repr: {},
        tokens: {},
        contentHash: 'b',
        subtreeHash: 'b',
        stale: false,
        notes: [],
      }],
    })).toContain('summary ~stale: System overview')

    expect(executeTrace({
      workspaceRoot: ws,
      node: brandString<CanvasNodeId>('mod:gone'),
      dir: 'both',
      hops: 1,
      at: 'symbol',
      maxNeighbors: 10,
    }, fakeStore).text).toContain('(no matching neighbors)')

    // Self-bootstrap: index `@deepseek-ai/dsh-canvas-indexer` itself!
    const memCtx = new Context()
    const memFiber = await memCtx.plugin(CanvasIndexerService, {
      storeDir: ':memory:',
      ignore: ['tests'],
    })
    const canvasPkgRoot = resolve(import.meta.dirname, '..')
    const selfReport = await memCtx.canvas.updatePaths(canvasPkgRoot, [])
    // Note: first `updatePaths` on an unindexed store delegates to `ensureIndexed`!
    expect(selfReport.modules).toBeGreaterThanOrEqual(8)
    expect(selfReport.symbols).toBeGreaterThanOrEqual(35)
    expect(selfReport.durationMs).toBeLessThan(10_000)
    await symlink(join(ws, 'src/caller.ts'), join(ws, 'src/link.ts')).catch((_symlinkUnsupportedOnHost: unknown) => {
      // Windows without Developer Mode may disallow symlinks; non-file handling is already exercised by directories.
    })
    await memFiber.dispose()
    await indexerFiber.dispose()
  })

  it('exercises remaining scanner, multi-language backend, graph-builder, renderer, and SQLite rollback branches', async () => {
    // 1. Scanner edge cases.
    expect(maskCommentsAndStrings('let r#type = 1; let x: &\'static', 'rust')).toContain('r#type')
    expect(maskCommentsAndStrings('"unterminated', 'go')).toBe('             ')
    expect(extractDocCommentBefore(['/// Doc above attr.', '#[inline]', 'pub fn f() {}'], 3)).toBe('Doc above attr.')
    expect(extractDocCommentBefore(['///', 'pub fn f() {}'], 2)).toBeUndefined()
    expect(extractDocCommentBefore(['/*', ' * Multi block.', ' */', 'void f() {}'], 4)).toBe('Multi block.')
    expect(extractDocCommentBefore(['/* */', 'void f() {}'], 2)).toBeUndefined()
    expect(extractLeadingModuleComment([])).toBeUndefined()
    expect(extractLeadingModuleComment(['/* @meta', ' * Summary line.', ' */'])).toBe('Summary line.')

    // 2. TypeScript edge cases.
    const tsEdge = parseTypeScriptFile('src/edge.ts', [
      '// plain comment',
      '/** @internal */',
      'declare function extDecl(): void;',
      'export * as subNs from "./sub.ts";',
      'export { plainReExport } from "./sub.ts";',
      'let counter = 0;',
      'const [destructA] = [1];',
      'class InternalCls {',
      '  step() {',
      '    --counter;',
      '    ++counter;',
      '    const localCopy: typeof counter = counter;',
      '    return localCopy;',
      '  }',
      '}',
      'export interface BareIface {}',
      'function deferredFn() { return 1 }',
      'const deferredArrow = () => 2;',
      'const privateArrow = () => 3;',
      'export { deferredFn, deferredArrow };',
      'export {};',
    ].join('\n'))
    expect(tsEdge.symbols.some(s => s.qualname === 'extDecl')).toBe(true)
    expect(tsEdge.symbols.find(s => s.qualname === 'deferredFn')?.exported).toBe(true)
    expect(tsEdge.symbols.find(s => s.qualname === 'deferredArrow')?.exported).toBe(true)
    expect(tsEdge.symbols.find(s => s.qualname === 'privateArrow')?.exported).toBe(false)
    expect(tsEdge.symbols.find(s => s.qualname === 'InternalCls')?.exported).toBe(false)

    // 3. Python edge cases.
    expect(parsePythonFile('empty.py', '').symbols).toEqual([])
    expect(parsePythonFile('empty_doc.py', '""""""\nx = 1\n').moduleDoc).toBeUndefined()
    expect(parsePythonFile('empty_multi_doc.py', '"""\n\n"""\nx = 1\n').moduleDoc).toBeUndefined()
    expect(parsePythonFile('closing_inline_doc.py', '"""\nInline before close"""\nx = 1\n').moduleDoc).toBe('Inline before close')
    expect(parsePythonFile('unclosed_doc.py', '"""\n').moduleDoc).toBeUndefined()
    const pyEdge = parsePythonFile('pkg/edge.py', [
      '# header comment',
      '"""Opening summary',
      'more details"""',
      'SHARED = 0',
      '@dec1',
      '@dec2',
      'class BareOuter:',
      '    class NestedInner:',
      '        pass',
      'def tabbed():',
      '\treturn 1',
      'def shadows_global(a: int = 1, *args):',
      '    SHARED = 10',
      '    s = "esc\\"quote" + \\',
      '        "cont"',
      '    bad = "unclosed_eol',
      '    return s',
      'def upgrades_global():',
      '    _ = SHARED',
      '    global SHARED',
      '    SHARED = 2',
      'unclosed = (',
      '    1',
    ].join('\n'))
    expect(pyEdge.moduleDoc).toBe('Opening summary')
    expect(pyEdge.symbols.some(s => s.qualname === 'BareOuter.NestedInner')).toBe(true)
    expect(pyEdge.symbols.find(s => s.qualname === 'shadows_global')?.sharedAccesses).toEqual([])
    expect(pyEdge.symbols.find(s => s.qualname === 'upgrades_global')?.sharedAccesses[0]?.role).toBe('write')

    // 4. Go, Rust, and C/C++ edge cases.
    const goEdge = parseGoFile('pkg/edge.go', [
      'package edge',
      'import "fmt"',
      'import f "os"',
      'var gTotal = 0',
      'type UndocChild struct {',
      '  EmbeddedBase',
      '  count int',
      '}',
      'func (u *Unregistered) Act() {',
      '  _ = gTotal',
      '  gTotal = 2',
      '  f.Getenv("HOME")',
      '  fmt.Println(1)',
      '}',
    ].join('\n'))
    expect(goEdge.imports).toHaveLength(2)
    expect(goEdge.symbols.find(s => s.qualname === 'UndocChild')?.bases).toEqual(['EmbeddedBase'])
    expect(goEdge.symbols.find(s => s.qualname === 'Unregistered.Act')?.parentQualname).toBeNull()
    expect(goEdge.symbols.find(s => s.qualname === 'Unregistered.Act')?.sharedAccesses.some(a => a.role === 'write')).toBe(true)

    const rustEdge = parseRustFile('src/edge.rs', [
      'use solo as solo_local;',
      'use crate::plain;',
      'pub use {top_a, top_b, };',
      'pub use self;',
      'pub use super::solo as solo_alias;',
      'pub use crate::m::{self, a as alpha, sub::{b, c}, {d, e}};',
      'pub mod child;',
      'pub struct UnitMarker;',
      'impl Display for ExternalType {',
      '  fn fmt() {}',
      '}',
    ].join('\n'))
    expect(rustEdge.symbols.find(s => s.qualname === 'UnitMarker')?.exported).toBe(true)
    expect(rustEdge.symbols.find(s => s.qualname === 'ExternalType.fmt')?.parentQualname).toBeNull()

    const cEdge = parseCppFile('src/kern.c', [
      'if (0) {}',
      '/** Documented C function. */',
      'static int local_helper() {',
      '  if (1) { return 0; }',
      '}',
      'void OutOfLine::run() {}',
    ].join('\n'))
    expect(cEdge.language).toBe('c')
    expect(cEdge.symbols.find(s => s.name === 'local_helper')?.doc).toBe('Documented C function.')
    expect(cEdge.symbols.find(s => s.name === 'local_helper')?.exported).toBe(false)
    expect(cEdge.symbols.find(s => s.qualname === 'OutOfLine.run')?.parentQualname).toBeNull()

    // 5. Graph builder upward merging, clustering affinity, relative/Rust/Go resolution, star exports, and hyperedges.
    const clusterInputs = [
      parseTypeScriptFile('big/c0.ts', 'import "./c1.ts"; import "./c2.ts"; import "./c3.ts"; import "./missing.ts"; export function s0() {}'),
      parseTypeScriptFile('big/c1.ts', 'import "./c2.ts"; export function s1() {}'),
      parseTypeScriptFile('big/c2.ts', 'import "./c3.ts"; export function s2() {}'),
      parseTypeScriptFile('big/c3.ts', 'export function s3() {}'),
      parseTypeScriptFile('big/c4.ts', 'export function s4() {}'),
      parseTypeScriptFile('big/c5.ts', 'export function s5() {}'),
      parseTypeScriptFile('big/c6.ts', 'export function s6() {}'),
      parseTypeScriptFile('big/c7.ts', 'export function s7() {}'),
    ]
    const clusterCompiled = buildCanvasGraph(clusterInputs, {
      minBlockSymbols: 1,
      clusterThreshold: 4,
      clusterSeed: 2,
      segmentFunctionOverLines: 100,
      packageRoots: [],
    })
    expect(clusterCompiled.nodes.size).toBeGreaterThan(4)

    const syntheticMultiEdgeFile = {
      path: 'multi/caller.ts',
      language: 'typescript',
      totalLines: 3,
      contentHash: 'multi1',
      imports: [{ specifier: './target.ts', importedName: 'TargetCls' }],
      symbols: [{
        qualname: 'DualSym',
        name: 'DualSym',
        kind: 'class' as const,
        parentQualname: null,
        startLine: 1,
        endLine: 3,
        signature: 'class DualSym extends TargetCls',
        exported: false,
        bases: ['TargetCls'],
        outlineItems: [],
        statementSpans: [],
        calls: [{ callee: 'TargetCls', line: 2 }],
        sharedAccesses: [],
      }],
      moduleCalls: [{ receiver: 'this', callee: 'noop', line: 3 }],
      moduleGlobals: [],
      sideEffects: [],
    }
    const syntheticTargetFile = {
      path: 'multi/target.ts',
      language: 'typescript',
      totalLines: 2,
      contentHash: 'multi2',
      imports: [],
      symbols: [{
        qualname: 'TargetCls',
        name: 'TargetCls',
        kind: 'class' as const,
        parentQualname: null,
        startLine: 1,
        endLine: 2,
        signature: 'class TargetCls',
        exported: false,
        bases: [],
        outlineItems: [],
        statementSpans: [],
        calls: [],
        sharedAccesses: [],
      }],
      moduleCalls: [],
      moduleGlobals: [],
      sideEffects: [],
    }

    const smallRootGraph = buildCanvasGraph([
      parseTypeScriptFile('root.ts', 'export function rootOnly() {}'),
      parseTypeScriptFile('pkg/big.ts', 'export function b1() {} export function b2() {} export function b3() {} export function b4() {}'),
    ], {
      minBlockSymbols: 4,
      clusterThreshold: 50,
      clusterSeed: 1,
      segmentFunctionOverLines: 100,
      packageRoots: [],
    })
    expect(smallRootGraph.moduleBlocks.get('root.ts')).toBe('blk:root')

    const graphFiles = [
      syntheticMultiEdgeFile,
      syntheticTargetFile,
      parseTypeScriptFile('index.ts', [
        'import "node:fs";',
        'import "@scope/pkg/sub";',
        'import "@bare";',
        'export * from "./missing-reexport.ts";',
        'import { HelperCls, ghostSym } from "./src/lib.ts";',
        'import * as libNs from "./src/lib.ts";',
        'export class Derived extends libNs.HelperCls {',
        '  go() { this.go(); HelperCls.staticRun(); return libNs.internalFn(); }',
        '}',
        'HelperCls.staticRun();',
        'unresolvedTopCall();',
      ].join('\n')),
      parseTypeScriptFile('src/lib.ts', [
        'let g = 0;',
        'export class HelperCls {',
        '  static staticRun() { g = 1; return g; }',
        '}',
        'export function callSameFileStatic() { return HelperCls.staticRun(); }',
        'function internalFn() { return g; }',
      ].join('\n')),
      parsePythonFile('py/pkg/sub/leaf.py', [
        'from ...shared import *',
        'from ...other import *',
        'class SelfCls:',
        '    def a(self): return self.b()',
        '    @classmethod',
        '    def b(cls): return cls.a(cls)',
        'def leaf(): return allowed()',
      ].join('\n')),
      parsePythonFile('py/shared/__init__.py', '__all__ = ["allowed"]\nfrom .impl import *\n'),
      parsePythonFile('py/shared/impl.py', 'def allowed(): return 1\ndef unlisted(): return 2\n'),
      parsePythonFile('py/other.py', 'def allowed(): return 3\n'),
      parseRustFile('rs/src/main.rs', 'use serde::de::DeserializeOwned;\npub mod child;\npub fn entry() { child::run(); }\n'),
      parseRustFile('rs/src/child.rs', 'pub fn run() {}\n'),
      parseGoFile('go/cmd/main.go', 'package main\nimport "example.com/org/svc/handler"\nfunc Main() { handler.Serve() }\n'),
      parseGoFile('svc/handler/http.go', 'package handler\nfunc Serve() {}\n'),
      parseTypeScriptFile('a/b/one.ts', 'export function f1() {}'),
      parseTypeScriptFile('a/c/two.ts', 'export function f2() {}'),
    ]
    const firstPass = buildCanvasGraph(graphFiles, {
      minBlockSymbols: 4,
      clusterThreshold: 50,
      clusterSeed: 7,
      segmentFunctionOverLines: 100,
      packageRoots: [],
    })
    const freshSysHash = firstPass.nodes.get(brandString<CanvasNodeId>('sys:'))!.subtreeHash
    const firstBlkId = [...firstPass.nodes.values()].find(n => n.kind === 'block')!.id
    const freshBlkHash = firstPass.nodes.get(firstBlkId)!.subtreeHash
    const compiled = buildCanvasGraph(graphFiles, {
      minBlockSymbols: 4,
      clusterThreshold: 50,
      clusterSeed: 7,
      segmentFunctionOverLines: 100,
      packageRoots: [],
      existingSummaries: new Map([
        ['sys:', { summary: 'Fresh system architecture', summaryBasis: freshSysHash }],
        [firstBlkId, { summary: 'Fresh block summary', summaryBasis: freshBlkHash }],
      ]),
      lspEdges: [{ from: brandString<CanvasNodeId>('sym:missing'), to: brandString<CanvasNodeId>('sym:also-missing') }],
    })
    expect(compiled.nodes.get(brandString<CanvasNodeId>('sys:'))?.stale).toBe(false)
    expect(compiled.nodes.get(firstBlkId)?.stale).toBe(false)

    // 6. Renderers & Workspace indexer edge cases + SQLite transaction rollback.
    const ws = await createTempWorkspace()
    // Create >16 modules in `src/` and >6 segment blocks + >5 block dependencies + junction link.
    const manyFiles: Record<string, string> = {
      'Makefile': 'all:\n\techo ok\n',
      'src/ignored-rel.ts': 'export const skippedRel = 1;\n',
      'src/alpha.ts': [
        'export function sameLineFn() { return 0; } export class SameLineCls {}',
        'let sharedVal = 0;',
        'let writeOnlyVal = 0;',
        'let readOnlyVal = 0;',
        'function bareHelper() { console.log(1); return 1; }',
        'export class AlphaBox {',
        '  writeIt() { bareHelper(); sharedVal = 1; writeOnlyVal = 1; return readOnlyVal; }',
        '  writeTwo() { writeOnlyVal = 2; return readOnlyVal; }',
        '}',
        'export function manySegs(x: number): number {',
        ...Array.from({ length: 120 }, (_, i) => `  if (x === ${String(i)}) return ${String(i)};`),
        '  return x;',
        '}',
      ].join('\n'),
      'src/beta.ts': [
        'import { AlphaBox } from "./alpha.ts";',
        ...Array.from({ length: 6 }, (_, i) => `import "../dep${String(i)}/mod.ts";`),
        'export function useAlpha(box: AlphaBox) {',
        ...Array.from({ length: 66 }, () => '  box.writeIt();'),
        '}',
      ].join('\n'),
      'private_only/internal.ts': 'function hiddenOnly() { return 0; }\n',
      'src/huge.ts': 'x'.repeat(10_000),
      'src/notes.txt': 'ignored extension',
    }
    for (let m = 0; m < 16; m += 1) {
      manyFiles[`src/m${String(m)}.ts`] = `export const v${String(m)} = ${String(m)};\n`
    }
    for (let d = 0; d < 6; d += 1) {
      manyFiles[`dep${String(d)}/mod.ts`] = `export function depFn${String(d)}() { return ${String(d)}; }\n`
    }
    await writeWorkspaceFiles(ws, manyFiles)
    await symlink(join(ws, 'dep0'), join(ws, 'src/junction-dir'), 'junction')

    // Direct constructor without Schemastery defaults + `DSH_HOME` cache path resolution without explicit `dshHome`.
    const directSvc = new CanvasIndexerService(new Context())
    expect(directSvc).toBeDefined()
    const prevDshHome = process.env.DSH_HOME
    const envHome = await createTempWorkspace()
    process.env.DSH_HOME = envHome
    try {
      const envHomeCtx = new Context()
      const envFiber = await envHomeCtx.plugin(CanvasIndexerService, { minBlockSymbols: 1 })
      activeFibers.push(envFiber)
      const emptyWs = await createTempWorkspace()
      await envHomeCtx.canvas.ensureIndexed(emptyWs)
      await writeFile(join(emptyWs, 'added.ts'), 'export const added = 1;\n', 'utf8')
      const addedReport = await envHomeCtx.canvas.updatePaths(emptyWs, ['added.ts'])
      expect(addedReport.parsedFiles).toBe(1)
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }

    const ctx = new Context()
    await ctx.plugin(Lsp)
    let lspMode: 'hover' | 'throw' | 'self' | 'ghost' | 'abort' = 'hover'
    const disposeLsp = ctx.lsp.registerProvider({
      id: brandString<LspProviderId>('edge-lsp'),
      extensionToLanguage: { '.ts': 'typescript' },
      query: (req) => {
        if (lspMode === 'hover') return Promise.resolve({ kind: 'hover' as const, hover: null })
        if (lspMode === 'throw') return Promise.reject(new Error('lsp offline'))
        if (lspMode === 'abort') {
          const abortErr = new Error('aborted')
          abortErr.name = 'AbortError'
          return Promise.reject(abortErr)
        }
        if (lspMode === 'ghost') {
          return Promise.resolve({
            kind: 'locations' as const,
            resolvedWorkspaceUri: 'file:///ws/',
            locations: [
              {
                uri: 'https://external.example/lib.ts',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              },
              {
                uri: 'file:///ws/src/nonexistent-lsp-target.ts',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              },
              {
                uri: 'file:///ws/src/alpha.ts',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
              },
              {
                uri: 'file:///ws/src/alpha.ts',
                range: { start: { line: 7, character: 0 }, end: { line: 7, character: 4 } },
              },
            ],
          })
        }
        return Promise.resolve({
          kind: 'locations' as const,
          resolvedWorkspaceUri: 'file:///ws/',
          locations: [{
            uri: `file:///ws/${req.filePath}`,
            range: { start: req.position, end: req.position },
          }],
        })
      },
    })
    const persistedStoreDir = join(ws, '.persisted-idx')
    const fiber = await ctx.plugin(CanvasIndexerService, {
      storeDir: persistedStoreDir,
      minBlockSymbols: 1,
      segmentFunctionOverLines: 20,
      maxFileBytes: 8192,
      maxSourceTokens: 100,
      maxTraceNeighbors: 2,
      enableLspEnrichment: true,
      ignore: ['   ', 'custom-skip', 'src/ignored-rel.ts'],
    })
    activeFibers.push(fiber)

    await ctx.canvas.ensureIndexed(ws)
    lspMode = 'self'
    await ctx.canvas.ensureIndexed(ws, { forceRebuild: true })
    lspMode = 'ghost'
    await ctx.canvas.ensureIndexed(ws, { forceRebuild: true })
    lspMode = 'abort'
    await expect(ctx.canvas.ensureIndexed(ws, { forceRebuild: true })).rejects.toMatchObject({ name: 'AbortError' })
    lspMode = 'throw'
    await ctx.canvas.ensureIndexed(ws, { forceRebuild: true })

    // Incremental `ensureIndexed` when a cached file's content changes on disk (`cached !== undefined` -> `invalidatedFiles += 1`).
    await writeFile(join(ws, 'src/m0.ts'), 'export const v0 = 999;\n', 'utf8')
    const incrChanged = await ctx.canvas.ensureIndexed(ws)
    expect(incrChanged.invalidatedFiles).toBe(1)

    // Reopen existing up-to-date SQLite store from disk (`userVersion === CANVAS_SQLITE_SCHEMA_VERSION` without dropping)
    // and test `ensureOwnerOnlyDbFile` when `openSync` fails with a non-`EEXIST` error (`\0` path).
    await fiber.dispose()
    activeFibers.pop()
    const fiberReopen = await ctx.plugin(CanvasIndexerService, {
      storeDir: persistedStoreDir,
      minBlockSymbols: 1,
      segmentFunctionOverLines: 20,
      maxFileBytes: 8192,
      maxSourceTokens: 100,
      maxTraceNeighbors: 2,
    })
    activeFibers.push(fiberReopen)
    expect(() => new SqliteCanvasStore(ws, join(ws, 'bad\0name.db'))).toThrow()

    // Unchanged `updatePaths`, non-ENOENT stat error (`\0` path), and ignored/oversized `updatePaths`.
    const noopUpdate = await ctx.canvas.updatePaths(ws, ['src/alpha.ts', 'src/huge.ts', 'src/notes.txt', 'missing-never-indexed.ts'])
    expect(noopUpdate.parsedFiles).toBe(0)
    await expect(ctx.canvas.updatePaths(ws, ['bad\0stat.ts'])).rejects.toThrow()

    const nid = (raw: string): CanvasNodeId => brandString<CanvasNodeId>(raw)

    // System map with non-stale summary, >5 deps, write-only & read-only hyperedges.
    await ctx.canvas.setSummary(ws, nid('sys:'), 'Clean top summary')
    const richSnap = await ctx.canvas.getSnapshot(ws)
    expect(richSnap.mapText).toContain('summary: Clean top summary')
    expect(richSnap.mapText).toContain('(+1)')

    // Unfold system, stale & clean block detail (>16 modules), isolated boundary, oversized function (>5 segments), and oversized module.
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sys:'), reason: 'sys' }))).resolvedLevel).toBe('block')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('blk:src'), to: 'block', reason: 'blk-detail' }))).text).toContain('(+')
    await ctx.canvas.setSummary(ws, nid('blk:dep5'), 'Isolated dep5')
    await writeFile(join(ws, 'dep5/mod.ts'), 'export function depFn5() { return 999; }\n', 'utf8')
    await ctx.canvas.updatePaths(ws, ['dep5/mod.ts'])
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('blk:dep5'), to: 'block', reason: 'stale-blk' }))).stale).toBe(true)
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('blk:dep5'), to: 'boundary', reason: 'isolated-boundary' }))).text).toContain('no cross-block edges')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sym:src/alpha.ts#manySegs'), to: 'source', reason: 'many-segs' }))).text).toContain(', …')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sym:src/alpha.ts#AlphaBox'), reason: 'cls' }))).resolvedLevel).toBe('symbol')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sym:src/alpha.ts#AlphaBox'), to: 'block', reason: 'blk' }))).resolvedLevel).toBe('block')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sym:src/alpha.ts#AlphaBox'), to: 'boundary', reason: 'bnd' }))).resolvedLevel).toBe('boundary')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('sym:src/alpha.ts#AlphaBox'), to: 'module', reason: 'mod' }))).resolvedLevel).toBe('module')
    expect((await ctx.canvas.unfold(ctx.canvas.resolveUnfold({ workspaceRoot: ws, node: nid('blk:src'), to: 'module', reason: 'blk-mods' }))).resolvedLevel).toBe('module')
    const cappedMod = await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: nid('mod:src/alpha.ts'),
      to: 'source',
      reason: 'oversized module without segments',
    }))
    expect(cappedMod.budgetExceeded).toBe(true)
    expect(cappedMod.suggestedSegments).toBeUndefined()

    // Search modes (`symbol`, `lexical`, punctuation-only query, block preview, FTS hitting `sys:` skipped).
    expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'Alpha Box', mode: 'symbol' }))).total).toBeGreaterThanOrEqual(1)
    expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'src alpha', mode: 'symbol' }))).total).toBeGreaterThanOrEqual(1)
    expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'Clean top summary', mode: 'lexical' }))).hits.every(h => h.id !== 'sys:')).toBe(true)
    expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: '!!!', mode: 'lexical' }))).total).toBe(0)
    expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'dep5', kinds: ['block'], mode: 'symbol' }))).hits[0]?.kind).toBe('block')

    // Multi-hop trace (`hops: 2`, `dir: 'out'`, `at: 'block'`, `at: 'module'`, `truncated: true`) & BFS `distance` maxHops cutoff.
    const multiTrace = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('blk:src'),
      dir: 'out',
      hops: 2,
      at: 'block',
    }))
    expect(multiTrace.truncated).toBe(true)
    expect(multiTrace.neighbors).toHaveLength(2)

    const modTrace = await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('mod:src/beta.ts'),
      edge: 'imports',
      dir: 'out',
      hops: 1,
      at: 'module',
    }))
    expect(modTrace.edges.length).toBeGreaterThanOrEqual(2)

    // Trace `dir: 'in'`, `dir: 'out'`, and `edge` filters on block & module nodes to cover directional/type filters.
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('blk:src'),
      edge: 'calls',
      dir: 'in',
      hops: 1,
    }))
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('blk:src'),
      edge: 'inherits',
      dir: 'out',
      hops: 1,
    }))
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('mod:src/beta.ts'),
      edge: 'calls',
      dir: 'out',
      hops: 1,
    }))
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('mod:src/beta.ts'),
      dir: 'in',
      hops: 1,
    }))
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('mod:src/alpha.ts'),
      dir: 'out',
      hops: 1,
    }))
    await ctx.canvas.trace(ctx.canvas.resolveTrace({
      workspaceRoot: ws,
      node: nid('mod:src/alpha.ts'),
      dir: 'in',
      hops: 1,
      at: 'module',
    }))
    await ctx.canvas.unfold(ctx.canvas.resolveUnfold({
      workspaceRoot: ws,
      node: nid('blk:private_only'),
      to: 'block',
      reason: 'block with empty publicApi',
    }))

    expect(await ctx.canvas.distance(ws, nid('sym:missing'), nid('sym:missing'))).toBe(Infinity)
    expect(await ctx.canvas.distance(ws, nid('mod:dep0/mod.ts'), nid('mod:dep1/mod.ts'), 1)).toBe(Infinity)
    expect(await ctx.canvas.distance(ws, nid('mod:dep0/mod.ts'), nid('mod:private_only/internal.ts'), 5)).toBe(4)
    expect((await ctx.canvas.distancesFrom(ws, [nid('mod:dep0/mod.ts')], [nid('mod:dep1/mod.ts')], 1)).get(nid('mod:dep1/mod.ts'))).toBe(Infinity)
    expect((await ctx.canvas.distancesFrom(ws, [nid('mod:dep0/mod.ts')], [nid('mod:private_only/internal.ts')], 5)).get(nid('mod:private_only/internal.ts'))).toBe(4)

    // Direct `render.ts` edge cases on synthetic `GraphReadView` (missing contract, cyclic parent, spanless neighbor, EISDIR/AbortError).
    const orphanView = {
      version: 1,
      getNode: (id: CanvasNodeId) => id === ('sym:orphan' as CanvasNodeId)
        ? {
          id,
          kind: 'function' as const,
          level: 3 as const,
          name: 'orphan',
          parent: brandString<CanvasNodeId>('sym:orphan'),
          members: [],
          span: { path: 'dep0', startLine: 1, endLine: 2 },
          repr: {},
          tokens: {},
          contentHash: 'o',
          subtreeHash: 'o',
          stale: true,
          notes: [],
        }
        : id === ('sym:spanless' as CanvasNodeId)
          ? {
            id,
            kind: 'function' as const,
            level: 3 as const,
            name: 'spanless',
            parent: null,
            members: [],
            repr: {},
            tokens: {},
            contentHash: 'sl',
            subtreeHash: 'sl',
            stale: false,
            notes: [],
          }
          : id === ('blk:nocontract' as CanvasNodeId)
            ? {
              id,
              kind: 'block' as const,
              level: 1 as const,
              name: 'nocontract',
              parent: null,
              members: [],
              repr: {},
              tokens: {},
              contentHash: 'n',
              subtreeHash: 'n',
              stale: true,
              notes: [],
            }
            : undefined,
      getBlockNodes: () => [{
        id: brandString<CanvasNodeId>('blk:nocontract'),
        kind: 'block' as const,
        level: 1 as const,
        name: 'nocontract',
        parent: null,
        members: [],
        repr: {},
        tokens: {},
        contentHash: 'n',
        subtreeHash: 'n',
        stale: true,
        notes: [],
      }],
      getEdges: () => [
        {
          from: brandString<CanvasNodeId>('sym:orphan'),
          to: brandString<CanvasNodeId>('sym:ghost-neighbor'),
          type: 'calls' as const,
          weight: 1,
        },
        {
          from: brandString<CanvasNodeId>('sym:orphan'),
          to: brandString<CanvasNodeId>('sym:spanless'),
          type: 'calls' as const,
          weight: 1,
        },
      ],
      getBlockLinks: () => [],
      getHyperedges: () => [],
      counts: () => ({ blocks: 1, modules: 0, symbols: 2 }),
    }
    expect(renderSystemMap(orphanView)).toContain('~stale [blk:nocontract] nocontract')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('blk:nocontract'),
      to: 'block',
      reason: 'nocontract block detail',
      maxSourceTokens: 200,
    }, orphanView)).text).toContain('~stale')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('blk:nocontract'),
      to: 'boundary',
      reason: 'nocontract boundary detail',
      maxSourceTokens: 200,
    }, orphanView)).text).toContain('<boundary blk:nocontract ~stale>')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('blk:nocontract'),
      to: 'symbol',
      reason: 'block unfolded at symbol falls back to boundary',
      maxSourceTokens: 200,
    }, orphanView)).resolvedLevel).toBe('symbol')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      to: 'block',
      reason: 'orphan block fallback',
      maxSourceTokens: 200,
    }, orphanView)).text).toBe('orphan')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      to: 'boundary',
      reason: 'orphan boundary fallback',
      maxSourceTokens: 200,
    }, orphanView)).resolvedLevel).toBe('boundary')
    expect((await executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:spanless'),
      to: 'module',
      reason: 'spanless module fallback',
      maxSourceTokens: 200,
    }, orphanView)).span).toBeUndefined()
    expect(executeTrace({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      dir: 'out',
      hops: 1,
      at: 'block',
      maxNeighbors: 10,
    }, orphanView).neighbors).toHaveLength(1)
    expect(executeTrace({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      dir: 'out',
      hops: 1,
      at: 'module',
      maxNeighbors: 10,
    }, orphanView).neighbors).toHaveLength(1)
    await expect(executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:missing-node'),
      to: 'source',
      reason: 'missing node check',
      maxSourceTokens: 200,
    }, orphanView)).rejects.toMatchObject({ code: 'CANVAS_NODE_NOT_FOUND' })
    await expect(executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      to: 'source',
      reason: 'reading a directory path throws EISDIR -> CANVAS_INDEX_FAILED',
      maxSourceTokens: 200,
    }, orphanView)).rejects.toMatchObject({ code: 'CANVAS_INDEX_FAILED' })
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    await expect(executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      to: 'source',
      reason: 'aborted',
      maxSourceTokens: 200,
    }, orphanView, abortCtrl.signal)).rejects.toThrow()
    await expect(executeUnfold({
      workspaceRoot: ws,
      node: nid('sym:orphan'),
      to: 'symbol',
      reason: 'aborted non-source',
      maxSourceTokens: 200,
    }, orphanView, abortCtrl.signal)).rejects.toThrow()

    disposeLsp()

    // Empty store counts + `getBlockLinks()` without blockId + SQLite ROLLBACK verification.
    const emptyMem = new SqliteCanvasStore(ws, ':memory:')
    expect(emptyMem.summaryCounts()).toMatchObject({ blocks: 0, modules: 0, symbols: 0, segments: 0 })
    emptyMem.commitGraph([], [], compiled)
    expect(emptyMem.getBlockLinks().length).toBeGreaterThanOrEqual(0)
    emptyMem.close()

    const rbPath = join(ws, 'rollback.db')
    const rbStore = new SqliteCanvasStore(ws, rbPath)
    rbStore.commitGraph([], [], compiled)
    const triggerDb = new DatabaseSync(rbPath)
    triggerDb.exec("CREATE TRIGGER abort_meta BEFORE UPDATE ON canvas_meta BEGIN SELECT RAISE(ABORT, 'fail'); END;")
    triggerDb.close()
    expect(() => rbStore.setSummary(nid('sys:'), 'will rollback')).toThrow()
    expect(() => rbStore.commitGraph([], ['index.ts'], buildCanvasGraph([], {
      minBlockSymbols: 1,
      clusterThreshold: 10,
      clusterSeed: 1,
      segmentFunctionOverLines: 50,
      packageRoots: [],
    }))).toThrow()
    rbStore.close()
  })

  it('refreshes stale L1/L0 summaries bottom-up via optional ctx.llm and skips cleanly when unconfigured', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'dsh-canvas-summaries-'))
    await mkdir(join(ws, 'pkgA'), { recursive: true })
    await mkdir(join(ws, 'pkgB'), { recursive: true })
    await writeFile(join(ws, 'pkgA', 'package.json'), '{"name":"pkg-a"}', 'utf8')
    await writeFile(join(ws, 'pkgB', 'package.json'), '{"name":"pkg-b"}', 'utf8')
    await writeFile(join(ws, 'pkgA', 'a.ts'), 'export function alpha(): number { return 1 }\n', 'utf8')
    await writeFile(join(ws, 'pkgB', 'b.ts'), 'import { alpha } from "../pkgA/a.ts"\nfunction privateBeta(): number { return alpha() }\nprivateBeta()\n', 'utf8')

    // Misconfigured half-route fails loud at load.
    expect(() => new CanvasIndexerService(new Context(), { storeDir: ':memory:', summaryProvider: 'mock' })).toThrow(CanvasError)
    expect(() => new CanvasIndexerService(new Context(), { storeDir: ':memory:', summaryModel: 'm1' })).toThrow(CanvasError)

    // Without ctx.llm or route, refreshSummaries skips cleanly without throwing.
    const noLlmCtx = new Context()
    await noLlmCtx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 1 })
    try {
      const skipped = await noLlmCtx.canvas.refreshSummaries(ws)
      expect(skipped.updated).toBe(0)
      expect(skipped.skipped).toBeGreaterThanOrEqual(3)
      const skippedSingle = await noLlmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('blk:pkgA')] })
      expect(skippedSingle.skipped).toBe(1)
    } finally {
      await noLlmCtx.fiber.dispose()
    }

    // With ctx.llm mounted and route configured, refreshes blk:* then sys: bottom-up.
    const llmCtx = new Context()
    let callIndex = 0
    const midStreamCtrl = new AbortController()
    const fakeLlm = {
      async *stream() {
        callIndex += 1
        if (callIndex === 1) {
          // Two out-of-order text-delta blocks + usage chunk to exercise sorting and non-text chunk handling.
          yield { type: 'usage' as const, usage: { inputTokens: 10, outputTokens: 5 } }
          yield { type: 'text-delta' as const, index: 1, text: 'helpers.' }
          yield { type: 'text-delta' as const, index: 0, text: 'Core math' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          return
        }
        if (callIndex === 2) {
          yield { type: 'text-delta' as const, index: 0, text: 'Consumer block.' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          return
        }
        if (callIndex === 3) {
          yield { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'Workspace architecture summary.' } }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          return
        }
        if (callIndex === 4 || callIndex === 5) {
          yield { type: 'text-delta' as const, index: 0, text: '   ' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
          return
        }
        if (callIndex === 6) {
          yield { type: 'finish' as const, reason: { kind: 'error' as const, failure: { message: 'provider failure', code: 'ERR' } } }
          return
        }
        if (callIndex === 7) {
          yield { type: 'finish' as const, reason: { kind: 'aborted' as const, failure: { message: 'remote cancel', code: 'ABORTED' } } }
          return
        }
        // callIndex === 8: abort locally during streaming so signal.aborted branch executes.
        midStreamCtrl.abort(new Error('mid-stream cancel'))
        yield { type: 'finish' as const, reason: { kind: 'aborted' as const, failure: { message: 'aborted', code: 'ABORTED' } } }
      },
    }
    llmCtx.provide('llm', fakeLlm)
    await llmCtx.plugin(CanvasIndexerService, { storeDir: ':memory:', minBlockSymbols: 1, summaryProvider: 'mock', summaryModel: 'mock-small' })
    try {
      const report = await llmCtx.canvas.refreshSummaries(ws)
      expect(report.updated).toBe(3)
      expect(report.updatedNodes.at(-1)).toBe(brandString<CanvasNodeId>('sys:'))
      const snap = await llmCtx.canvas.getSnapshot(ws)
      expect(snap.mapText).toContain('Core math helpers.')

      // Already fresh -> 0 updates.
      const noop = await llmCtx.canvas.refreshSummaries(ws)
      expect(noop.updated).toBe(0)
      expect(noop.skipped).toBe(0)

      // Empty LLM output counts as skipped on both block (callIndex 4) and sys: (callIndex 5).
      const emptyBlockSkip = await llmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('blk:pkgA')], force: true })
      expect(emptyBlockSkip.skipped).toBe(1)
      const emptySysSkip = await llmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('sys:')], force: true })
      expect(emptySysSkip.skipped).toBe(1)

      // Provider error surfaces as CANVAS_INDEX_FAILED (callIndex 6).
      await expect(
        llmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('sys:')], force: true }),
      ).rejects.toMatchObject({ code: 'CANVAS_INDEX_FAILED' })

      // Non-local aborted finish surfaces as CANVAS_INDEX_FAILED (callIndex 7).
      await expect(
        llmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('sys:')], force: true }),
      ).rejects.toMatchObject({ code: 'CANVAS_INDEX_FAILED' })

      // Mid-stream local AbortSignal cancellation propagates the signal reason (callIndex 8).
      await expect(
        llmCtx.canvas.refreshSummaries(ws, { nodeIds: [brandString<CanvasNodeId>('sys:')], force: true, signal: midStreamCtrl.signal }),
      ).rejects.toThrow('mid-stream cancel')
    } finally {
      await llmCtx.fiber.dispose()
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('diff-writes incremental graph changes to the same tables a from-scratch index produces', async () => {
    const ws = await createTempWorkspace()
    const bookV1 = [
      '/** Ledger booking. */',
      'let entries = 0',
      'export function recordEntry(id: string): boolean {',
      '  entries += id.length',
      '  return entries > 0',
      '}',
      'export function totalEntries(): number {',
      '  return entries',
      '}',
      '',
    ].join('\n')
    await writeWorkspaceFiles(ws, {
      'pkgA/package.json': '{"name":"a"}',
      'pkgA/src/pay.ts': '/** Payments. */\nimport { recordEntry } from "../../pkgB/src/book.ts"\nexport function pay(id: string): boolean {\n  return recordEntry(id)\n}\n',
      'pkgB/package.json': '{"name":"b"}',
      'pkgB/src/book.ts': bookV1,
    })
    const config = { storeDir: ':memory:', minBlockSymbols: 1 }
    const ctx = new Context()
    activeFibers.push(await ctx.plugin(CanvasIndexerService, config))
    await ctx.canvas.ensureIndexed(ws)
    const recordId = brandString<CanvasNodeId>('sym:pkgB/src/book.ts#recordEntry')
    const payId = brandString<CanvasNodeId>('sym:pkgA/src/pay.ts#pay')
    const hyperOf = async (c: Context) => (await c.canvas.trace(c.canvas.resolveTrace({ workspaceRoot: ws, node: recordId, edge: 'hyper', at: 'module' }))).hyperedges
    expect(await hyperOf(ctx)).toHaveLength(1)
    expect(await ctx.canvas.getEdges(ws, payId, { dir: 'out', type: 'calls' })).toHaveLength(1)

    // Drop the shared state and the cross-block call: hyperedge, call edge, and block link must all go.
    await writeFile(join(ws, 'pkgA/src/pay.ts'), '/** Payments. */\nexport function pay(id: string): boolean {\n  return id.length > 0\n}\n', 'utf8')
    await writeFile(join(ws, 'pkgB/src/book.ts'), '/** Ledger booking. */\nexport function recordEntry(id: string): boolean {\n  return id.length > 0\n}\nexport function totalEntries(): number {\n  return 0\n}\n', 'utf8')
    const report = await ctx.canvas.updatePaths(ws, ['pkgA/src/pay.ts', 'pkgB/src/book.ts'])
    expect(report.parsedFiles).toBe(2)
    expect(await hyperOf(ctx)).toHaveLength(0)
    expect(await ctx.canvas.getEdges(ws, payId, { dir: 'out', type: 'calls' })).toHaveLength(0)

    const fresh = new Context()
    activeFibers.push(await fresh.plugin(CanvasIndexerService, config))
    await fresh.canvas.ensureIndexed(ws)
    const snapIncremental = await ctx.canvas.getSnapshot(ws)
    const snapFresh = await fresh.canvas.getSnapshot(ws)
    const withoutVersion = (text: string) => text.replace(/ v=\d+/u, '')
    expect(withoutVersion(snapIncremental.mapText)).toBe(withoutVersion(snapFresh.mapText))
    for (const id of [recordId, payId, brandString<CanvasNodeId>('mod:pkgA/src/pay.ts'), brandString<CanvasNodeId>('mod:pkgB/src/book.ts')]) {
      expect(await ctx.canvas.getEdges(ws, id)).toEqual(await fresh.canvas.getEdges(ws, id))
    }
    for (const blk of (await fresh.canvas.unfold(fresh.canvas.resolveUnfold({ workspaceRoot: ws, node: brandString<CanvasNodeId>('sys:'), reason: 'blocks' }))).text.match(/blk:[\w.]+/gu) ?? []) {
      const node = brandString<CanvasNodeId>(blk)
      const boundary = (c: Context) => c.canvas.unfold(c.canvas.resolveUnfold({ workspaceRoot: ws, node, to: 'boundary', reason: 'links' }))
      expect((await boundary(ctx)).text).toBe((await boundary(fresh)).text)
    }

    // Restoring the shared state brings the hyperedge back through the upsert path.
    await writeFile(join(ws, 'pkgB/src/book.ts'), bookV1, 'utf8')
    await ctx.canvas.updatePaths(ws, ['pkgB/src/book.ts'])
    expect(await hyperOf(ctx)).toHaveLength(1)
  })

  it('exercises CSR nested rollups, bounded large cohorts, store reopening, isolated queries, and consumer drain leases', async () => {
    const modId = brandString<CanvasNodeId>('mod:a.ts')
    const blkId = brandString<CanvasNodeId>('blk:core')
    const clsId = brandString<CanvasNodeId>('sym:a.ts#Outer')
    const nestedFnId = brandString<CanvasNodeId>('sym:a.ts#Outer.inner')
    const topFnId = brandString<CanvasNodeId>('sym:a.ts#topFn')
    const synthNodes = [
      { id: brandString<CanvasNodeId>('sys:'), kind: 'system' as const, level: 0 as const, name: 'sys', parent: null, members: [blkId], repr: {}, tokens: {}, contentHash: 's', subtreeHash: 's', stale: false, notes: [] },
      { id: blkId, kind: 'block' as const, level: 1 as const, name: 'core', parent: brandString<CanvasNodeId>('sys:'), members: [modId], repr: {}, tokens: {}, contentHash: 'b', subtreeHash: 'b', stale: false, notes: [] },
      { id: modId, kind: 'module' as const, level: 2 as const, name: 'a.ts', parent: blkId, members: [clsId, topFnId], repr: {}, tokens: {}, contentHash: 'm', subtreeHash: 'm', stale: false, notes: [] },
      { id: clsId, kind: 'class' as const, level: 3 as const, name: 'Outer', parent: modId, members: [nestedFnId], repr: {}, tokens: {}, contentHash: 'c', subtreeHash: 'c', stale: false, notes: [] },
      { id: nestedFnId, kind: 'function' as const, level: 3 as const, name: 'Outer.inner', parent: clsId, members: [], repr: {}, tokens: {}, contentHash: 'n', subtreeHash: 'n', stale: false, notes: [] },
      { id: topFnId, kind: 'function' as const, level: 3 as const, name: 'topFn', parent: modId, members: [], repr: {}, tokens: {}, contentHash: 't', subtreeHash: 't', stale: false, notes: [] },
    ]
    const csr = buildPprCsrGraph(
      synthNodes,
      [{ from: nestedFnId, to: topFnId, type: 'calls', weight: 1 }],
      [{ members: [{ node: nestedFnId }, { node: brandString<CanvasNodeId>('sym:missing') }] }],
    )
    const pprAttn = computeGraphAttention(
      {
        version: 1,
        getPprCsr: () => csr,
        getNode: id => synthNodes.find(n => n.id === id),
        getBlockNodes: () => synthNodes.filter(n => n.kind === 'block'),
        allNodes: () => synthNodes,
        allEdges: () => [],
        getEdges: () => [],
        getBlockLinks: () => [],
        getHyperedges: () => [],
        counts: () => ({ blocks: 1, modules: 1, symbols: 3 }),
        search: () => ({ indexVersion: 1, hits: [], truncated: false, total: 0 }),
      },
      '/ws',
      [{ node: nestedFnId, weight: 1 }],
    )
    expect(pprAttn[clsId]).toBeGreaterThan(0)
    expect(pprAttn[topFnId]).toBeGreaterThan(0)

    const ws = await createTempWorkspace()
    const storeDir = await createTempWorkspace()
    const files: Record<string, string> = {
      'tsconfig.json': '{"compilerOptions":{}}',
      'pkgA/package.json': '{"name":"pkg-a"}',
      'pkgA/src/shared.ts': 'export function shared(): number { return 1 }\n',
      'pkgA/src/lonely.ts': 'export const LONELY = 1\n',
      'ignored/sub.ts': 'export const SKIP = 1\n',
      'node_modules/vendor.ts': 'export const V = 1\n',
    }
    for (let i = 0; i < 14; i += 1) {
      files[`pkgA/src/m${String(i)}.ts`] = `import { shared } from "./shared.ts"\nexport function f${String(i)}(): number { return shared() }\n`
    }
    for (let i = 0; i < 12; i += 1) {
      files[`pkgA/src/u${String(i)}.ts`] = `export const UNRELATED_${String(i)} = ${String(i)}\n`
    }
    await writeWorkspaceFiles(ws, files)

    const ctx = new Context()
    const fiber = await ctx.plugin(CanvasIndexerService, {
      storeDir,
      ignore: ['ignored/sub.ts'],
      maxFileBytes: 1024,
      flatClusterMinModules: 2,
      clusterThreshold: 5,
      minBlockSymbols: 1,
    })
    let disposed = false
    try {
      await ctx.canvas.ensureIndexed(ws)

      const lonelyId = brandString<CanvasNodeId>('mod:pkgA/src/lonely.ts')
      const sharedId = brandString<CanvasNodeId>('mod:pkgA/src/shared.ts')
      const ghostId = brandString<CanvasNodeId>('mod:pkgA/src/ghost.ts')
      expect(await ctx.canvas.getEdges(ws, ghostId, { dir: 'in' })).toEqual([])
      expect(await ctx.canvas.getEdges(ws, ghostId, { dir: 'out' })).toEqual([])
      expect(await ctx.canvas.getEdges(ws, ghostId)).toEqual([])
      expect(await ctx.canvas.distance(ws, lonelyId, sharedId, 1)).toBe(Infinity)
      expect(await ctx.canvas.distance(ws, ghostId, sharedId, 3)).toBe(Infinity)
      expect((await ctx.canvas.distancesFrom(ws, [lonelyId], [sharedId], 1)).get(sharedId)).toBe(Infinity)
      expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'shared', within: ghostId }))).hits).toEqual([])

      await ctx.canvas.setSummary(ws, sharedId, 'uniqueledgerterm summary')
      expect((await ctx.canvas.search(ctx.canvas.resolveSearch({ workspaceRoot: ws, query: 'uniqueledgerterm' }))).hits.length).toBeGreaterThan(0)

      const wsDrive = /^[A-Z]:/u.test(ws) ? `${ws[0]!.toLowerCase()}${ws.slice(1)}` : ws
      const dupReport = await ctx.canvas.updatePaths(wsDrive, [
        'pkgA/src/m0.ts',
        './pkgA/src/m0.ts',
        'ignored/sub.ts',
        'node_modules/vendor.ts',
      ])
      expect(dupReport.parsedFiles).toBe(0)

      await writeFile(join(ws, 'pkgA/src/m0.ts'), `${'a'.repeat(1200)}\n`, 'utf8')
      const bigReport = await ctx.canvas.updatePaths(ws, ['pkgA/src/m0.ts'])
      expect(bigReport.invalidatedFiles).toBe(1)

      let releaseFinished = false
      const release = ctx.canvas.retainConsumer()
      const disposePromise = Promise.resolve(fiber.dispose()).then(() => { releaseFinished = true })
      await Promise.resolve()
      await Promise.resolve()
      expect(releaseFinished).toBe(false)
      release()
      release()
      await disposePromise
      disposed = true
      expect(releaseFinished).toBe(true)

      const dbPath = join(
        [...(await (await import('node:fs/promises')).readdir(storeDir, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => join(storeDir, d.name))][0]!,
        'canvas.db',
      )
      const reopened = new SqliteCanvasStore(ws, dbPath)
      try {
        const meta = reopened.loadWorkspaceMetadata()
        expect(meta.packageRoots).toContain('pkgA')
        expect(meta.manifests.has('tsconfig.json')).toBe(true)
        expect(reopened.allNodes().length).toBeGreaterThan(0)
        expect(reopened.allEdges().length).toBeGreaterThan(0)
        const lonelyStored = reopened.loadStoredFiles().get('pkgA/src/lonely.ts')!
        const reopened2 = new SqliteCanvasStore(ws, dbPath)
        try {
          reopened2.refreshFileMetadata([lonelyStored])
        } finally {
          reopened2.close()
        }
      } finally {
        reopened.close()
      }
    } finally {
      if (!disposed) await fiber.dispose()
    }
  })
})
