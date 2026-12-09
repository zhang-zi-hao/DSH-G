# Multi-resolution code canvas

Enable this optional bundle to mount the five-level multi-resolution code canvas (`L0` system map through `L4` on-demand disk source spans) across the Host and Web UI:

- **`@deepseek-ai/dsh-canvas-indexer`** — builds a workspace-isolated `node:sqlite` FTS5 graph across TypeScript/JavaScript, Python, Go, Rust, C/C++, and CMake with cross-package dependency resolution, Personalized PageRank scoring, and incremental `~stale` invalidation.
- **`@deepseek-ai/dsh-canvas-context`** — registers the `canvasView` Session projection over `plugin:canvas/*` records, `'system-prompt/assemble'` `<canvas-map>` context injection, automatic PPR seed harvesting, real-time `pwsh`/disk sync, and Epoch multi-resolution compaction.
- **`@deepseek-ai/dsh-tool-canvas`** — exposes `canvas_focus` and `canvas_note` plus the `canvas-navigation` skill to the model.
- **`@deepseek-ai/dsh-client-ui-canvas`** — adds the interactive semantic-zoom Sugiyama DAG right-sidebar panel with live attention heatmaps and bidirectional co-pilot steering.
