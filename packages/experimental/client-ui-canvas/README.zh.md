---
description: "交互式多分辨率代码画布右侧栏面板与宿主 Typert Remote（ctx.canvasPanel）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-canvas

[English](README.md) | 中文

## 概述

在 Web 右侧栏（`ctx.sidebarRightTabs`）提供人机共享的交互式多分辨率代码画布面板，并由宿主 Typert Remote（`ctx.canvasPanel`）支撑。`@deepseek-ai/dsh-client-ui-canvas` 渲染支持平移缩放与语义下钻（`sys:` ⇄ `blk:*` ⇄ `mod:*` ⇄ `sym:*`）的分层有向带权 Sugiyama DAG，叠加实时 Personalized PageRank 注意力热力图及 `~stale`／`Pinned`／`Focus` 徽章，并通过全部 8 种内置语言的本地化文案实现无竞态双向人机共驾（`agent.inject` 与 `agent.runMaintenance`）。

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

通过 `@deepseek-ai/dsh-canvas-bundle` 或与 `@deepseek-ai/dsh-canvas-indexer`、`@deepseek-ai/dsh-canvas-context` 一同挂载 `@deepseek-ai/dsh-client-ui-canvas`。

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
- id: canvas-context
  name: '@deepseek-ai/dsh-canvas-context'
- id: client-ui-canvas
  name: '@deepseek-ai/dsh-client-ui-canvas'
```

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

- **宿主 Typert Remote（`src/index.ts`）。** `CanvasPanelController` 暴露按会话 `ctx.workingDirectory` 隔离的 `@Remote()` 方法（`getSnapshot`、`inspectNode`、`focusNode`、`unfoldNode`、`foldNode`、`setPinned`、`addNote`、`refreshIndex`），通过 `agent.inject` 注入人工引导通知，并在空闲时经 `agent.runMaintenance`、运行中以 `logicalOnly: true` 安全协调 `foldNode`。
- **浏览器右侧栏标签页（`src/client/`）。** 在 `ctx.sidebarRightTabs` 注册 `code-canvas`，在 `src/client/layout.ts` 计算 Sugiyama 分层 DAG 排布与带权连线，实时订阅 `useProjection('canvasView')`，并在 `canvasPanel` 命名空间下维护 8 语种词典。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasPanelController` 宿主 Typert Remote（`ctx.canvasPanel`）与人机共驾协调 |
| [`src/types.ts`](src/types.ts) | 宿主与客户端共享的快照、分层 DAG 与节点详情类型 |
| [`src/client/layout.ts`](src/client/layout.ts) | 确定性 Sugiyama 分层 DAG 层级分配与带权边布局 |
| [`src/client/index.ts`](src/client/index.ts) | 浏览器入口，接线生成的 Remote 贡献与 UI 挂载 |
| [`src/client/mount.tsx`](src/client/mount.tsx) | 词典、`sidebarRightTabs` 与插槽注册 |
| [`src/client/CanvasTab.tsx`](src/client/CanvasTab.tsx) | 平移缩放 Sugiyama DAG 视口、面包屑、PPR 热力图、详情区与笔记输入 |
| [`src/client/locales.ts`](src/client/locales.ts) | 带类型的 8 语种文案词典（`canvasPanel`） |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享类型与生成的 Cordis API。
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——运行时投影、PPR 注意力与 Epoch 压缩器。
- [`@deepseek-ai/dsh-canvas-bundle`](../canvas-bundle/README.zh.md)——一键启用的可选实验组合包。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `ctx.canvasContext` 与 `agent.inject` 生效——当人类协作者在面板中聚焦、展开、折叠、钉住或批注节点时，这些操作追加 `plugin:canvas/snapshot` 或 `plugin:canvas/note` 记录，并为下一轮模型推理排队一条 `<canvas-human-steering>` 消息。

#### KV Cache 影响

人工聚焦、钉住与笔记操作仅在对话尾部追加引导消息，不修改历史表面前缀；空闲态 `foldNode` 表面压缩严格运行在 `agent.runMaintenance` 之内。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **单视口 DAG 节点上限**——每次 `getSnapshot(session, scopeNodeId)` 在当前作用域最多返回 80 个子节点以保证大型多包仓库下的 SVG 交互流畅；可双击容器节点继续下钻查看深层子树。
- **运行态仅逻辑折叠**——在 Agent 正在执行期间折叠节点会立即更新 `canvasView` 并排队人工引导消息，而历史 `SurfaceOp.replace` 裁剪推迟到下一次空闲或 Epoch 边界执行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
