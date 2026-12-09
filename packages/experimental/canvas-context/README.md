---
description: "Runtime multi-resolution code canvas context controller (ctx.canvasContext) managing plugin-record projections, PPR soft attention, dynamic context map assembly, and Epoch compaction."
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-context

English | [中文](README.zh.md)

## Summary

Implement `ctx.canvasContext` to bind the multi-resolution code canvas graph (`ctx.canvas`) into durable `Session` state and agent execution. `@deepseek-ai/dsh-canvas-context` registers the `canvasView` session projection over `plugin:canvas/snapshot` and `plugin:canvas/note` records, keeps `systemPrompt.section` immutable while assembling `<canvas-map>` into `systemPrompt.context` (`'system-prompt/assemble'`) with hysteresis, harvests Personalized PageRank (PPR) attention seeds from prompts, goals, native reads/edits, and shell stack traces, syncs `pwsh` and disk changes without step lag, and runs Epoch multi-resolution compaction.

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
    budgetTokens: 64000
    epochTriggerTokens: 80000
    evictLowWatermark: 0.55
    evictCooldownSteps: 10
    refreshSummariesWhenIdle: true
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

- **Zero-intrusion `canvasView` projection.** `src/projection.ts` registers a `stateVersion: 3` `SessionProjection` folding `plugin:canvas/snapshot` (whole-value state) and `plugin:canvas/note` (hash-anchored notes) without adding members to core `SessionEventMap`.
- **Static system prompt and `'system-prompt/assemble'` waterfall.** `canvas:map` registers on `systemPrompt.context` rather than `systemPrompt.section`, preserving `systemMessageCount = 1` across the entire Session while refreshing `<canvas-map>` with hysteresis only when the workspace index version or top-3 PPR focus shifts materially.
- **Automatic PPR soft attention.** `src/attention.ts` harvests weighted `CanvasFocusSeed` signals from user prompts, active goals/todos, pinned nodes, hash-anchored notes, native `read`/`edit`/`write` calls, and compiler/runtime stack traces in `pwsh`/`bash`/`run_code` outputs without blocking native edits.
- **Epoch multi-resolution compaction.** When total live prompt tokens or working-set tokens cross `epochTriggerTokens`, one batch sweep coarsens cold code unfolds to L2/L1 summaries plus anchored notes and compacts stale `pwsh`/`bash` and `grep`/`glob` `tool/result` payloads via `compaction/prune` + `SurfaceOp.replace`.
- **Real-time disk and `pwsh` sync.** Successful edits, mutating shell commands, and `workspace/changes` events mark the workspace dirty and incrementally refresh `ctx.canvas` before the next model assembly.
- **Session-routed idle summaries.** When `refreshSummariesWhenIdle` is enabled, `agent/status` → `idle` runs background `ctx.canvas.refreshSummaries` using the provider's configured route or the Session's active LLM route.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasContextServiceImpl`, `'system-prompt/assemble'` waterfall, workspace sync, and Epoch compaction |
| [`src/attention.ts`](src/attention.ts) | Multi-source PPR seed harvester across prompts, goals/todos, native tools, and stack traces |
| [`src/projection.ts`](src/projection.ts) | `canvasView` Zod schema (`stateVersion: 3`) and `plugin:canvas/*` `SessionProjection` |
| [`src/scheduler.ts`](src/scheduler.ts) | PPR + LRU + graph-distance eviction planner and `<canvas-view>` / `<canvas-eviction>` formatters |
| [`src/guards.ts`](src/guards.ts) | Tool path extractors, mutating shell heuristics, and optional oversized `read`/`grep` rewriter |
| [`src/trajectory.ts`](src/trajectory.ts) | Lossless `CanvasTrajectory` extractor over committed `plugin:canvas/*` records |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared types and generated Cordis API reference.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — `CanvasService`, `CanvasContextService`, and `plugin:canvas/*` record declarations.
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.md) — model-facing `canvas_focus` and `canvas_note` tools.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

When `enableSystemMap` is true and the Session's workspace is indexed, the model receives the attention-ranked L0/L1 `<canvas-map>` context block via `systemPrompt.context`.

##### Code canvas system map

```markdown
<canvas-map blocks="2">
blk:auth [attn=0.62] — Authentication session verification helpers.
blk:billing [attn=0.38] — Billing invoice calculations.
</canvas-map>
```

#### Token effect

Bounded by the indexed workspace's block budget and delivered in the dynamic context message rather than mutating the static system message.

#### KV Cache effect

`systemPrompt.section` stays completely untouched (`systemMessageCount = 1`), and `<canvas-map>` applies hysteresis so minor internal edits do not churn the context prefix on every step.

### Tool results

#### What the model sees

Optional oversized `read` or `grep` outputs exceeding `rewriteThresholdTokens` (when configured > 0) are replaced by L2 module skeletons, while Epoch compaction replaces cold `canvas_focus`, `read`, `pwsh`/`bash`, and `grep`/`glob` `tool/result` payloads with coarser summaries and hash-anchored notes.

#### Token effect

Reclaims cold code and shell outputs in low-frequency Epoch batches (`epochTriggerTokens`, default `80000`) down to `evictLowWatermark`, preventing mid-turn context overflow.

#### KV Cache effect

Avoids high-frequency mid-history `SurfaceOp.replace` churn between Epoch sweeps so provider prefix caching stays intact across normal multi-step editing loops.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Single primary workspace per Session** — `canvas:map` and workspace sync resolve the Session's active `ctx.workingDirectory`; external sibling roots referenced by CMake or tsconfig imports are indexed through cross-root resolution under that primary workspace.
- **Payload compaction needs a carrier** — entries recorded without a `surfaceSeq` or `callId` (Host panel actions, direct service calls) update `canvasView` metadata and attention scores without replacing historical `tool/result` messages.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
