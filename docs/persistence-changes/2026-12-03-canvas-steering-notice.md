---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-03-canvas-steering-notice

English | [中文](2026-12-03-canvas-steering-notice.zh.md)

## Summary

Adds the attribution-only canvas-steering message source kind for Web code canvas co-pilot notices.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-03-canvas-steering-notice
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-19-cua-input-notices"
    after: "7087416c752c1458e84791e5abd575ddc3a0049125ba1e90f63885ffc479fe6e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "1a15bb040dd3d28073b56abaecfe2ba9e158d5444bea86f41703ed374791f67d"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "7903056a4f66a14fa222d3215dd85f165a69f21a8a1c85d079813dca7be71b3b"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "f828b1df5a8e0f42aefa2dd30beb248e930490b5824939837f4e9d79a6149960"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing messages keep their source and meaning. Code canvas steering notices carry ordinary text and the attribution-only canvas-steering source kind. Readers without dsh-client-ui-canvas preserve the unknown source and derive message text unchanged, while durable canvas state lives in ignorable plugin:canvas/* records.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/experimental/client-ui-canvas/tests/canvas-panel.spec.ts packages/experimental/canvas-context/tests/canvas-context.spec.ts: 10 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
