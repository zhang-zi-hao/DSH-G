---
description: "Interactive multi-resolution code canvas right-sidebar panel and Host Typert Remote (ctx.canvasPanel)."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-canvas

English | [中文](README.zh.md)

## Summary

Provide a human-agent shared multi-resolution code canvas panel in the Web right sidebar (`ctx.sidebarRightTabs`) backed by a Host Typert Remote (`ctx.canvasPanel`). `@deepseek-ai/dsh-client-ui-canvas` renders a hierarchical directed weighted Sugiyama DAG with pan/zoom and semantic-zoom drill-down (`sys:` ⇄ `blk:*` ⇄ `mod:*` ⇄ `sym:*`), overlays real-time Personalized PageRank attention heatmaps and `~stale`/`Pinned`/`Focus` badges, and drives race-free bidirectional human co-pilot steering (`agent.inject` and `agent.runMaintenance`) across all eight shipped locales.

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

Mount `@deepseek-ai/dsh-client-ui-canvas` via `@deepseek-ai/dsh-canvas-bundle` or alongside `@deepseek-ai/dsh-canvas-indexer` and `@deepseek-ai/dsh-canvas-context`.

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: canvas-context
  name: '@deepseek-ai/dsh-canvas-context'
- id: client-ui-canvas
  name: '@deepseek-ai/dsh-client-ui-canvas'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

- **Host Typert Remote (`src/index.ts`).** `CanvasPanelController` exposes `@Remote()` methods (`getSnapshot`, `inspectNode`, `focusNode`, `unfoldNode`, `foldNode`, `setPinned`, `addNote`, `refreshIndex`) scoped to each Session's `ctx.workingDirectory`, injecting human steering notices via `agent.inject` and coordinating `foldNode` through `agent.runMaintenance` when idle or `logicalOnly: true` while running.
- **Browser right-sidebar tab (`src/client/`).** Registers `code-canvas` on `ctx.sidebarRightTabs`, computes Sugiyama hierarchical DAG layers and edge routing in `src/client/layout.ts`, subscribes live to `useProjection('canvasView')`, and owns 8-language dictionaries under `canvasPanel`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasPanelController` Host Typert Remote (`ctx.canvasPanel`) and co-pilot steering |
| [`src/types.ts`](src/types.ts) | Shared Host/Client wire snapshot, hierarchical DAG, and node detail types |
| [`src/client/layout.ts`](src/client/layout.ts) | Deterministic Sugiyama hierarchical DAG rank assignment and weighted edge layout |
| [`src/client/index.ts`](src/client/index.ts) | Browser entry wiring the generated Remote contribution and UI mount |
| [`src/client/mount.tsx`](src/client/mount.tsx) | Locale, `sidebarRightTabs`, and slot registration |
| [`src/client/CanvasTab.tsx`](src/client/CanvasTab.tsx) | Pan/zoom Sugiyama DAG viewport, breadcrumbs, PPR heatmap, inspector, and note composer |
| [`src/client/locales.ts`](src/client/locales.ts) | Typed 8-language copy dictionaries (`canvasPanel`) |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared types and generated Cordis API.
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.md) — runtime projection, PPR attention, and Epoch compactor.
- [`@deepseek-ai/dsh-canvas-bundle`](../canvas-bundle/README.md) — optional one-click experimental bundle.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `ctx.canvasContext` and `agent.inject` when a human collaborator focuses, unfolds, folds, pins, or annotates a node in the panel, appending `plugin:canvas/snapshot` or `plugin:canvas/note` records and queuing a `<canvas-human-steering>` message for the next model turn.

#### KV Cache effect

Human focus, pin, and note actions append steering messages at the tail without mutating historical surface prefixes; idle `foldNode` compactions run exclusively inside `agent.runMaintenance`.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Scoped DAG node cap** — each `getSnapshot(session, scopeNodeId)` viewport renders up to 80 child nodes at the active scope level to keep SVG interaction responsive on large monorepos; drill into a container node to inspect deeper subtrees.
- **Logical-only fold while running** — folding a node while the Agent is actively executing updates `canvasView` and queues a steering notice immediately, deferring `SurfaceOp.replace` payload pruning until the next idle or Epoch boundary.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
