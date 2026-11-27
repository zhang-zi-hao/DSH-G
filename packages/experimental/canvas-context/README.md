---
description: "Runtime multi-resolution code canvas context controller (ctx.canvasContext) managing session projections, system-map injection, soft budget eviction, and L4 edit guards."
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-context

English | [中文](README.zh.md)

## Summary

Implement `ctx.canvasContext` to bind the multi-resolution code canvas graph (`ctx.canvas`) into durable `Session` state and agent execution. `@deepseek-ai/dsh-canvas-context` registers the `canvasView` session projection (`canvas/snapshot` and `canvas/note`), injects a prefix-stable `canvas:map` system-prompt section, compacts superseded or folded `tool/result` surface nodes via `compaction/prune` + `SurfaceOp.replace`, enforces a soft working-set budget on `agent/pre-step`, guards blind edits on indexed files, rewrites oversized `read`/`grep` dumps to L2 module skeletons, and invalidates changed paths after edits.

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

Mount `@deepseek-ai/dsh-canvas-context` alongside `@deepseek-ai/dsh-canvas-indexer` and `@deepseek-ai/dsh-tool-canvas`.

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: canvas-context
  name: '@deepseek-ai/dsh-canvas-context'
  config:
    budgetTokens: 12000
    evictHighWatermark: 0.9
    evictLowWatermark: 0.7
    refreshSummariesWhenIdle: true
    editGuardMode: auto-unfold
    rewriteThresholdTokens: 2000
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

### Configuration

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-canvas-context) lists every configuration field, default, and constraint.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- **Durable `canvasView` projection.** `src/projection.ts` registers a `stateVersion: 2` `SessionProjection` folding the required `canvas/snapshot` (whole-value state) and `canvas/note` events. Each entry records its payload carrier: the `tool/result` seq when committed, or the model `callId` recorded while the tool runs, resolved against the live surface by `toolCallId` when compaction is needed.
- **Shadow-price surface compaction.** Folding or soft-evicting a tracked `tool/result` appends `compaction/prune` synchronously before the `SurfaceOp.replace` `tool/result`, matching `@deepseek-ai/dsh-compaction-tool-result-pruner`.
- **Soft budget scheduling.** On `agent/pre-step` (`{ prepend: true }`), `enforceBudget` ranks unpinned entries by LRU recency, minimum graph distance from `focus`, and note-keyword relevance, starting above `evictHighWatermark × budgetTokens` and stopping at `evictLowWatermark × budgetTokens`. A `source` entry is demoted to its `module` skeleton or `symbol` outline, and that rendering replaces the payload in model context; when it would not be smaller, or the node is gone, the entry returns to `map`.
- **L4 edit guard and output rewriting.** `tools/pre-execute` locates the lines a literal edit (`edit`, `str_replace_editor`) replaces and requires a `source` entry covering them; whole-file edits (`write`, `apply_patch`) require any `source` entry for the file. Auto-unfold opens an explicit line window on the innermost covering symbol, so large files never hit the single-unfold token cap; `tools/post-execute` and `tools/ptc-dispatch-log` rewrite oversized `read`/`grep` outputs on indexed files into L2 module skeletons, and successful edits queue their paths; every edit of a step is re-indexed in one `ctx.canvas.updatePaths` call at the next index read (pre-step, edit guard, or `read`/`grep` rewrite).
- **Background summaries.** When `refreshSummariesWhenIdle` is on (default), each `agent/status` → `idle` starts at most one background `ctx.canvas.refreshSummaries` per workspace; updated summaries reach the model at the next step's map refresh. Without a provider summary model this makes no LLM calls.
- **Focus distances.** Budget ranking uses one `ctx.canvas.distancesFrom` multi-source search from the focus instead of one search per focus/entry pair.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasContextServiceImpl`, lifecycle hooks, system map, and surface compaction |
| [`src/projection.ts`](src/projection.ts) | `canvasView` Zod schema and `SessionProjection` definition |
| [`src/scheduler.ts`](src/scheduler.ts) | LRU + graph-distance eviction planner and `<canvas-view>` / `<canvas-eviction>` formatters |
| [`src/guards.ts`](src/guards.ts) | Edit-path extraction, L4 source-unfold check, and oversized `read`/`grep` rewriter |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared types and generated Cordis API reference.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — `CanvasService`, `CanvasContextService`, and session event declarations.
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.md) — model-facing navigation, folding, and view inspection tools.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

When `enableSystemMap` is true and the Session's workspace is indexed, the model receives the deterministic L0/L1 `<canvas-map>` system-prompt section (`interpolate: false`).

##### Code canvas system map

```markdown
<canvas-map version="1" blocks="2" modules="4" symbols="12">
blk:auth — Authentication session verification helpers.
blk:billing — Billing invoice calculations.
</canvas-map>
```

#### Token effect

Proportional to the indexed repository's block and hyperedge count (typically a few hundred tokens for a medium repository) and fixed across turns between workspace edits.

#### KV Cache effect

`canvas:map` omits the per-edit `v=`, `modules=`, and `symbols=` header counters, so body-only edits keep the section byte-identical; only changes to block contracts, dependencies, hyperedges, or summaries update it. The map is warmed on `agent/created`, so the first step already carries it.

### Tool results

#### What the model sees

Oversized `read` or `grep` outputs exceeding `rewriteThresholdTokens` on indexed files are replaced by their L2 module skeleton and symbol IDs. Blocked edits on indexed files without an active `source` unfold receive either a rejection notice (`editGuardMode: "reject"`) or the auto-unfolded numbered source (`editGuardMode: "auto-unfold"`). Folded or soft-evicted `tool/result` payloads are replaced in place via `SurfaceOp.replace`: by the coarser rendering when demoted, or by a one-line stub carrying the node's notes when returned to the map.

#### Token effect

Reduces working-set growth by preventing full-file dumps from entering conversation history and reclaiming shadowed `tool/result` spans before hard compaction triggers.

#### KV Cache effect

Rewriting oversized tool outputs at `tools/post-execute` happens before logging so the append-only prefix stays intact; explicit `SurfaceOp.replace` compactions during `fold` or budget eviction invalidate cached tokens only from the replaced `tool/result` seq forward.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single workspace per Session** — `canvas:map` and the L4 edit guard resolve the Session's current `ctx.workingDirectory`; multi-root workspaces require separate Sessions or explicit `canvas_unfold` calls.
- **Payload compaction needs a carrier** — entries recorded without a `surfaceSeq` or `callId` (Host panel unfolds, direct service calls) update `canvasView` metadata and budget accounting only; nothing is replaced in model context for them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
