---
description: "Multi-language static code graph indexer and SQLite FTS5 store implementing ctx.canvas."
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-indexer

English | [中文](README.zh.md)

## Summary

Provide `ctx.canvas` with a persistent, workspace-isolated `node:sqlite` graph store and zero-LLM static parsing across TypeScript/TSX/JavaScript, Python, Go, Rust, and C/C++. `@deepseek-ai/dsh-canvas-indexer` partitions repositories deterministically into `L1` interface-contract blocks, builds `L2` module skeletons and `L3` control-flow outlines (splitting functions over `segmentFunctionOverLines` into `seg:*@k` segments), reads `L4` source lines live from disk on demand, and updates incrementally per changed file while marking stale ancestor summaries `~stale`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-canvas-indexer` to supply `ctx.canvas` for `@deepseek-ai/dsh-tool-canvas` or programmatic callers.

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
  config:
    segmentFunctionOverLines: 150
    maxSourceTokens: 3000
```

By default, each workspace's derived SQLite index is stored under `$DSH_HOME/cache/canvas/<workspace-key>/canvas.db` using `dshCachePath`, keeping target Git working trees clean. Set `storeDir` to relocate index files or `':memory:'` for ephemeral test runs. Every database file carries `CANVAS_SQLITE_APPLICATION_ID` (`0x44534843`); opening a foreign non-empty file fails closed with `CANVAS_STORAGE_CORRUPT`.

### Configuration

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-canvas-indexer) lists every configuration field, default, and constraint.

### Extending language backends and LSP enrichment

Built-in backends cover `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.pyi`, `.pyw`, `.go`, `.rs`, `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, and `.hxx`. External plugins can call `ctx.canvas` (narrowed to `CanvasIndexerService`) `registerLanguageBackend(backend)` inside `ctx.effect()` to contribute additional file extensions reversibly. When `enableLspEnrichment: true` and `ctx.lsp` is mounted, receiver-qualified call sites query `goToDefinition` (up to a bounded per-build budget) to add cross-file `calls` edges that pure syntax cannot infer.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- **Incremental per-file fact cache.** `indexed_files` stores `(mtime_ms, size_bytes, content_hash, facts_json)`. Unmodified files skip re-parsing on subsequent `ensureIndexed` or `updatePaths` calls, and `nodes` / `nodes_fts` rows update only when a node's Merkle `subtreeHash` or `stale` flag changes.
- **Stable block partitioning.** Package manifests (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`) and directory boundaries anchor `blk:*` names; directories below `minBlockSymbols` merge upward, directories above `clusterThreshold` split deterministically using `clusterSeed`, and incremental updates reuse recorded `module_blocks` assignments unless `repartition: true`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasIndexerService`, config validation, workspace discovery, and optional LSP enrichment |
| [`src/facts.ts`](src/facts.ts) | Language-neutral `FileFacts`, token estimation, and `seg:*@k` splitter |
| [`src/scanner.ts`](src/scanner.ts) | Comment/literal masking and brace-balanced body scanning |
| [`src/backends/typescript.ts`](src/backends/typescript.ts) | TypeScript Compiler AST extractor for TS/TSX/JS/JSX |
| [`src/backends/python.ts`](src/backends/python.ts) | Indentation, docstring, `__all__`, and star-import extractor for Python |
| [`src/backends/c-family.ts`](src/backends/c-family.ts) | Go, Rust, and C/C++ static fact extractors |
| [`src/graph-builder.ts`](src/graph-builder.ts) | Partitioning, cross-file symbol linking, ETM contracts, hyperedges, and Merkle hashes |
| [`src/sqlite-store.ts`](src/sqlite-store.ts) | `node:sqlite` WAL + FTS5 persistence, hybrid search, and BFS hop distance |
| [`src/render.ts`](src/render.ts) | L0/L1 system map, `boundary`/L2/L3/L4 unfold, and multi-hop trace formatting |

- **Diff-based commits.** `commitGraph` diffs `nodes`, `module_blocks`, `edges`, `block_links`, and `hyperedges` against their stored rows and writes only changed rows, so a one-file edit no longer rewrites the whole graph. The in-memory graph is still recompiled from cached per-file facts.
- **Multi-source distance.** `distancesFrom(roots, targets, maxHops)` runs one breadth-first search from all roots and stops once every target is reached.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — `ctx.canvas` types and generated Cordis API.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — abstract seam and error codes.
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.md) — model-facing navigation tools consuming this provider.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-canvas`, which queries this provider's search, unfold, and trace methods and renders their output to the model.

#### KV Cache effect

No direct invalidation; `getSnapshot` produces byte-identical L0/L1 map text for a fixed index `version` so prompt-owning consumers preserve prefix stability between workspace edits.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Receiver method calls without LSP** — static parsing resolves direct functions, same-class `this`/`self` methods, imported static calls, and namespace imports, while dynamic receiver method calls (`obj.run()`) require `enableLspEnrichment: true` with a mounted `ctx.lsp` provider.
- **LLM summaries require explicit routing** — `blk:*` contracts default to static docstring extraction until `setSummary` or `refreshSummaries` runs with `ctx.llm` mounted and both `summaryProvider` and `summaryModel` configured.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
