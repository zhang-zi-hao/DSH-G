---
description: "Opt-in experimental multi-resolution code canvas bundle composing the SQLite indexer, runtime context controller, five navigation tools, and interactive Web sidebar panel."
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-bundle

English | [中文](README.zh.md)

## Summary

Compose the complete experimental multi-resolution code canvas stack—`@deepseek-ai/dsh-canvas-indexer`, `@deepseek-ai/dsh-canvas-context`, `@deepseek-ai/dsh-tool-canvas`, and `@deepseek-ai/dsh-client-ui-canvas`—into one opt-in `cordis.patch.yml` bundle. Enable `@deepseek-ai/dsh-canvas-bundle` through a `--patch` overlay or the Web Plugins manager without altering default product profiles.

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

Pass the bundle patch explicitly to `dsh`, or enable it in the experimental Plugins list:

```sh
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`cordis.patch.yml` inserts four plugins (`canvas-indexer`, `canvas-context`, `tool-canvas`, and `client-ui-canvas`) without owning any runtime service or state of its own.

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | Declarative Cordis patch inserting the four canvas plugins |
| [`src/index.ts`](src/index.ts) | Empty library marker satisfying workspace build checks |
| [`icon.svg`](icon.svg) | Bundle icon for plugin catalog surfaces |
| [`docs/DETAIL.md`](docs/DETAIL.md) | Extended feature summary shown in plugin details |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Code canvas subsystem](../../../docs/subsystems/canvas.md) — shared types and generated Cordis API.
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.md) — runtime projection, soft budget scheduling, and L4 edit guard.
- [`@deepseek-ai/dsh-client-ui-canvas`](../client-ui-canvas/README.md) — interactive Web right-sidebar panel.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `@deepseek-ai/dsh-canvas-context` (system map, L4 edit guard, output rewriter, and surface compaction) and `@deepseek-ai/dsh-tool-canvas` (five canvas tool schemas and prompt guidance).

#### KV Cache effect

No direct invalidation; the composed plugins own prompt prefix stability and surface replacement behavior.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Opt-in experimental composition** — `@deepseek-ai/dsh-canvas-bundle` is excluded from default product profiles and requires explicit selection via `--patch` or the Plugins page.
- **No bundled LLM summary route** — bottom-up LLM summary refresh in `canvas-indexer` remains inactive until `summaryProvider` and `summaryModel` are explicitly configured.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
