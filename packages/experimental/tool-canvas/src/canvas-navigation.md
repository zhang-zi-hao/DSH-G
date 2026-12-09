---
name: canvas-navigation
description: Multi-resolution code canvas navigation workflow for large-codebase comprehension and cross-file edits. Use when exploring multiple files, auditing architecture, or editing indexed source files with canvas_focus and canvas_note active.
---

# Multi-Resolution Code Canvas Navigation

Follow this orient / focus / verify / anchor workflow whenever `<canvas-map>`, `canvas_focus`, and `canvas_note` are active:

## 1. Orient from `<canvas-map>` First
- Inspect `<canvas-map>` in the runtime context before running broad directory listings or blind text searches.
- Use ranked `blk:*` blocks, attention scores, and `deps:` edges to identify the owning subsystem and upstream/downstream neighbors.

## 2. Assemble Slices in One Step with `canvas_focus`
- Call `canvas_focus(query)` with a symbol name, relative path, stack-trace diagnostic, or node ID (`blk:*`, `mod:*`, `sym:*`) to retrieve focal L4 source lines together with connected L3/L2/L1 neighbor signatures in a single step.
- Batch independent `canvas_focus` calls in parallel when tracing across distinct subsystems.
- Narrow to a known line range with `lines: [startLine, endLine]` or adjust `hops` (`1`–`3`) when auditing deep dependency chains.

## 3. Combine Naturally with Native `read`, `grep`, `edit`, and Shell Tools
- Use `read` (with `offset`/`limit` on large files), `grep`, `edit`, and shell tools directly whenever you already know the exact file path, literal pattern, or verification command.
- Summaries and skeletons guide navigation only; always inspect exact L4 source lines via `canvas_focus` or `read` before asserting implementation details or making edits.

## 4. Anchor Verified Invariants with `canvas_note`
- Call `canvas_note(text, node?, pin?)` to record verified cross-module contracts, subtle invariants, or root-cause findings anchored to a node's AST hash.
- Set `pin: true` only on the 1–2 central nodes you will revisit across a long multi-step investigation so Epoch compaction preserves their finest detail.
