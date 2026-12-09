---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-03-canvas-steering-notice

[English](2026-12-03-canvas-steering-notice.md) | 中文

## 概述

为 Web 代码画布共驾通知新增仅作归属标识的 canvas-steering 消息来源类型。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

已有消息保持原有来源与语义不变。代码画布引导通知携带普通文本与仅作归属标识的 canvas-steering 来源类型。未挂载 dsh-client-ui-canvas 的读取器会原样保留未知来源并派生消息文本，而持久化画布状态记录在可忽略的 plugin:canvas/* 记录中。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/experimental/client-ui-canvas/tests/canvas-panel.spec.ts packages/experimental/canvas-context/tests/canvas-context.spec.ts：10 个测试通过。

<a id="dev-note"></a>
## 开发备注

无。
