# DeepSeek Harness

English | [中文](README.zh.md)

DeepSeek Harness (`dsh`) is an open-source, all-plugin agent harness developed by [DeepSeek AI](https://deepseek.com) on top of [Cordis](https://github.com/cordiverse/cordis) ([_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)).

This repository extends `dsh` with the **Multi-Resolution Code Canvas (`dsh-canvas` / DSH-G)** plugin stack (`packages/experimental/*canvas*`), replacing flat sliding-window transcripts with a hierarchical code graph (`L0`–`L4`), Personalized PageRank soft attention, KV-cache-preserving Epoch coarsening, deterministic post-edit verification, counterfactual policy replay, and bidirectional human co-pilot steering.

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Benchmarks

### End-to-end coding evaluations

Evaluated on identical repository snapshots and grading suites (`vitest` assertions) under `deepseek-v4.1-flash-sg`, comparing native `dsh` against `dsh` with [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.md):

| Benchmark | Metric | Native `dsh` | `dsh` + Code Canvas | Delta |
| --- | --- | ---: | ---: | ---: |
| 47-package cross-package refactor & audit (282 TS files) | Objective assertions | 7/7 | 7/7 | — |
| 47-package cross-package refactor & audit | Steps / Wall time | 29 / 140.97 s | **21 / 64.32 s** | **-27.6% / -54.4%** |
| 47-package cross-package refactor & audit | Uncached input / Total tokens | 115.8K / 2.20M | **67.4K / 1.14M** | **-41.8% / -48.0%** |
| 402-package 5-round evolution (`>80K` context, 7,267 files) | Hidden `vitest` assertions | 24/25 (96%) | **25/25 (100%)** | **+4.0 pt** |
| 402-package 5-round evolution | Peak context window | 505.1K | **320.4K** | **-36.6%** |
| 402-package 5-round evolution | Total tokens / Wall time | 86.59M / 47.5 m | **59.13M / 43.5 m** | **-31.7% / -8.4%** |
| 402-package 5-round evolution | Round 5 cross-subsystem latency | 842.3 s | **618.2 s** | **-26.6%** |

### Hot-kernel & offline cache gates

Measured locally on Node.js (`win32`, `warmup=10`, `iterations=60`) via [`bench-hotkernels.mjs`](docx/canvas-bench/bench-hotkernels.mjs) and [`benchmark-prompt-cache.ts`](docx/canvas-bench/benchmark-prompt-cache.ts):

| Suite / Kernel | What it measures | Result |
| --- | --- | --- |
| `ppr` (`computeAttention`) | CSR `Float64Array` Personalized PageRank spreading activation | **0.12 ms** median |
| `codingChecks` | Prompt command extraction & post-edit receipt invalidation | **0.09 ms** median |
| `trajectory` | Incremental `CanvasTrajectory` accumulation | **0.13 ms** median |
| `replayOptimizer` | Counterfactual Epoch policy replay & zero-regression verdict | **0.22 ms** median |
| `enforceBudget` | KV-cache-amortized Epoch coarsening planner | **0.30 ms** median |
| `layout` | Dense typed-array Sugiyama DAG barycenter layout | **0.30 ms** median |
| `projectChecks` | Zero-subprocess workspace manifest & lockfile check discovery | **0.35 ms** median |
| Prompt cache gate (offline) | Foreground follow-up hit rate vs background summary hit rate | **94.8%** vs **8.6%** (5/5 invariants) |

## How it works

- **Multi-resolution code graph (`L0`–`L4`) and static `project_checks`**: Indexes TypeScript/TSX/JS, Python, Go, Rust, C/C++, and `CMakeLists.txt` into a hierarchical graph (`sys:` → `blk:*` → `mod:*` → `sym:*` → `seg:*@k`) stored in `node:sqlite` WAL + FTS5. Static manifest inspection discovers test/build commands and lockfile conflicts with zero subprocesses and attaches verified `checks` directly to `L1` block contracts.
- **Query-conditioned PPR soft attention**: Automatically harvests seeds from user prompts, goals/todos, native `read`/`edit`/`write` calls, and shell stack traces, computing continuous graph attention $a_t(v) \in [0, 1]$ without blocking native editing workflows. [`canvas_focus`](packages/experimental/tool-canvas/README.md) assembles an `L4`→`L1` frustum slice in one call.
- **KV-cache-preserving Epoch coarsening**: Keeps static `systemPrompt.section` byte-identical (`systemMessageCount = 1`), routes dynamic `<canvas-map>` through `systemPrompt.context` with hysteresis, scales `epochTriggerTokens` adaptively to model context windows (128K/256K vs 1M), and uses `selectAmortizedSurfaceCut` to coarsen cold `L4` source to `L2`/`L1` skeletons only when net savings amortize suffix recomputation.
- **Hash-anchored memory and Merkle `~stale` tracking**: [`canvas_note`](packages/experimental/tool-canvas/README.md) anchors architectural invariants to node `subtreeHash` values so they survive long-horizon compaction; any underlying file edit flips `stale: true` instead of silently serving outdated summaries.
- **Deterministic post-edit verification and evidence-gated recovery**: Extracts explicitly requested verification commands (excluding negative, example, or metacharacter clauses) and invalidates prior passing shell receipts whenever a subsequent edit or non-readonly shell command runs. Cross-task edit recovery tracks typed-only outcomes (`missing_anchor` / `ambiguous_anchor`), activates advice only after independent controlled wins, and auto-retires on counterexamples.
- **Offline counterfactual replay and training flywheel**: Incrementally exports `CanvasTrajectory` and replays candidate Epoch policies against recorded logs (`session.v4.jsonl.zstd` or JSONL), promoting a candidate only with zero historical regressions.
- **Small-model (`<70B`) harness profile and dual-clock watchdog**: Automatically detects compact/local models (`modelProfile: 'auto' | 'small' | 'standard'`), deterministically strips verbose prose from model-facing JSON schemas while keeping full host validation, tightens focus budgets, and guards background summary refreshes with a semantic JSON progress watchdog that ignores gateway keepalive whitespace.
- **Interactive Web Code Canvas**: [`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.md) renders a semantic-zoom Sugiyama DAG with live attention heatmaps, `~stale` and `checks` badges, and race-free bidirectional human co-pilot steering (`Focus` / `Pin` / `Fold` / `Note`) across 8 locales.

## Architecture & Packages

| Package | Role | Key Capabilities |
| --- | --- | --- |
| [`@deepseek-ai/dsh-canvas`](packages/experimental/canvas/README.md) | Service Definition | Branded `CanvasNodeId` / `CanvasHyperedgeId`, 5-level LOD, `CanvasProjectCheck` on `CanvasBlockContract`, zero-core-intrusion `plugin:canvas/*` records, `canvasView` projection, `CanvasTrajectory` types |
| [`@deepseek-ai/dsh-canvas-indexer`](packages/experimental/canvas-indexer/README.md) | Service Provider | 5 language families + `CMakeLists.txt`, cross-package & cross-root resolution, weighted modularity clustering, zero-subprocess `project-checks`, CSR `Float64Array` PPR, `node:sqlite` WAL + FTS5, session-routed L1→L0 summaries |
| [`@deepseek-ai/dsh-canvas-context`](packages/experimental/canvas-context/README.md) | Runtime Policy Engine | `<canvas-map>` hysteresis injection, PPR seed harvesting, adaptive Epoch compaction, `coding-checks` post-edit invalidation, `replay-optimizer`, typed-only `recovery-rules`, `<70B` `model-profile`, `progress-watchdog` |
| [`@deepseek-ai/dsh-tool-canvas`](packages/experimental/tool-canvas/README.md) | Model Tools & Skill | `canvas_focus` and `canvas_note` primitives with small-model schema compaction, pure Host presenters, and bundled `canvas-navigation` Skill |
| [`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.md) | Web Sidebar Panel | Host Typert Remote (`ctx.canvasPanel`), dense typed-array Sugiyama DAG, semantic-zoom drill-down, live PPR heatmap, `checks`/`~stale` badges, bidirectional co-pilot steering across 8 locales |
| [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.md) | Opt-in Bundle | Single `cordis.patch.yml` composing all runtime and UI canvas plugins with zero coupling to default profiles |

Subsystem reference: [docs/subsystems/canvas.md](docs/subsystems/canvas.md).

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

To run from a repository checkout (with or without Code Canvas):

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build

# Standard Web UI
pnpm dsh web

# Web UI with the interactive Code Canvas sidebar panel
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml

# Headless task with Multi-Resolution Code Canvas enabled
pnpm dsh --profile headless --patch packages/experimental/canvas-bundle/cordis.patch.yml "Audit and refactor the target module"
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Verification and benchmarks

All five active experimental canvas packages enforce 100% per-file V8 statement, branch, function, and line coverage, `oxlint`, strict TypeScript, zero `jscpd` clones, and bilingual documentation checks:

```sh
# Unit tests with 100% per-file V8 coverage across all canvas packages
pnpm vitest run --coverage packages/experimental/canvas packages/experimental/canvas-indexer packages/experimental/canvas-context packages/experimental/tool-canvas packages/experimental/client-ui-canvas

# Build, lint, and clone detection
pnpm run build
pnpm run lint
pnpm run duplication

# Offline KV-cache regression gate (no API key required)
node --import tsx/esm docx/canvas-bench/benchmark-prompt-cache.ts

# Offline counterfactual Epoch policy replay (synthetic corpus or --input <file.zstd|jsonl>)
node --import tsx/esm docx/canvas-bench/run-counterfactual-replay.ts

# Hot-kernel microbenchmarks
node docx/canvas-bench/bench-hotkernels.mjs
```

## Persistence and boundaries

- **Zero core session intrusion**: Canvas snapshots and notes are stored as `plugin:canvas/*` records projected into `canvasView`, keeping default `dsh` sessions and profiles decoupled.
- **Workspace confinement**: Source reads, incremental path updates, and static `project_checks` resolve canonical `realpath` targets through `isPathOutsideRoot` to reject symlink and parent-directory escapes outside the workspace root while preserving valid in-workspace dotfiles.
- **Source plane vs artifact plane**: Static checks and unit tests resolve workspace imports to `src/`; built runtime and CLI launches consume `lib/` produced by `pnpm run build`.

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
