---
description: "可选实验性多分辨率代码画布组合包，整合 SQLite 索引器、运行时上下文控制器、五项导航工具与交互式 Web 右侧栏面板。"
kind: "package-reference"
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
- [`@deepseek-ai/dsh-canvas-context`](../canvas-context/README.zh.md)——运行时投影、软预算调度与 L4 编辑门禁。
- [`@deepseek-ai/dsh-client-ui-canvas`](../client-ui-canvas/README.zh.md)——交互式 Web 右侧栏面板。

-----

<a id="model-experience"></a>
## 模型体验

间接，通过 `@deepseek-ai/dsh-canvas-context`（系统地图、L4 编辑门禁、输出改写与表面压缩）与 `@deepseek-ai/dsh-tool-canvas`（五项画布工具 schema 与引导提示）影响模型上下文。

#### KV Cache 影响

无直接失效影响；由所组合的插件负责提示前缀稳定性与表面替换行为。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **按需启用的实验性组合**——`@deepseek-ai/dsh-canvas-bundle` 不包含在默认产品配置中，需通过 `--patch` 或插件页显式启用。
- **不内置默认 LLM 摘要路由**——`canvas-indexer` 的自底向上 LLM 摘要刷新在显式配置 `summaryProvider` 与 `summaryModel` 之前保持未激活状态。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
