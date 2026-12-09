---
description: "供提供方与消费方在分层仓库图上导航的多分辨率代码画布能力 seam（ctx.canvas）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas

[English](README.md) | 中文

## 概述

使用 `ctx.canvas` 将工作区索引为五级多分辨率代码图（`L0` 系统地图、`L1` 区块接口约定、`L2` 模块骨架、`L3` 符号控制流大纲与分段，以及按需读取磁盘的 `L4` 源码区间），并通过显式的请求／规格方法执行查询。`@deepseek-ai/dsh-canvas` 声明抽象类 `CanvasService`、品牌化标识符、可 JSON 序列化的图数据类型以及 `CanvasError` 错误分类，使索引 Service Provider、面向模型的导航工具、上下文策略与 GUI 面板能够独立演进。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [深入探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

将 `CanvasService` 的具体提供方（如 `@deepseek-ai/dsh-canvas-indexer`）与注入 `canvas` 的任意消费方一同挂载。

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

调用方在调用 `search`、`unfold`、`trace`、`focus` 或 `computeAttention` 之前，先通过 `resolveSearch`、`resolveUnfold`、`resolveTrace`、`resolveFocus` 与 `resolveAttention` 归一化可选输入。提供方拥有的上限（如检索命中数上限、Personalized PageRank 阻尼系数、`focus` token 预算、单次展开 `L4` token 上限与追踪跳数边界）固定在已解析规格中，而不是隐藏为执行方法内部的回退默认值。

`ensureIndexed(workspaceRoot)` 构建或增量刷新工作区图并返回 `CanvasIndexReport`。`updatePaths(workspaceRoot, changedPaths)` 重新评估已知变更文件，并在祖先区块的 Merkle `subtreeHash` 与 `summaryBasis` 不一致时将其摘要标记为 `~stale`。`refreshSummaries(workspaceRoot, options)` 使用已配置或会话回退的 LLM 路由自底向上刷新 `L1`（`blk:*`）与 `L0`（`sys:`）摘要。`getSnapshot(workspaceRoot, options)` 返回按注意力排序的 L0/L1 地图文本，`getSubgraph(workspaceRoot, options)` 返回供语义缩放 UI 检查的分层 DAG 节点与带权边。浏览器端与共享类型消费方可直接导入 `@deepseek-ai/dsh-canvas/types`，无需把宿主依赖引入客户端产物。

`CanvasContextService`（`ctx.canvasContext`）定义由 `PluginRecordMap`（`plugin:canvas/snapshot`、`plugin:canvas/note`）与 `SessionProjectionMap['canvasView']` 支撑的运行时会话视图 seam。将 `@deepseek-ai/dsh-canvas-context` 与 `ctx.canvas` 提供方一同挂载，即可跨轮次跟踪 PPR 软注意力、经 `'system-prompt/assemble'` 组装 `<canvas-map>`、记录哈希锚定笔记并执行 Epoch 级多分辨率压缩。

### 失败与恢复

预期领域失败抛出带稳定 `CANVAS_*` 代码（`CANVAS_INVALID_ARGUMENT`、`CANVAS_NODE_NOT_FOUND`、`CANVAS_WORKSPACE_NOT_FOUND`、`CANVAS_SOURCE_OUT_OF_WORKSPACE`、`CANVAS_SOURCE_NOT_FOUND`、`CANVAS_STORAGE_CORRUPT`、`CANVAS_INDEX_FAILED` 与 `CANVAS_UNAVAILABLE`）的 `CanvasError`（`HarnessError` 子类）。工具消费方在结构化失败结果上保留 `name` 与 `code`，调用方取消则以 `AbortError` 传播。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

本包承担 `ctx.canvas` 能力 seam 的 Service Definition 角色：

- **可逆层级结构。** 每个父节点记录有序的 `members`（`CanvasNodeId`），保留从 `sys:` 逐级展开到 `blk:*`、`mod:*`、`sym:*`、`seg:*` 与实时 `L4` 源码窗口所需的分配映射。
- **边界处显式请求／规格解析。** `CanvasSearchRequest`/`CanvasSearchSpec`、`CanvasUnfoldRequest`/`CanvasUnfoldSpec`、`CanvasTraceRequest`/`CanvasTraceSpec`、`CanvasFocusRequest`/`CanvasFocusSpec` 与 `CanvasAttentionRequest`/`CanvasAttentionSpec` 将调用方意图与提供方上限解耦。
- **无宿主依赖的 `./types` 入口。** `src/types.ts` 仅使用 `@deepseek-ai/dsh-brand` 名义字符串类型与 `PluginRecordMap` 声明合并，使客户端与宿主包共享一致的图与快照声明。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 抽象 `CanvasService` 与 `CanvasContextService` 定义及 Cordis 声明 |
| [`src/types.ts`](src/types.ts) | 多分辨率节点、接口约定、边、PPR 注意力、子图与 `plugin:canvas/*` 记录类型 |
| [`src/error.ts`](src/error.ts) | `CanvasError` 类与 `CanvasErrorCode` 联合类型 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享数据结构与生成的 Cordis API 参考。
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.zh.md)——实现 `ctx.canvas` 的 SQLite、多语言静态图与 PPR 提供方。
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——实现 `ctx.canvasContext` 的运行时会话投影、PPR 注意力采集、系统地图组装与 Epoch 压缩器。
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.zh.md)——基于 `ctx.canvas` 与 `ctx.canvasContext` 的面向模型 `canvas_focus` 与 `canvas_note` 工具。

-----

<a id="model-experience"></a>
## 模型体验

间接，通过 `dsh-tool-canvas` 与 `dsh-canvas-context` 将已解析的 `focus`、`computeAttention` 与笔记操作暴露给模型并渲染其结果。

#### KV Cache 影响

无直接失效影响；消费方包负责各自的系统提示引导、工具 schema 与追加的工具结果。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **单上下文单一提供方**——`CanvasService` 注册在 `ctx.canvas`、`CanvasContextService` 注册在 `ctx.canvasContext`，因此一个 Cordis 上下文同时只挂载一个活动图提供方与一套运行时上下文策略；多语言支持由图提供方内部承载，而非并列多个 `ctx.canvas` 实例。
- **会话视图策略与图存储解耦**——`dsh-canvas` 声明 `plugin:canvas/snapshot` 与 `plugin:canvas/note` 插件记录、`canvasView` 投影类型及 `CanvasContextService` 接口，而不将图存储提供方与提示组装或 Epoch 压缩耦合。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
