---
description: "Model-facing multi-resolution code canvas search, unfold, and trace tools over ctx.canvas."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-canvas

English | [中文](README.zh.md)

## Summary

Expose `ctx.canvas` and optional `ctx.canvasContext` to the model through five orthogonal navigation and view-management tools—`canvas_search`, `canvas_unfold`, `canvas_trace`, `canvas_fold`, and `canvas_view`—plus a fixed system-prompt guidance section. `@deepseek-ai/dsh-tool-canvas` lets an agent locate blocks, modules, and symbols without dumping entire files into context, inspect cross-block `boundary` contracts or `L3` control-flow outlines, drill down to numbered `L4` source windows on demand, follow edges across modules, fold finished spans back to coarser summaries, and inspect or pin the active working set.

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
| `defaultWorkspaceRoot` | — | Fallback workspace path when invoked outside an Agent session without `ctx.workingDirectory` |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-canvas) lists every accepted configuration field.

### Tools and UI cards

| Tool | Model output and UI presentation |
|---|---|
| `canvas_search` | Ranked `blk:*`, `mod:*`, `sym:*`, and `seg:*` hits with reasons and one-line previews; generic search card |
| `canvas_unfold` | `block`, `boundary` (ILM), `module` (L2 skeleton), `symbol` (L3 outline), or `source` (L4 numbered disk lines, rendered as a syntax-highlighted `read` card in Host UIs); oversized unwindowed `source` calls return segment guidance |
| `canvas_trace` | 1–3 hop read-only traversal over `calls`, `imports`, `inherits`, `dataflow`, `tests`, or `hyper` edges; generic trace summary card |
| `canvas_fold` | Collapses an opened node to a coarser level or back to the system map via `ctx.canvasContext`, reclaiming working-set tokens and optionally recording a durable note; generic fold card |
| `canvas_view` | Inspects opened nodes, focus, notes, and budget utilization, pins or unpins nodes against eviction, or records a note via `ctx.canvasContext`; generic view card |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Each tool resolves the active workspace directory from `ctx.workingDirectory.get(exec.agent.session)`, validates model arguments (`ToolArgsError` on blank strings or out-of-range windows/hops), builds an explicit spec via `ctx.canvas.resolve*`, and executes with `exec.signal`. All Host card presenters in `src/presentation.ts` are pure functions of tool arguments and persisted `presentationMeta`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry (`name`, `inject`, `Config`, `apply`) |
| [`src/tools.ts`](src/tools.ts) | Tool schemas, argument validation, `ctx.canvas` calls, and model-facing formatters |
| [`src/presentation.ts`](src/presentation.ts) | Pure `presentCall` / `presentResult` Host cards and `presentationMeta` projectors |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-canvas) — exact schemas exposed to the model.
- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — `ctx.canvas` types and service reference.
- [`@deepseek-ai/dsh-canvas`](../canvas/README.md) — abstract capability seam.
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.md) — multi-language SQLite graph provider.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The model receives one fixed multi-resolution navigation guidance section (`interpolate: false`).

##### Code canvas navigation guidance

```markdown
Use canvas_search to locate blocks, modules, or symbols by identifier, path, or keywords without dumping full files. Use canvas_unfold to inspect a block boundary (to: "boundary"), module skeleton (to: "module"), symbol control-flow outline (to: "symbol"), or exact numbered source lines (to: "source" with lines: [start, end]). Summaries and outlines guide navigation only; always unfold target lines to "source" before asserting exact implementation details or editing code, and use canvas_trace to follow call, import, inheritance, or shared-state edges across modules. Use canvas_fold to collapse finished nodes back to coarser summaries (optionally leaving a durable note) and canvas_view to inspect the working set, pin critical nodes, or record investigation notes.
```

#### Token effect

One fixed concise guidance paragraph is included on every request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin remains mounted.

### Tool schemas

#### What the model sees

The model sees the generated [`canvas_search`, `canvas_unfold`, `canvas_trace`, `canvas_fold`, and `canvas_view` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-canvas).

#### Token effect

Five fixed canvas tool schemas are included on every request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions remain unchanged.

### Tool results

#### What the model sees

Each successful call appends one plain-text block containing ranked node previews, rendered block/module/symbol/source representations, or multi-hop neighbor summaries. Unwindowed `source` unfolds exceeding the provider's `maxSourceTokens` budget return a compact outline plus `seg:*@k` segment suggestions instead of raw source.

#### Token effect

Results are data-dependent and bounded by provider search-hit, trace-neighbor, and single-unfold `maxSourceTokens` caps; they remain in logged tool history until pruned or compacted.

#### KV Cache effect

Append-only tool results follow the reusable request prefix and do not invalidate earlier cached tokens.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **`canvas_fold` and `canvas_view` require `ctx.canvasContext`** — when `@deepseek-ai/dsh-canvas-context` is not mounted or a call runs outside an Agent Session, `canvas_fold` and `canvas_view` fail explicitly with `ToolContextUnavailableError`, while `canvas_search`, `canvas_unfold`, and `canvas_trace` continue to work directly against `ctx.canvas`.
- **Host-only specialized read cards** — `presentResult` upgrades `L4` source unfolds to `card: 'read'` for Host consumers, while Web Client conversation rows use the generic tool card until the Client canvas plugin registers a keyed view.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
