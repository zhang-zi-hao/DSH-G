---
description: "Model-facing multi-resolution code canvas focus and note primitives over ctx.canvas and ctx.canvasContext."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-canvas

English | [中文](README.zh.md)

## Summary

Expose `ctx.canvas` and optional `ctx.canvasContext` to the model through two high-level primitives—`canvas_focus` and `canvas_note`—plus a static system-prompt guidance section and bundled `canvas-navigation` skill. `@deepseek-ai/dsh-tool-canvas` lets an agent assemble a query-conditioned multi-resolution working slice (focal `L4` source spans plus connected `L3`/`L2`/`L1` outlines and contracts via Personalized PageRank) in one step, and anchor verified architectural invariants or pin critical nodes so they survive Epoch compaction.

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

Mount `@deepseek-ai/dsh-tool-canvas` alongside `@deepseek-ai/dsh-canvas-indexer` (or another `ctx.canvas` provider), `ctx.workingDirectory`, `ctx.tools`, and `ctx.systemPrompt`.

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `timeoutMs` | `30000` | Cooperative deadline in milliseconds attached to each canvas tool call |
| `defaultBudgetTokens` | `3200` | Default token budget allocated per `canvas_focus` working slice |
| `maxFocusLevel` | `"source"` | Finest resolution level (`block`, `boundary`, `module`, `symbol`, or `source`) returned by `canvas_focus` |
| `defaultWorkspaceRoot` | — | Fallback workspace path when invoked outside an Agent session without `ctx.workingDirectory` |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-canvas) lists every accepted configuration field.

### Tools and UI cards

| Tool | Model output and UI presentation |
|---|---|
| `canvas_focus` | Query-conditioned Personalized PageRank slice combining focal `L4` numbered source lines with connected `L3` symbol outlines, `L2` module skeletons, and `L1` block contracts within `budgetTokens`; syntax-highlighted `read` card when a focal source file is present |
| `canvas_note` | Hash-anchored durable architectural note (`plugin:canvas/note`) and optional node pin/unpin against Epoch compaction via `ctx.canvasContext`; generic note card |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Each tool resolves the active workspace directory from `ctx.workingDirectory.get(exec.agent.session)`, validates model arguments (`ToolArgsError` on blank queries/targets or empty notes without a pin change), builds an explicit `CanvasFocusSpec` via `ctx.canvas.resolveFocus`, and executes cooperatively with `exec.signal`. All Host card presenters in `src/presentation.ts` are pure functions of tool arguments and persisted `presentationMeta`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry (`name`, `inject`, `Config`, `apply`) |
| [`src/tools.ts`](src/tools.ts) | `canvas_focus` and `canvas_note` schemas, validation, and model-facing formatters |
| [`src/presentation.ts`](src/presentation.ts) | Pure `presentCall` / `presentResult` Host cards and `presentationMeta` projectors |
| [`src/skill.ts`](src/skill.ts) | Optional `canvas-navigation` skill registration when `ctx.skills` is mounted |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-canvas) — exact schemas exposed to the model.
- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — `ctx.canvas` types and service reference.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — abstract capability seam.
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.md) — multi-language SQLite graph and PPR provider.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The model receives one fixed multi-resolution navigation guidance section (`interpolate: false`).

##### Code canvas navigation guidance

```markdown
Orient from `<canvas-map>` first to identify relevant `blk:*` blocks and dependency edges before issuing broad file searches. For cross-file exploration, symbol tracing, or unfamiliar subsystems, call `canvas_focus` to retrieve focal L4 source lines together with connected L3/L2/L1 structural context in one step; batch independent `canvas_focus` queries in parallel when spanning multiple areas. Use `read` (with `offset`/`limit` on large files), `grep`, `edit`, and shell tools directly whenever you already know the target path or command. Always inspect target L4 source lines (via `canvas_focus` or `read`) before asserting exact implementation details, and call `canvas_note` to anchor verified cross-module invariants so they survive context compaction.
```

#### Token effect

One fixed concise guidance paragraph is included on every request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin remains mounted.

### Tool schemas

#### What the model sees

The model sees the generated [`canvas_focus` and `canvas_note` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-canvas).

#### Token effect

Two fixed canvas tool schemas are included on every request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions remain unchanged.

### Tool results

#### What the model sees

`canvas_focus` appends one `<canvas-focus ...>` working slice graded by Personalized PageRank attention from focal `L4` source down to connected `L1` contracts; `canvas_note` appends a concise confirmation of recorded notes and pin transitions.

#### Token effect

Each `canvas_focus` slice is bounded by `budgetTokens` (default `3200`) and provider caps, staying in logged history until Epoch compaction coarsens cold slices.

#### KV Cache effect

Append-only tool results follow the reusable request prefix and do not invalidate earlier cached tokens.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **`canvas_note` requires `ctx.canvasContext`** — when `@deepseek-ai/dsh-canvas-context` is not mounted or a call runs outside an Agent Session, `canvas_note` fails explicitly with `ToolContextUnavailableError`, while `canvas_focus` continues to execute directly against `ctx.canvas`.
- **Host-only specialized read cards** — `presentFocusResult` upgrades single-file focal `L4` slices to `card: 'read'` for Host consumers, while Web Client conversation rows use the generic tool card alongside the interactive right-sidebar canvas tab.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
