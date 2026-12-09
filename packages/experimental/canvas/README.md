---
description: "The multi-resolution code canvas capability seam (ctx.canvas) for providers and consumers navigating hierarchical repository graphs."
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas

English | [中文](README.zh.md)

## Summary

Use `ctx.canvas` to index a workspace into a five-level multi-resolution code graph (`L0` system map, `L1` block interface contracts, `L2` module skeletons, `L3` symbol control-flow outlines and segments, and `L4` on-demand disk source spans) and query it through explicit request/spec methods. `@deepseek-ai/dsh-canvas` declares the abstract `CanvasService` class, branded identifiers, JSON-serializable graph data types, and `CanvasError` taxonomy so index providers, model-facing navigation tools, context policies, and GUI panels evolve independently.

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

Mount a concrete provider of `CanvasService`, such as `@deepseek-ai/dsh-canvas-indexer`, alongside any consumer that injects `canvas`.

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

Callers normalize optional inputs through `resolveSearch`, `resolveUnfold`, `resolveTrace`, `resolveFocus`, and `resolveAttention` before invoking `search`, `unfold`, `trace`, `focus`, or `computeAttention`. Provider-owned limits—such as search result caps, Personalized PageRank damping factors, `focus` token budgets, single-unfold L4 token caps, and trace hop bounds—are fixed in the resolved specification rather than hidden as fallback defaults inside execution methods.

`ensureIndexed(workspaceRoot)` builds or incrementally refreshes the workspace graph and returns a `CanvasIndexReport`. `updatePaths(workspaceRoot, changedPaths)` re-evaluates known changed files and marks ancestor summaries `~stale` whenever their Merkle `subtreeHash` diverges from `summaryBasis`. `refreshSummaries(workspaceRoot, options)` regenerates bottom-up `L1` (`blk:*`) and `L0` (`sys:`) summaries using the configured or Session-fallback LLM route. `getSnapshot(workspaceRoot, options)` returns the attention-ranked L0/L1 map text, and `getSubgraph(workspaceRoot, options)` returns hierarchical DAG nodes and weighted edges for semantic-zoom UI inspection. Browser and shared type consumers import `@deepseek-ai/dsh-canvas/types` without pulling Host dependencies into Client bundles.

`CanvasContextService` (`ctx.canvasContext`) defines the runtime session-view seam backed by `PluginRecordMap` (`plugin:canvas/snapshot`, `plugin:canvas/note`) and `SessionProjectionMap['canvasView']`. Mount `@deepseek-ai/dsh-canvas-context` alongside a `ctx.canvas` provider to track PPR soft attention, assemble `<canvas-map>` via `'system-prompt/assemble'`, record hash-anchored notes, and run Epoch multi-resolution compaction across turns.

### Failures and recovery

Expected domain failures throw `CanvasError` (a `HarnessError` subclass) with stable `CANVAS_*` codes (`CANVAS_INVALID_ARGUMENT`, `CANVAS_NODE_NOT_FOUND`, `CANVAS_WORKSPACE_NOT_FOUND`, `CANVAS_SOURCE_OUT_OF_WORKSPACE`, `CANVAS_SOURCE_NOT_FOUND`, `CANVAS_STORAGE_CORRUPT`, `CANVAS_INDEX_FAILED`, and `CANVAS_UNAVAILABLE`). Tool consumers preserve `name` and `code` on structured failure results, while caller cancellation propagates as `AbortError`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This package owns the Service Definition role of the `ctx.canvas` capability seam:

- **Reversible hierarchy.** Every parent node records ordered `members` (`CanvasNodeId`s), preserving the assignment mapping required to unfold from `sys:` down to `blk:*`, `mod:*`, `sym:*`, `seg:*`, and fresh `L4` source windows.
- **Explicit request/spec resolution.** `CanvasSearchRequest`/`CanvasSearchSpec`, `CanvasUnfoldRequest`/`CanvasUnfoldSpec`, `CanvasTraceRequest`/`CanvasTraceSpec`, `CanvasFocusRequest`/`CanvasFocusSpec`, and `CanvasAttentionRequest`/`CanvasAttentionSpec` separate caller intent from provider caps.
- **Host-free `./types` entry.** `src/types.ts` uses only `@deepseek-ai/dsh-brand` nominal string types and `PluginRecordMap` declaration merging so Client and Host packages share identical graph and snapshot declarations.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Abstract `CanvasService` and `CanvasContextService` definitions and Cordis declarations |
| [`src/types.ts`](src/types.ts) | Multi-resolution node, contract, edge, PPR attention, subgraph, and `plugin:canvas/*` record types |
| [`src/error.ts`](src/error.ts) | `CanvasError` class and `CanvasErrorCode` union |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared data structures and generated Cordis API reference.
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.md) — SQLite + multi-language static graph and PPR provider implementing `ctx.canvas`.
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.md) — runtime session projection, PPR attention harvester, prompt map assembler, and Epoch compactor implementing `ctx.canvasContext`.
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.md) — model-facing `canvas_focus` and `canvas_note` tools over `ctx.canvas` and `ctx.canvasContext`.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-canvas` and `dsh-canvas-context`, which expose resolved `focus`, `computeAttention`, and note operations to the model and render their results.

#### KV Cache effect

No direct invalidation; consumer packages own any system-prompt guidance, tool schemas, and appended tool results.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single provider per context** — `CanvasService` registers on `ctx.canvas` and `CanvasContextService` registers on `ctx.canvasContext`, so a Cordis context mounts one active graph provider and one runtime context policy at a time; multi-language support lives inside the graph provider rather than across sibling `ctx.canvas` instances.
- **Session view policy is decoupled from graph storage** — `dsh-canvas` declares the `plugin:canvas/snapshot` and `plugin:canvas/note` plugin records, `canvasView` projection type, and `CanvasContextService` interface without coupling graph storage providers to prompt assembly or Epoch compaction.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
