---
description: "基于 ctx.canvas 与 ctx.canvasContext 的面向模型多分辨率代码画布聚焦与笔记原语。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-canvas

[English](README.md) | 中文

## 概述

通过两个高维原语（`canvas_focus` 与 `canvas_note`）、一段固定的系统提示引导以及内置 `canvas-navigation` 技能向模型暴露 `ctx.canvas` 与可选的 `ctx.canvasContext`。`@deepseek-ai/dsh-tool-canvas` 让 agent（智能体）在一步调用内通过 Personalized PageRank 组装查询条件化的多分辨率工作切片（焦点 `L4` 源码区间加关联的 `L3`/`L2`/`L1` 大纲与契约），并将已核实的架构不变量哈希锚定或钉住关键节点以跨过 Epoch 压缩保留。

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

将 `@deepseek-ai/dsh-tool-canvas` 与 `@deepseek-ai/dsh-canvas-indexer`（或其他 `ctx.canvas` 提供方）、`ctx.workingDirectory`、`ctx.tools` 及 `ctx.systemPrompt` 一同挂载。

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: tool-canvas
  name: '@deepseek-ai/dsh-tool-canvas'
```

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `timeoutMs` | `30000` | 附加到每次画布工具调用的协作式超时时限（毫秒） |
| `defaultBudgetTokens` | `3200` | 每次 `canvas_focus` 工作切片分配的默认 token 预算 |
| `maxFocusLevel` | `"source"` | `canvas_focus` 允许返回的最细分辨率层级（`block`、`boundary`、`module`、`symbol` 或 `source`） |
| `defaultWorkspaceRoot` | — | 在无 `ctx.workingDirectory` 的非会话环境下调用时的回退工作区路径 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-canvas)列出了全部可接受的配置键。

### 工具与 UI 卡片

| 工具 | 模型输出与 UI 展示 |
|---|---|
| `canvas_focus` | 基于查询条件化 Personalized PageRank 在 `budgetTokens` 预算内一步组装焦点 `L4` 带行号源码行与关联 `L3` 符号大纲、`L2` 模块骨架、`L1` 区块契约；含焦点源文件时在宿主 UI 渲染为语法高亮 `read` 卡片 |
| `canvas_note` | 通过 `ctx.canvasContext` 记录哈希锚定的持久架构笔记（`plugin:canvas/note`），并可选钉住／取消钉住节点以免受 Epoch 压缩淘汰；通用笔记卡片 |

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

每个工具从 `ctx.workingDirectory.get(exec.agent.session)` 解析当前工作区目录，校验模型参数（空查询／目标或既无笔记又无钉住变更时抛出 `ToolArgsError`），通过 `ctx.canvas.resolveFocus` 构造显式 `CanvasFocusSpec`，并传入 `exec.signal` 协作式执行。`src/presentation.ts` 中的全部宿主卡片展示转换器均为关于工具参数与持久化 `presentationMeta` 的纯函数。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口（`name`、`inject`、`Config`、`apply`） |
| [`src/tools.ts`](src/tools.ts) | `canvas_focus` 与 `canvas_note` 的 schema、参数校验与面向模型的格式化器 |
| [`src/presentation.ts`](src/presentation.ts) | 纯函数 `presentCall` / `presentResult` 宿主卡片与 `presentationMeta` 投影器 |
| [`src/skill.ts`](src/skill.ts) | 挂载 `ctx.skills` 时注册可选 `canvas-navigation` 导航技能 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-canvas)——暴露给模型的完整 schema。
- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——`ctx.canvas` 类型与服务参考。
- [`@deepseek-ai/dsh-canvas`](../canvas/README.zh.md)——抽象能力 seam。
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.zh.md)——多语言 SQLite 图与 PPR 提供方。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示

#### 模型看到的内容

模型会收到一段固定的多分辨率导航引导（`interpolate: false`）。

##### 代码画布导航引导

```markdown
Orient from `<canvas-map>` first to identify relevant `blk:*` blocks and dependency edges before issuing broad file searches. For cross-file exploration, symbol tracing, or unfamiliar subsystems, call `canvas_focus` to retrieve focal L4 source lines together with connected L3/L2/L1 structural context in one step; batch independent `canvas_focus` queries in parallel when spanning multiple areas. Use `read` (with `offset`/`limit` on large files), `grep`, `edit`, and shell tools directly whenever you already know the target path or command. Always inspect target L4 source lines (via `canvas_focus` or `read`) before asserting exact implementation details, and call `canvas_note` to anchor verified cross-module invariants so they survive context compaction.
```

#### Token 影响

插件挂载期间，每次请求包含一段简短固定的引导文本。

#### KV Cache 影响

插件保持挂载期间前缀稳定。

### 工具 schema

#### 模型看到的内容

模型看到生成的 [`canvas_focus` 与 `canvas_note` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-canvas)。

#### Token 影响

工具可见期间，每次请求包含两个固定的画布工具 schema。

#### KV Cache 影响

工具可见性与定义不变期间前缀稳定。

### 工具结果

#### 模型看到的内容

`canvas_focus` 追加一个按 Personalized PageRank 注意力从焦点 `L4` 源码平滑过渡到关联 `L1` 契约的 `<canvas-focus ...>` 工作切片；`canvas_note` 追加已记录笔记与钉住状态变更确认。

#### Token 影响

每次 `canvas_focus` 切片受 `budgetTokens`（默认 `3200`）及提供方上限约束，并保留在日志历史中直至 Epoch 压缩粗化冷切片。

#### KV Cache 影响

仅追加的工具结果位于可复用请求前缀之后，不会使先前的缓存条目失效。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **`canvas_note` 依赖 `ctx.canvasContext`**——未挂载 `@deepseek-ai/dsh-canvas-context` 或在非 Agent 会话外调用时，`canvas_note` 会以 `ToolContextUnavailableError` 明确失败，而 `canvas_focus` 仍可直接基于 `ctx.canvas` 运行。
- **专用代码卡片仅限宿主展示**——`presentFocusResult` 将含单一焦点源文件的 `L4` 切片升级为宿主消费方的 `card: 'read'`，Web 客户端对话列表配合右侧栏交互式画布标签页使用通用工具卡片。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
