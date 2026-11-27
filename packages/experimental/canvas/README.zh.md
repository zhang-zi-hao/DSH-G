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

调用方在调用 `search`、`unfold` 或 `trace` 之前，先通过 `resolveSearch`、`resolveUnfold` 与 `resolveTrace` 归一化可选输入。提供方拥有的上限（如检索命中数上限、单次展开 `L4` token 预算与追踪跳数边界）固定在已解析规格中，而不是隐藏为执行方法内部的回退默认值。

`ensureIndexed(workspaceRoot)` 构建或增量刷新工作区图并返回 `CanvasIndexReport`。`updatePaths(workspaceRoot, changedPaths)` 重新评估已知变更文件，并在祖先区块的 Merkle `subtreeHash` 与 `summaryBasis` 不一致时将其摘要标记为 `~stale`。`refreshSummaries(workspaceRoot)` 在配置了 LLM 路由时自底向上刷新 `L1`（`blk:*`）与 `L0`（`sys:`）摘要。`getSnapshot(workspaceRoot)` 在固定 `version` 下返回确定性的 L0/L1 地图文本。浏览器端与共享类型消费方可直接导入 `@deepseek-ai/dsh-canvas/types`，无需把宿主依赖引入客户端产物。

`CanvasContextService`（`ctx.canvasContext`）定义由 `SessionEventMap`（`canvas/snapshot`、`canvas/note`）与 `SessionProjectionMap['canvasView']` 支撑的运行时会话视图 seam。将 `@deepseek-ai/dsh-canvas-context` 与 `ctx.canvas` 提供方一同挂载，即可跨轮次跟踪已展开分辨率、折叠陈旧片段、执行 L4 编辑门禁并调度提示预算。

### 失败与恢复

预期领域失败抛出带稳定 `CANVAS_*` 代码（`CANVAS_INVALID_ARGUMENT`、`CANVAS_NODE_NOT_FOUND`、`CANVAS_WORKSPACE_NOT_FOUND`、`CANVAS_SOURCE_OUT_OF_WORKSPACE`、`CANVAS_SOURCE_NOT_FOUND`、`CANVAS_STORAGE_CORRUPT`、`CANVAS_INDEX_FAILED` 与 `CANVAS_UNAVAILABLE`）的 `CanvasError`（`HarnessError` 子类）。工具消费方在结构化失败结果上保留 `name` 与 `code`，调用方取消则以 `AbortError` 传播。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

本包承担 `ctx.canvas` 能力 seam 的 Service Definition 角色：

- **可逆层级结构。** 每个父节点记录有序的 `members`（`CanvasNodeId`），保留从 `sys:` 逐级展开到 `blk:*`、`mod:*`、`sym:*`、`seg:*` 与实时 `L4` 源码窗口所需的分配映射。
- **边界处显式请求／规格解析。** `CanvasSearchRequest`/`CanvasSearchSpec`、`CanvasUnfoldRequest`/`CanvasUnfoldSpec` 与 `CanvasTraceRequest`/`CanvasTraceSpec` 将调用方意图与提供方上限解耦。
- **无宿主依赖的 `./types` 入口。** `src/types.ts` 仅使用 `@deepseek-ai/dsh-brand` 名义字符串类型，使客户端与宿主包共享一致的图与快照声明。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 抽象 `CanvasService` 定义与 Cordis `Context.canvas` 声明 |
| [`src/types.ts`](src/types.ts) | 多分辨率节点、接口约定、边、超边与请求／规格类型 |
| [`src/error.ts`](src/error.ts) | `CanvasError` 类与 `CanvasErrorCode` 联合类型 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享数据结构与生成的 Cordis API 参考。
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.zh.md)——实现 `ctx.canvas` 的 SQLite 与多语言静态图提供方。
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——实现 `ctx.canvasContext` 的运行时会话投影、系统地图注入、软调度器与编辑门禁。
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.zh.md)——基于 `ctx.canvas` 与 `ctx.canvasContext` 的面向模型检索、展开、追踪、折叠与视图工具。

-----

<a id="model-experience"></a>
## 模型体验

间接，通过 `dsh-tool-canvas` 将已解析的检索、展开与追踪操作暴露为面向模型的工具并渲染其结果。

#### KV Cache 影响

无直接失效影响；消费方包负责各自的系统提示引导、工具 schema 与追加的工具结果。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **单上下文单一提供方**——`CanvasService` 注册在 `ctx.canvas`、`CanvasContextService` 注册在 `ctx.canvasContext`，因此一个 Cordis 上下文同时只挂载一个活动图提供方与一套运行时上下文策略；多语言支持由图提供方内部承载，而非并列多个 `ctx.canvas` 实例。
- **会话视图策略与图存储解耦**——`dsh-canvas` 声明 `canvas/snapshot` 与 `canvas/note` 会话事件、`canvasView` 投影类型及 `CanvasContextService` 接口，而不将图存储提供方与提示预算调度或压缩策略耦合。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
