---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-25-canvas-session-events

English | [中文](2026-11-25-canvas-session-events.zh.md)

## Summary

Add required multi-resolution code canvas Session events (`canvas/snapshot` and `canvas/note`) for the experimental `canvasView` projection.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-25-canvas-session-events
baseline: false
changes:
  - root: "event:canvas/note"
    previous: null
    after: "776b1dc3d4e64f420a262f28c71cc82daab7aba940ecb2b1224c9faf9e6fe222"
    decision: same-version
  - root: "event:canvas/snapshot"
    previous: null
    after: "c1ccfe97c6ba2a07c6b96c215274728e46863f85b459b6f5cf7704a82445aa10"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both events are appended through `Session.append()`, which does not set the `ignorable` envelope marker, so they are required events. They do not enter model-visible history directly. Readers built from this repository recognize them through `KNOWN_SESSION_EVENT_TYPES` and fold them into `canvasView`; a released reader that predates them refuses to reconstruct a Session containing them instead of silently dropping canvas state, which is the safe refusal that allows the `same-version` decision. Since `canvasView` state v2, `canvas/snapshot` entries may also carry an optional `callId` naming the tool call whose `tool/result` holds the entry's payload; readers that do not know the field ignore it.

<a id="verification"></a>
## Verification

corepack pnpm exec vitest run --coverage packages/experimental/canvas/tests/canvas.spec.ts packages/experimental/canvas-indexer/tests/canvas-indexer.spec.ts packages/experimental/canvas-context/tests/canvas-context.spec.ts packages/experimental/tool-canvas/tests/tool-canvas.spec.ts: 24 tests passed with 100% per-file V8 coverage. Re-run after the 2026-11-26 canvas-context fixes (payload `callId` tracking, line-level edit guard, eviction watermarks).

<a id="dev-note"></a>
## Dev Note

None.
