---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-25-canvas-session-events

[English](2026-11-25-canvas-session-events.md) | 中文

## 概述

为实验性 `canvasView` 投影新增必需的多分辨率代码画布会话事件（`canvas/snapshot` 与 `canvas/note`）。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

两个事件通过 `Session.append()` 追加，该方法不会设置 `ignorable` 信封标记，因此它们是必需事件，且不直接进入模型可见历史。本仓库构建的读取器通过 `KNOWN_SESSION_EVENT_TYPES` 识别它们并折叠进 `canvasView`；早于它们发布的读取器遇到包含这些事件的会话时会拒绝重建，而不是静默丢弃画布状态，这种安全拒绝是 `same-version` 决定的依据。自 `canvasView` 状态 v2 起，`canvas/snapshot` 的条目还可能带有可选字段 `callId`，指向承载该条目内容的 `tool/result` 所属的工具调用；不认识该字段的读取器会忽略它。

<a id="verification"></a>
## 验证

corepack pnpm exec vitest run --coverage 覆盖全部 4 个画布包：24 项测试通过且所有源码文件达到 100% V8 覆盖率。2026-11-26 的 canvas-context 修复（内容 `callId` 跟踪、按行编辑守卫、淘汰水位）之后需重新运行。

<a id="dev-note"></a>
## 开发备注

无。
