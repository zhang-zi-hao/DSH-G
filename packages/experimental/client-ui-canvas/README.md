---
description: "Interactive multi-resolution code canvas right-sidebar panel and Host Typert Remote (ctx.canvasPanel)."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-canvas

English | [中文](README.zh.md)

## Summary

Provide a human-agent shared multi-resolution code canvas panel in the Web right sidebar (`ctx.sidebarRightTabs`) backed by a Host Typert Remote (`ctx.canvasPanel`). `@deepseek-ai/dsh-client-ui-canvas` renders the Session's L0/L1 block topology SVG, highlights active focus and opened detail levels, exposes one-click unfold, fold, pin/unpin, refresh, and fullscreen actions, and lets collaborators add durable `canvas/note` annotations using locale-owned copy across all eight shipped languages.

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

- **Host Typert Remote (`src/index.ts`).** `CanvasPanelController` exposes `@Remote()` methods (`getSnapshot`, `inspectNode`, `unfoldNode`, `foldNode`, `setPinned`, `addNote`, `refreshIndex`) scoped to each Session's `ctx.workingDirectory`, delegating mutations to `ctx.canvas` and `ctx.canvasContext`.
- **Browser right-sidebar tab (`src/client/`).** Registers `code-canvas` on `ctx.sidebarRightTabs`, mounts `CanvasTab` into `sidebar.right.pane.tab`, and owns 8-language dictionaries under `canvasPanel`.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasPanelController` Host Typert Remote (`ctx.canvasPanel`) |
| [`src/types.ts`](src/types.ts) | Shared Host/Client wire snapshot and node detail types |
| [`src/client/index.ts`](src/client/index.ts) | Browser entry wiring the generated Remote contribution and UI mount |
| [`src/client/mount.tsx`](src/client/mount.tsx) | Locale, `sidebarRightTabs`, and slot registration |
| [`src/client/CanvasTab.tsx`](src/client/CanvasTab.tsx) | Interactive block topology SVG, working-set list, node inspector, and note composer |
| [`src/client/locales.ts`](src/client/locales.ts) | Typed 8-language copy dictionaries (`canvasPanel`) |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared types and generated Cordis API.
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.md) — runtime projection, soft scheduler, and trajectory exporter.
- [`@deepseek-ai/dsh-canvas-bundle`](../canvas-bundle/README.md) — optional one-click experimental bundle.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `ctx.canvasContext` when a human collaborator unfolds, folds, pins, or annotates a node in the panel and appends `canvas/snapshot` or `canvas/note` events to the Session.

#### KV Cache effect

No direct invalidation; any model-visible changes pass through `ctx.canvasContext`.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Pull-based snapshot refresh** — the panel refreshes on open and after every user action; automatic live push streams for background agent unfolds are deferred until the panel subscribes to a dedicated `canvasView` stream.
- **L0/L1 topology focus in SVG** — the embedded SVG renders L1 block cards and inter-block dependencies, while symbol/source detail renders in the inspector pane below.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
