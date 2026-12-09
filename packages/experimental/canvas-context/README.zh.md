---
description: "实现 ctx.canvasContext 的运行时多分辨率代码画布上下文控制器，负责插件记录投影、PPR 软注意力、动态系统地图组装与 Epoch 批量压缩。"
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-context

[English](README.md) | 中文

## 概述

实现 `ctx.canvasContext`，将多分辨率代码画布图（`ctx.canvas`）接入持久化 `Session` 状态与 Agent 执行流程。`@deepseek-ai/dsh-canvas-context` 基于 `plugin:canvas/snapshot` 与 `plugin:canvas/note` 插件记录注册 `canvasView` 会话投影，保持静态 `systemPrompt.section` 不变并通过 `systemPrompt.context`（`'system-prompt/assemble'`）带滞回组装 `<canvas-map>`，从用户提示、目标待办、原生读写编辑与终端栈帧自动采集 Personalized PageRank（PPR）软注意力种子，零步延迟同步 `pwsh` 与磁盘变更，并执行 Epoch 级多分辨率批量压缩。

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
    budgetTokens: 64000
    epochTriggerTokens: 80000
    evictLowWatermark: 0.55
    evictCooldownSteps: 10
    refreshSummariesWhenIdle: true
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

- **零侵入 `canvasView` 投影。** `src/projection.ts` 注册 `stateVersion: 3` 的 `SessionProjection`，折叠 `plugin:canvas/snapshot`（整值状态）与 `plugin:canvas/note`（哈希锚定笔记），不向核心 `SessionEventMap` 添加成员。
- **静态系统提示与 `'system-prompt/assemble'` 瀑布流。** `canvas:map` 注册在 `systemPrompt.context` 而非 `systemPrompt.section`，全会话保持 `systemMessageCount = 1`，仅在索引版本变化或前 3 焦点区块发生实质偏移时带滞回刷新 `<canvas-map>`。
- **自动 PPR 软注意力。** `src/attention.ts` 从用户提示、活跃目标与待办、已钉住节点、哈希锚定笔记、原生 `read`/`edit`/`write` 调用以及 `pwsh`/`bash`/`run_code` 输出中的编译／运行栈帧采集带权 `CanvasFocusSeed`，不阻塞原生编辑工具。
- **Epoch 级多分辨率压缩。** 当实时提示总 token 或工作集跨过 `epochTriggerTokens` 时，单次批量扫描将冷代码片段粗化为 L2/L1 摘要加锚定笔记，并通过 `compaction/prune` + `SurfaceOp.replace` 压缩陈旧的 `pwsh`/`bash` 与 `grep`/`glob` `tool/result` 内容。
- **实时磁盘与 `pwsh` 同步。** 成功编辑、写盘类终端命令与 `workspace/changes` 事件会将工作区标脏，并在下一次模型组装前增量刷新 `ctx.canvas`。
- **复用会话路由的空闲摘要刷新。** 开启 `refreshSummariesWhenIdle` 时，`agent/status` 变为 `idle` 后会使用提供方配置路由或当前会话活动路由后台执行 `ctx.canvas.refreshSummaries`。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasContextServiceImpl`、`'system-prompt/assemble'` 瀑布流、工作区同步与 Epoch 压缩 |
| [`src/attention.ts`](src/attention.ts) | 跨用户提示、目标待办、原生工具与栈帧的多源 PPR 种子采集器 |
| [`src/projection.ts`](src/projection.ts) | `canvasView` Zod schema（`stateVersion: 3`）与 `plugin:canvas/*` `SessionProjection` |
| [`src/scheduler.ts`](src/scheduler.ts) | PPR + LRU + 图距离淘汰规划器与 `<canvas-view>` / `<canvas-eviction>` 格式化器 |
| [`src/guards.ts`](src/guards.ts) | 工具路径提取器、终端写盘启发式与可选超大 `read`/`grep` 改写器 |
| [`src/trajectory.ts`](src/trajectory.ts) | 基于已提交 `plugin:canvas/*` 记录的无损 `CanvasTrajectory` 提取器 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享类型与生成的 Cordis API 参考。
- [`@deepseek-ai/dsh-canvas`](../canvas/README.zh.md)——`CanvasService`、`CanvasContextService` 与 `plugin:canvas/*` 记录声明。
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.zh.md)——面向模型的 `canvas_focus` 与 `canvas_note` 工具。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示

#### 模型看到的内容

当 `enableSystemMap` 为 `true` 且会话工作区完成索引时，模型通过 `systemPrompt.context` 收到按注意力排序的 L0/L1 `<canvas-map>` 上下文块。

##### 代码画布系统地图

```markdown
<canvas-map blocks="2">
blk:auth [attn=0.62] — Authentication session verification helpers.
blk:billing [attn=0.38] — Billing invoice calculations.
</canvas-map>
```

#### Token 影响

受已索引工作区的区块预算约束，并通过动态上下文消息传递，不改动静态系统消息。

#### KV Cache 影响

`systemPrompt.section` 全程保持不变（`systemMessageCount = 1`），且 `<canvas-map>` 采用滞回策略，细小内部修改不会每步扰动上下文前缀。

### 工具结果

#### 模型看到的内容

当显式配置 `rewriteThresholdTokens` 大于 0 时，超阈值的 `read` 或 `grep` 输出会被替换为 L2 模块骨架；Epoch 压缩则把冷 `canvas_focus`、`read`、`pwsh`/`bash` 与 `grep`/`glob` 的 `tool/result` 替换为粗粒度摘要与哈希锚定笔记。

#### Token 影响

在低频 Epoch 水位线（`epochTriggerTokens`，默认 `80000`）处一次性将冷代码与终端输出压缩至 `evictLowWatermark`，防止长链路中段溢出。

#### KV Cache 影响

在两次 Epoch 扫描之间不做高频中段 `SurfaceOp.replace` 替换，使常规多步编辑循环中的提供方前缀缓存保持命中。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **单会话单一主工作区**——`canvas:map` 与工作区同步解析当前会话的 `ctx.workingDirectory`；CMake 或 tsconfig 引用到的外部兄弟根目录通过跨根依赖消解纳入该主工作区图。
- **内容压缩需要载体**——没有 `surfaceSeq` 或 `callId` 的条目（宿主面板操作、直接服务调用）仅更新 `canvasView` 元数据与注意力分值，不替换历史 `tool/result` 消息。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
