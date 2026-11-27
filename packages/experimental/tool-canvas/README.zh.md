---
description: "基于 ctx.canvas 的面向模型多分辨率代码画布检索、展开与追踪工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-canvas

[English](README.md) | 中文

## 概述

通过五个正交的导航与视图管理工具（`canvas_search`、`canvas_unfold`、`canvas_trace`、`canvas_fold` 与 `canvas_view`）以及一段固定的系统提示引导向模型暴露 `ctx.canvas` 与可选的 `ctx.canvasContext`。`@deepseek-ai/dsh-tool-canvas` 让 agent（智能体）无需把整份文件倾倒进上下文即可定位区块、模块与符号，查看跨区块 `boundary` 接口约定或 `L3` 控制流大纲，按需下钻到带行号的 `L4` 源码窗口，跨模块追踪依赖边，将已完成的片段折叠回粗粒度摘要，并查看或固定当前工作集。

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
| `defaultWorkspaceRoot` | — | 在无 `ctx.workingDirectory` 的非会话环境下调用时的回退工作区路径 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-tool-canvas)列出了全部可接受的配置键。

### 工具与 UI 卡片

| 工具 | 模型输出与 UI 展示 |
|---|---|
| `canvas_search` | 带命中原因与单行预览的排序 `blk:*`、`mod:*`、`sym:*`、`seg:*` 结果；通用检索卡片 |
| `canvas_unfold` | `block`、`boundary`（ILM）、`module`（L2 骨架）、`symbol`（L3 大纲）或 `source`（L4 实时磁盘行，在宿主 UI 中渲染为语法高亮 `read` 卡片）；超限且未传行区间的 `source` 调用返回分段建议 |
| `canvas_trace` | 沿 `calls`、`imports`、`inherits`、`dataflow`、`tests` 或 `hyper` 边的 1–3 跳只读遍历；通用追踪摘要卡片 |
| `canvas_fold` | 通过 `ctx.canvasContext` 将已展开节点折叠到更粗粒度或退回系统地图，回收工作集 token 并可选记录持久笔记；通用折叠卡片 |
| `canvas_view` | 通过 `ctx.canvasContext` 查看已展开节点、焦点、笔记与预算占用，固定／取消固定关键节点，或记录调查笔记；通用视图卡片 |

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

每个工具从 `ctx.workingDirectory.get(exec.agent.session)` 解析当前工作区目录，校验模型参数（空字符串或越界行号／跳数抛出 `ToolArgsError`），通过 `ctx.canvas.resolve*` 构造显式规格，并传入 `exec.signal` 执行。`src/presentation.ts` 中的全部宿主卡片展示转换器均为关于工具参数与持久化 `presentationMeta` 的纯函数。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口（`name`、`inject`、`Config`、`apply`） |
| [`src/tools.ts`](src/tools.ts) | 工具 schema、参数校验、`ctx.canvas` 调用与面向模型的格式化器 |
| [`src/presentation.ts`](src/presentation.ts) | 纯函数 `presentCall` / `presentResult` 宿主卡片与 `presentationMeta` 投影器 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [生成的工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-canvas)——暴露给模型的完整 schema。
- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——`ctx.canvas` 类型与服务参考。
- [`@deepseek-ai/dsh-canvas`](../canvas/README.zh.md)——抽象能力 seam。
- [`@deepseek-ai/dsh-canvas-indexer`](../canvas-indexer/README.zh.md)——多语言 SQLite 图提供方。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示

#### 模型看到的内容

模型会收到一段固定的多分辨率导航引导（`interpolate: false`）。

##### 代码画布导航引导

```markdown
Use canvas_search to locate blocks, modules, or symbols by identifier, path, or keywords without dumping full files. Use canvas_unfold to inspect a block boundary (to: "boundary"), module skeleton (to: "module"), symbol control-flow outline (to: "symbol"), or exact numbered source lines (to: "source" with lines: [start, end]). Summaries and outlines guide navigation only; always unfold target lines to "source" before asserting exact implementation details or editing code, and use canvas_trace to follow call, import, inheritance, or shared-state edges across modules. Use canvas_fold to collapse finished nodes back to coarser summaries (optionally leaving a durable note) and canvas_view to inspect the working set, pin critical nodes, or record investigation notes.
```

#### Token 影响

插件挂载期间，每次请求包含一段简短固定的引导文本。

#### KV Cache 影响

插件保持挂载期间前缀稳定。

### 工具 schema

#### 模型看到的内容

模型看到生成的 [`canvas_search`、`canvas_unfold`、`canvas_trace`、`canvas_fold` 与 `canvas_view` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-canvas)。

#### Token 影响

工具可见期间，每次请求包含五个固定的画布工具 schema。

#### KV Cache 影响

工具可见性与定义不变期间前缀稳定。

### 工具结果

#### 模型看到的内容

每次成功调用追加一个纯文本内容块，包含排序后的节点预览、渲染后的区块／模块／符号／源码表示，或多跳邻居摘要。超过提供方 `maxSourceTokens` 预算且未指定行区间的 `source` 展开返回紧凑大纲与 `seg:*@k` 分段建议，而非原始源码。

#### Token 影响

结果随数据变化，受提供方的检索命中数、追踪邻居数与单次展开 `maxSourceTokens` 上限约束，并保留在会话日志工具历史中直至裁剪或压缩（compaction）。

#### KV Cache 影响

仅追加的工具结果位于可复用请求前缀之后，不会使先前的缓存条目失效。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **`canvas_fold` 与 `canvas_view` 依赖 `ctx.canvasContext`**——未挂载 `@deepseek-ai/dsh-canvas-context` 或在非 Agent 会话外调用时，`canvas_fold` 与 `canvas_view` 会以 `ToolContextUnavailableError` 明确失败，而 `canvas_search`、`canvas_unfold` 与 `canvas_trace` 仍可直接基于 `ctx.canvas` 运行。
- **专用代码卡片仅限宿主展示**——`presentResult` 将 `L4` 源码展开升级为宿主消费方的 `card: 'read'`，Web 客户端对话列表在客户端画布插件注册专属视图前使用通用工具卡片。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
