# Multi-resolution code canvas

Enable this optional bundle to mount the five-level multi-resolution code canvas (`L0` system map through `L4` on-demand disk source spans) across the Host and Web UI:

- **`@deepseek-ai/dsh-canvas-indexer`** — builds a workspace-isolated `node:sqlite` FTS5 graph across TypeScript/JavaScript, Python, Go, Rust, and C/C++ with incremental `~stale` invalidation.
- **`@deepseek-ai/dsh-canvas-context`** — registers the `canvasView` Session projection, prefix-stable `canvas:map` system prompt section, soft budget scheduler, L4 edit guard, oversized `read`/`grep` rewriter, and `CanvasTrajectory` exporter.
- **`@deepseek-ai/dsh-tool-canvas`** — exposes `canvas_search`, `canvas_unfold`, `canvas_trace`, `canvas_fold`, and `canvas_view` to the model.
- **`@deepseek-ai/dsh-client-ui-canvas`** — adds the interactive right-sidebar code canvas panel for human-agent shared navigation, pinning, and durable notes.
