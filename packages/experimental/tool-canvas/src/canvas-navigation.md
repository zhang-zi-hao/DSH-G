---
name: canvas-navigation
description: Multi-resolution code canvas navigation workflow for large-codebase comprehension and cross-file edits. Use when exploring multiple files, auditing architecture, or editing indexed source files with canvas_* tools active.
---

# Multi-Resolution Code Canvas Navigation

Follow this zoom-in / edit / fold-back workflow whenever the `<canvas-map>` and `canvas_*` tools are active:

## 1. Orient from `<canvas-map>` (L0/L1) First
- Read `<canvas-map>` in the system prompt before issuing any search or file read.
- Identify the relevant `blk:*` blocks and their `deps:` edges instead of running broad `glob` or `read` calls.

## 2. Locate with `canvas_search` and `canvas_trace` (Not Broad `grep`/`read`)
- Use `canvas_search(query)` to find exact `mod:*` / `sym:*` node IDs and line ranges without dumping file bodies.
- Use `canvas_trace(node, edge: "calls" | "imports" | "inherits" | "hyper", depth: 1..2)` to trace cross-module relationships instead of opening intermediate files.
- Prefer `canvas_unfold(node, to: "module")` (L2 skeleton) or `canvas_unfold(node, to: "symbol")` (L3 control-flow outline) when auditing structure, exports, or call-site patterns across multiple files.

## 3. Unfold Targeted L4 Source Before Asserting or Editing
- Summaries and skeletons guide navigation only; always call `canvas_unfold(node, to: "source", lines: [start, end])` for the exact lines you need to verify or edit.
- For large files or functions, unfold only the target symbol or a tight `lines: [start, end]` window (or `seg:*@k` segments) rather than full-file `read`.
- When batching reads across independent files, call multiple targeted `canvas_unfold` calls in parallel in one step to keep total step count low.

## 4. Fold Back with Durable Notes (`canvas_fold`)
- As soon as you finish inspecting or editing a module/symbol and no longer need its raw source lines in working context, call `canvas_fold(node, note: "<concise factual finding or edit summary>")`.
- Folding immediately replaces the old `tool/result` source payload in model context with a compact stub plus your durable `note`, keeping context small and KV-cache-friendly while preserving every verified fact.
- Use `canvas_view(action: "pin", node)` only for the 1–2 central files you will edit repeatedly across several steps.
