---
description: "交互式多分辨率代码画布右侧栏面板与宿主 Typert Remote（ctx.canvasPanel）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-canvas

[English](README.md) | 中文

## 概述

在 Web 右侧栏（`ctx.sidebarRightTabs`）提供人机共享的交互式多分辨率代码画布面板，并由宿主 Typert Remote（`ctx.canvasPanel`）支撑。`@deepseek-ai/dsh-client-ui-canvas` 渲染当前会话的 L0/L1 区块拓扑 SVG、高亮活动焦点与已展开层级、提供一键展开／折叠／钉住／刷新／全屏控制，并支持协作者使用全部 8 种内置语言的本地化文案添加持久 `canvas/note` 批注。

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

- **宿主 Typert Remote（`src/index.ts`）。** `CanvasPanelController` 暴露按会话 `ctx.workingDirectory` 隔离的 `@Remote()` 方法（`getSnapshot`、`inspectNode`、`unfoldNode`、`foldNode`、`setPinned`、`addNote`、`refreshIndex`），将写操作委派给 `ctx.canvas` 与 `ctx.canvasContext`。
- **浏览器右侧栏标签页（`src/client/`）。** 在 `ctx.sidebarRightTabs` 注册 `code-canvas`，在 `sidebar.right.pane.tab` 挂载 `CanvasTab`，并在 `canvasPanel` 命名空间下维护 8 语种词典。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasPanelController` 宿主 Typert Remote（`ctx.canvasPanel`） |
| [`src/types.ts`](src/types.ts) | 宿主与客户端共享的快照与节点详情类型 |
| [`src/client/index.ts`](src/client/index.ts) | 浏览器入口，接线生成的 Remote 贡献与 UI 挂载 |
| [`src/client/mount.tsx`](src/client/mount.tsx) | 词典、`sidebarRightTabs` 与插槽注册 |
| [`src/client/CanvasTab.tsx`](src/client/CanvasTab.tsx) | 交互式区块拓扑 SVG、工作集列表、节点详情与笔记输入 |
| [`src/client/locales.ts`](src/client/locales.ts) | 带类型的 8 语种文案词典（`canvasPanel`） |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享类型与生成的 Cordis API。
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——运行时投影、软预算调度与轨迹导出器。
- [`@deepseek-ai/dsh-canvas-bundle`](../canvas-bundle/README.zh.md)——一键启用的可选实验组合包。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `ctx.canvasContext` 生效——当人类协作者在面板中展开、折叠、钉住或批注节点时，这些操作向会话追加 `canvas/snapshot` 或 `canvas/note` 事件。

#### KV Cache 影响

无直接失效影响；所有模型可见变化均经由 `ctx.canvasContext` 落盘。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **拉取式快照刷新**——面板在打开及每次人工操作后刷新；后台 Agent 展开时的实时推送流留待后续接入专用 `canvasView` 订阅流。
- **SVG 聚焦 L0/L1 拓扑**——内嵌 SVG 渲染 L1 区块卡片与跨块依赖连线，符号与源码详情在下方详情区展示。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
