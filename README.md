# DeepSeek Harness

English | [中文](README.zh.md)

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Multi-Resolution Code Canvas (`dsh-canvas` / DSH-G)

This repository extends DeepSeek Harness with an experimental **Multi-Resolution Code Canvas** plugin stack (`packages/experimental/*canvas*`) designed for long-horizon codebase comprehension and cross-file editing under bounded context budgets.

### Architecture & Packages

| Package | Role | Key Capabilities |
|---|---|---|
| [`@deepseek-ai/dsh-canvas`](packages/experimental/canvas/README.md) | Service Definition | Branded `CanvasNodeId` / `CanvasHyperedgeId`, 5-level LOD (`sys:` → `blk:*` → `mod:*` → `sym:*` → `seg:*@k`), `canvas/snapshot` & `canvas/note` session events, `canvasView` projection contract, `CanvasTrajectory` types |
| [`@deepseek-ai/dsh-canvas-indexer`](packages/experimental/canvas-indexer/README.md) | Service Provider | 5 language families (**TypeScript/TSX/JS, Python, Go, Rust, C/C++**), deterministic `blk:*` partitioning, optional `ctx.lsp` call enrichment, `node:sqlite` WAL + FTS5 incremental diff store under `$DSH_HOME/cache/canvas/`, Merkle `subtreeHash` / `~stale` propagation, bottom-up L1→L0 LLM summary refresh |
| [`@deepseek-ai/dsh-canvas-context`](packages/experimental/canvas-context/README.md) | Runtime Policy Engine | Prefix-stable `<canvas-map>` (`interpolate: false`), `SurfaceOp.replace` + `compaction/prune` shadow-price recycling, low-frequency batch eviction (`evictCooldownSteps: 6`, `90% → 50%` hysteresis) to preserve provider KV cache, L4 edit guard with windowed `read` coverage, Native + PTC (`tools/ptc-dispatch-log`) oversized output rewriting |
| [`@deepseek-ai/dsh-tool-canvas`](packages/experimental/tool-canvas/README.md) | Model Tools & Skill | 5 orthogonal tools (`canvas_search`, `canvas_unfold`, `canvas_fold`, `canvas_trace`, `canvas_view`) with pure Host presenters + bundled `canvas-navigation` Skill |
| [`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.md) | Web Sidebar Panel | Host Typert Remote (`ctx.canvasPanel`) + right-sidebar `code-canvas` tab with live `canvasView` projection subscription, L0/L1 SVG block topology, unfold/fold/pin/note controls, and 8-locale UI copy |
| [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.md) | Opt-in Bundle | One-click experimental bundle (`cordis.patch.yml`) composing all 4 runtime & UI plugins with zero coupling to default profiles |

### Quick Start with Code Canvas

```sh
pnpm install
pnpm run build

# Launch Web UI with the interactive Code Canvas sidebar panel
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml

# Run a headless task with Multi-Resolution Code Canvas enabled
pnpm dsh --profile headless --patch packages/experimental/canvas-bundle/cordis.patch.yml "Audit and refactor the target module"
```

### Benchmark Highlights (`workbuddy-ai/deepseek-v4.1-flash-sg`)

- **Medium workspace (`bench-indexer`, 9 TS files / 213 KB)**: Canvas 12K reduced peak context from **89,975 → 41,628 tokens (-53.7%)**, cumulative uncached input from **142,031 → 33,745 tokens (-76.2%)**, and total tokens by **-31.3%** while completing all edits & audits ([ab-report.md](docx/canvas-bench/ab-report.md)).
- **Large monorepo slice (`dsh-large`, 47 packages / 282 TS files / 55,431 lines / ~609K raw tokens)**: Full **A–E ablation** completed 5/5 tasks; tight-budget Canvas (E) capped peak context at **51,421 tokens (-49.9% vs C, -30.0% vs A)** across 90 steps (98 live prunes, 64.6K tokens reclaimed). Enabling **low-frequency batch eviction + 6-step cooldown** on Variant D cut cumulative total tokens by **-27.9% (2.07M → 1.49M)**, uncached input by **-21.7%**, steps by **-20.8% (48 → 38)**, and peak context to **60,602 tokens** ([large-ae-report.md](docx/canvas-bench/large-ae-report.md)).
- **Engineering quality**: All 6 canvas packages pass **45/45 tests at 100% Stmts / Branch / Funcs / Lines** V8 coverage, `oxlint` (0 warnings / 0 errors), and full 10-gate `pnpm run build`. See [docs/subsystems/canvas.md](docs/subsystems/canvas.md).

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
