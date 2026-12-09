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

Built-in backends cover `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.pyi`, `.pyw`, `.go`, `.rs`, `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hh`, `.hpp`, `.hxx`, and `CMakeLists.txt` / `.cmake` target declarations. Workspace resolution resolves cross-package `package.json` `exports`, `tsconfig.json` `paths`, Python dotted packages, Rust `crate::`/`super::` modules, Go module paths, C/C++ include roots, and CMake target links. External plugins call `ctx.canvas.registerLanguageBackend(backend)` to register additional file extensions via `ctx.effect()`, automatically cleaning up when the caller's fiber unloads. When `enableLspEnrichment: true` and `ctx.lsp` is mounted, receiver-qualified call sites query `goToDefinition` to add cross-file `calls` edges.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- **Incremental per-file fact cache.** `indexed_files` stores `(mtime_ms, size_bytes, content_hash, facts_json)`. Unmodified files skip re-parsing on subsequent `ensureIndexed` or `updatePaths` calls, and `nodes` / `nodes_fts` rows update only when a node's Merkle `subtreeHash` or `stale` flag changes.
- **Explicit subpackage preservation and community clustering.** Manifest-owned `packageRoots` (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `CMakeLists.txt`) never collapse into parent directories, while flat repositories without subpackages partition via deterministic weighted modularity community clustering rather than collapsing into a single `blk:root`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasIndexerService`, config validation, PPR `focus`/`computeAttention`, `getSubgraph`, and summary synthesis |
| [`src/workspace-resolver.ts`](src/workspace-resolver.ts) | Cross-package and cross-root specifier resolution (`package.json`, `tsconfig.json`, Python, Go, Rust, C/C++, CMake) |
| [`src/ppr.ts`](src/ppr.ts) | Deterministic Personalized PageRank power-iteration scorer over weighted directed graph edges |
| [`src/facts.ts`](src/facts.ts) | Language-neutral `FileFacts`, token estimation, and `seg:*@k` splitter |
| [`src/scanner.ts`](src/scanner.ts) | Comment/literal masking, decorative/license banner filtering, and brace-balanced body scanning |
| [`src/backends/typescript.ts`](src/backends/typescript.ts) | TypeScript Compiler AST extractor for TS/TSX/JS/JSX |
| [`src/backends/python.ts`](src/backends/python.ts) | Indentation, docstring, `__all__`, and star-import extractor for Python |
| [`src/backends/c-family.ts`](src/backends/c-family.ts) | Go, Rust, and C/C++ static fact extractors |
| [`src/backends/cmake.ts`](src/backends/cmake.ts) | `CMakeLists.txt` / `.cmake` target, source, include, and `target_link_libraries` extractor |
| [`src/graph-builder.ts`](src/graph-builder.ts) | Subpackage boundary preservation, community clustering, cross-file linking, contracts, and Merkle hashes |
| [`src/sqlite-store.ts`](src/sqlite-store.ts) | `node:sqlite` WAL + FTS5 persistence (`CANVAS_SQLITE_SCHEMA_VERSION = 2`), hybrid search, and BFS hop distance |
| [`src/render.ts`](src/render.ts) | Attention-ranked L0/L1 system map, `boundary`/L2/L3/L4 unfold, and multi-hop trace formatting |

- **Diff-based commits.** `commitGraph` diffs `nodes`, `module_blocks`, `edges`, `block_links`, and `hyperedges` against their stored rows and writes only changed rows, so a one-file edit avoids rewriting unchanged rows.
- **Session-routed summary synthesis.** `refreshSummaries` uses `summaryProvider`/`summaryModel` when configured and otherwise accepts a caller-supplied `fallbackRoute` from the active Session.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — `ctx.canvas` types and generated Cordis API.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — abstract seam and error codes.
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.md) — model-facing `canvas_focus` and `canvas_note` tools consuming this provider.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-canvas` and `dsh-canvas-context`, which query this provider's `focus`, `computeAttention`, and `getSnapshot` methods and render their output to the model.

#### KV Cache effect

No direct invalidation; `getSnapshot` produces deterministic L0/L1 map text for a fixed index `version` and attention ranking so prompt-owning consumers preserve prefix stability.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Receiver method calls without LSP** — static parsing resolves direct functions, same-class `this`/`self` methods, imported static calls, and namespace imports, while dynamic receiver method calls (`obj.run()`) require `enableLspEnrichment: true` with a mounted `ctx.lsp` provider.
- **LLM summaries require an available route** — `blk:*` contracts default to banner-filtered static docstring extraction until `setSummary` or `refreshSummaries` runs with `ctx.llm` mounted and either configured `summaryProvider`/`summaryModel` or a Session `fallbackRoute`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
