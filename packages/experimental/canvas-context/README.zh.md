---
description: "实现 ctx.canvasContext 的运行时多分辨率代码画布上下文控制器，负责会话投影、系统地图注入、软预算淘汰与 L4 编辑门禁。"
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-context

[English](README.md) | 中文

## 概述

实现 `ctx.canvasContext`，将多分辨率代码画布图（`ctx.canvas`）接入持久化 `Session` 状态与 Agent 执行流程。`@deepseek-ai/dsh-canvas-context` 注册 `canvasView` 会话投影（`canvas/snapshot` 与 `canvas/note`），注入前缀稳定的 `canvas:map` 系统提示段，通过 `compaction/prune` 与 `SurfaceOp.replace` 压缩被覆盖或折叠的 `tool/result` 表面节点，在 `agent/pre-step` 上执行工作集软预算调度，拦截未展开源码的盲目编辑，将超大的 `read`/`grep` 输出改写为 L2 模块骨架，并在编辑后增量失效变更路径。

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

将 `@deepseek-ai/dsh-canvas-context` 与 `@deepseek-ai/dsh-canvas-indexer` 及 `@deepseek-ai/dsh-tool-canvas` 一同挂载。

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: canvas-context
  name: '@deepseek-ai/dsh-canvas-context'
  config:
    budgetTokens: 12000
    evictHighWatermark: 0.9
    evictLowWatermark: 0.7
    refreshSummariesWhenIdle: true
    editGuardMode: auto-unfold
    rewriteThresholdTokens: 2000
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

### 配置

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-canvas-context)列出了全部配置键、默认值与约束。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

- **持久化 `canvasView` 投影。** `src/projection.ts` 注册 `stateVersion: 2` 的 `SessionProjection`，折叠必需事件 `canvas/snapshot`（整值状态）与 `canvas/note`。每个条目记录其内容载体：已提交时记 `tool/result` 序号，工具执行期间则记模型 `callId`，需要压缩时再按 `toolCallId` 在当前表面上解析。
- **影子计价表面压缩。** 折叠或软淘汰已跟踪的 `tool/result` 时，先同步追加 `compaction/prune`，再追加 `SurfaceOp.replace` 的 `tool/result`，与 `@deepseek-ai/dsh-compaction-tool-result-pruner` 保持同一协议。
- **软预算调度。** 在 `agent/pre-step`（`{ prepend: true }`）上，`enforceBudget` 按 LRU 最近访问、距 `focus` 的最小图跳数与笔记关键词相关性对未固定条目评分，超过 `evictHighWatermark × budgetTokens` 时开始降级，降到 `evictLowWatermark × budgetTokens` 为止。`source` 条目降为 `module` 骨架或 `symbol` 大纲，并用该渲染替换模型上下文中的内容；若降级后并不更小，或节点已不存在，则退回 `map`。
- **L4 编辑门禁与输出改写。** `tools/pre-execute` 会定位字面替换类编辑（`edit`、`str_replace_editor`）所改的行，要求存在覆盖这些行的 `source` 条目；整文件编辑（`write`、`apply_patch`）只要求该文件有任一 `source` 条目。自动展开时对最内层覆盖符号打开显式行窗口，因此大文件不会触发单次展开的 token 上限；`tools/post-execute` 与 `tools/ptc-dispatch-log` 将超大 `read`/`grep` 输出改写为 L2 模块骨架，编辑成功后只把路径加入待处理队列，同一步的所有编辑在下一次读取索引时（pre-step、编辑守卫或 `read`/`grep` 改写）合并为一次 `ctx.canvas.updatePaths` 调用。
- **后台摘要。** `refreshSummariesWhenIdle` 开启时（默认开启），每次 `agent/status` 变为 `idle` 时，每个工作区最多启动一次后台 `ctx.canvas.refreshSummaries`，更新后的摘要会在下一步刷新地图时进入模型上下文。画布提供方未配置摘要模型时不会产生任何 LLM 调用。
- **焦点距离。** 预算排序改为从焦点出发做一次 `ctx.canvas.distancesFrom` 多源搜索，不再对每个焦点与条目的组合各搜一次。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasContextServiceImpl`、生命周期钩子、系统地图与表面压缩 |
| [`src/projection.ts`](src/projection.ts) | `canvasView` Zod schema 与 `SessionProjection` 定义 |
| [`src/scheduler.ts`](src/scheduler.ts) | LRU + 图距离淘汰规划器与 `<canvas-view>` / `<canvas-eviction>` 格式化器 |
| [`src/guards.ts`](src/guards.ts) | 编辑路径提取、L4 源码展开校验与超大 `read`/`grep` 改写器 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享类型与生成的 Cordis API 参考。
- [`@deepseek-ai/dsh-canvas`](../canvas/README.zh.md)——`CanvasService`、`CanvasContextService` 与会话事件声明。
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.zh.md)——面向模型的导航、折叠与视图检查工具。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示

#### 模型看到的内容

当 `enableSystemMap` 为 `true` 且会话工作区完成索引时，模型会收到确定性的 L0/L1 `<canvas-map>` 系统提示段（`interpolate: false`）。

##### 代码画布系统地图

```markdown
<canvas-map version="1" blocks="2" modules="4" symbols="12">
blk:auth — Authentication session verification helpers.
blk:billing — Billing invoice calculations.
</canvas-map>
```

#### Token 影响

大小与已索引仓库的区块和超边数量成正比（中型仓库通常为数百 token），并在工作区未修改的轮次间保持不变。

#### KV Cache 影响

`canvas:map` 去掉了头部随每次编辑变化的 `v=`、`modules=`、`symbols=` 计数，因此只改函数体不会改变该段落；只有区块契约、依赖、超边或摘要变化时才会更新。地图在 `agent/created` 时预热，第一步请求即已包含。

### 工具结果

#### 模型看到的内容

已索引文件上超过 `rewriteThresholdTokens` 的超大 `read` 或 `grep` 输出会被替换为对应的 L2 模块骨架与符号 ID。缺少活动 `source` 展开的已索引文件编辑会收到拒绝提示（`editGuardMode: "reject"`）或自动展开的带行号源码（`editGuardMode: "auto-unfold"`）。被折叠或软淘汰的 `tool/result` 内容通过 `SurfaceOp.replace` 原地替换：降级时替换为较粗的渲染，退回地图时替换为附带该节点笔记的单行占位。

#### Token 影响

通过阻止整文件倾倒进入对话历史并在硬压缩触发前回收被覆盖的 `tool/result` 片段，显著降低工作集 token 增长。

#### KV Cache 影响

在 `tools/post-execute` 改写超大工具输出发生于落盘之前，不影响仅追加前缀；`fold` 或预算淘汰期间的显式 `SurfaceOp.replace` 压缩仅从被替换的 `tool/result` 序号处向后使缓存失效。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **单会话单工作区**——`canvas:map` 与 L4 编辑门禁解析当前会话的 `ctx.workingDirectory`；多根工作区需使用独立会话或显式调用 `canvas_unfold`。
- **内容压缩需要载体**——没有 `surfaceSeq` 或 `callId` 的条目（宿主面板展开、直接调用服务）只会更新 `canvasView` 元数据与预算计数，模型上下文中不会替换任何内容。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
