---
description: "可选实验性多分辨率代码画布组合包，整合 SQLite/PPR 索引器、运行时注意力与 Epoch 上下文控制器、canvas_focus/canvas_note 工具与语义缩放 Web 右侧栏面板。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-canvas-bundle

[English](README.md) | 中文

## 概述

将完整的多分辨率代码画布实验栈——`@deepseek-ai/dsh-canvas-indexer`、`@deepseek-ai/dsh-canvas-context`、`@deepseek-ai/dsh-tool-canvas` 与 `@deepseek-ai/dsh-client-ui-canvas`——封装为一个按需启用的 `cordis.patch.yml` 组合包。可通过 `--patch` 叠加层或 Web 插件管理页启用 `@deepseek-ai/dsh-canvas-bundle`，不影响默认产品配置。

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

通过 `--patch` 显式传入组合包补丁，或在实验性插件列表中启用：

```sh
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml
```

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

`cordis.patch.yml` 声明式插入四个插件（`canvas-indexer`、`canvas-context`、`tool-canvas` 与 `client-ui-canvas`），本包自身不持有任何运行时服务或状态。

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 插入四个画布插件的声明式 Cordis 补丁 |
| [`src/index.ts`](src/index.ts) | 满足工作区构建检查的空入口标记 |
| [`icon.svg`](icon.svg) | 插件目录展示图标 |
| [`docs/DETAIL.md`](docs/DETAIL.md) | 插件详情页展示的功能说明 |

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——共享类型与生成的 Cordis API。
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——运行时投影、PPR 软注意力与 Epoch 压缩。
- [`@deepseek-ai/dsh-client-ui-canvas`](../client-ui-canvas/README.zh.md)——交互式语义缩放 Web 右侧栏面板。

-----

<a id="model-experience"></a>
## 模型体验

间接，通过 `@deepseek-ai/dsh-canvas-context`（按注意力排序的 `<canvas-map>` 上下文组装与 Epoch 表面压缩）与 `@deepseek-ai/dsh-tool-canvas`（`canvas_focus` 与 `canvas_note` schema 及静态引导提示）影响模型上下文。

#### KV Cache 影响

无直接失效影响；所组合的插件保持 `systemMessageCount = 1` 并在 Epoch 边界批量执行表面替换。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **按需启用的实验性组合**——`@deepseek-ai/dsh-canvas-bundle` 不包含在默认产品配置中，需通过 `--patch` 或插件页显式启用。
- **复用会话回退摘要路由**——未在 `canvas-indexer` 上显式配置 `summaryProvider` 与 `summaryModel` 时，空闲摘要合成会在已挂载 `ctx.llm` 时回退使用当前会话的活动 LLM 路由。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
