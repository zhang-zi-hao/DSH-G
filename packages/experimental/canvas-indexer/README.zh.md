---
description: "实现 ctx.canvas 的多语言静态代码图索引器与 SQLite FTS5 存储。"
kind: "package-reference"
---

# @deepseek-ai/dsh-canvas-indexer

[English](README.md) | 中文

## 概述

通过工作区隔离的持久化 `node:sqlite` 图存储，以及覆盖 TypeScript/TSX/JavaScript、Python、Go、Rust 与 C/C++ 的零 LLM 静态解析提供 `ctx.canvas`。`@deepseek-ai/dsh-canvas-indexer` 将仓库确定性地划分为 `L1` 接口约定区块，构建 `L2` 模块骨架与 `L3` 控制流大纲（将超过 `segmentFunctionOverLines` 的函数切分为 `seg:*@k` 分段），按需从磁盘实时读取 `L4` 源码行，并按变更文件增量更新，同时将过期的祖先摘要标记为 `~stale`。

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

挂载 `@deepseek-ai/dsh-canvas-indexer`，为 `@deepseek-ai/dsh-tool-canvas` 或编程调用方提供 `ctx.canvas`。

```yaml
- id: canvas-indexer
  name: '@deepseek-ai/dsh-canvas-indexer'
  config:
    segmentFunctionOverLines: 150
    maxSourceTokens: 3000
```

默认情况下，每个工作区的派生 SQLite 索引通过 `dshCachePath` 存放在 `$DSH_HOME/cache/canvas/<workspace-key>/canvas.db` 下，保持目标 Git 工作树干净。可设置 `storeDir` 更改索引目录，或设为 `':memory:'` 用于临时测试运行。每个数据库文件均写入 `CANVAS_SQLITE_APPLICATION_ID`（`0x44534843`）；打开非空外部数据库文件会以 `CANVAS_STORAGE_CORRUPT` 安全拒绝。

### 配置

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-canvas-indexer)列出了全部配置键、默认值与约束。

### 扩展语言后端与 LSP 增强

内置后端覆盖 `.ts`、`.tsx`、`.mts`、`.cts`、`.js`、`.jsx`、`.mjs`、`.cjs`、`.py`、`.pyi`、`.pyw`、`.go`、`.rs`、`.c`、`.h`、`.cc`、`.cpp`、`.cxx`、`.hh`、`.hpp`、`.hxx` 及 `CMakeLists.txt`／`.cmake` 构建目标声明。工作区消解器支持跨包 `package.json` `exports`、`tsconfig.json` `paths`、Python 点分包路径、Rust `crate::`/`super::` 模块、Go 模块路径、C/C++ 头文件根目录与 CMake 目标链接。外部插件调用 `ctx.canvas.registerLanguageBackend(backend)` 即可通过 `ctx.effect()` 可逆注册更多扩展名，并在调用方插件纤维卸载时自动注销。当设置 `enableLspEnrichment: true` 且已挂载 `ctx.lsp` 时，带接收者的调用点查询 `goToDefinition` 补齐跨文件 `calls` 边。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

- **按文件增量事实缓存。** `indexed_files` 保存 `(mtime_ms, size_bytes, content_hash, facts_json)`。未修改的文件在后续 `ensureIndexed` 或 `updatePaths` 调用中跳过重新解析，`nodes` 与 `nodes_fts` 行仅在节点的 Merkle `subtreeHash` 或 `stale` 标记变化时更新。
- **显式子包边界保留与社区聚类。** 清单声明的 `packageRoots`（`package.json`、`pyproject.toml`、`go.mod`、`Cargo.toml`、`CMakeLists.txt`）绝不向上合并进父目录，而无子包清单的扁平仓库通过确定性加权模块度社区聚类切分，避免退化为单框 `blk:root`。

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `CanvasIndexerService`、配置校验、PPR `focus`/`computeAttention`、`getSubgraph` 与摘要合成 |
| [`src/workspace-resolver.ts`](src/workspace-resolver.ts) | 跨包与跨根目录导入说明符消解（`package.json`、`tsconfig.json`、Python、Go、Rust、C/C++、CMake） |
| [`src/ppr.ts`](src/ppr.ts) | 在带权有向图边上执行确定性 Personalized PageRank 幂迭代计分 |
| [`src/facts.ts`](src/facts.ts) | 语言无关 `FileFacts`、token 估算与 `seg:*@k` 切分器 |
| [`src/scanner.ts`](src/scanner.ts) | 注释／字面量掩码、星号装饰与许可证横幅过滤及花括号平衡函数体扫描 |
| [`src/backends/typescript.ts`](src/backends/typescript.ts) | 基于 TypeScript Compiler AST 的 TS/TSX/JS/JSX 提取器 |
| [`src/backends/python.ts`](src/backends/python.ts) | Python 缩进、文档字符串、`__all__` 与星号导入提取器 |
| [`src/backends/c-family.ts`](src/backends/c-family.ts) | Go、Rust 与 C/C++ 静态事实提取器 |
| [`src/backends/cmake.ts`](src/backends/cmake.ts) | `CMakeLists.txt`／`.cmake` 构建目标、源文件、头文件目录与 `target_link_libraries` 提取器 |
| [`src/graph-builder.ts`](src/graph-builder.ts) | 子包边界保留、社区聚类、跨文件连接、接口约定与 Merkle 哈希 |
| [`src/sqlite-store.ts`](src/sqlite-store.ts) | `node:sqlite` WAL + FTS5 持久化（`CANVAS_SQLITE_SCHEMA_VERSION = 2`）、混合检索与 BFS 跳数距离 |
| [`src/render.ts`](src/render.ts) | 按注意力排序的 L0/L1 系统地图、`boundary`/L2/L3/L4 展开与多跳追踪格式化 |

- **差量提交。** `commitGraph` 将 `nodes`、`module_blocks`、`edges`、`block_links`、`hyperedges` 与已存行逐一比对，只写入发生变化的行，避免单文件编辑重写未改动数据。
- **复用会话路由的摘要合成。** `refreshSummaries` 优先使用配置的 `summaryProvider`/`summaryModel`，未配置时可接受调用方从当前会话传入的 `fallbackRoute`。

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [代码画布子系统](../../../docs/subsystems/canvas.zh.md)——`ctx.canvas` 类型与生成的 Cordis API。
- [`@deepseek-ai/dsh-canvas`](../canvas/README.zh.md)——抽象 seam 与错误代码。
- [`@deepseek-ai/dsh-tool-canvas`](../tool-canvas/README.zh.md)——消费本提供方的面向模型 `canvas_focus` 与 `canvas_note` 工具。

-----

<a id="model-experience"></a>
## 模型体验

间接，通过 `dsh-tool-canvas` 与 `dsh-canvas-context` 查询本提供方的 `focus`、`computeAttention` 与 `getSnapshot` 方法并将结果渲染给模型。

#### KV Cache 影响

无直接失效影响；`getSnapshot` 在固定索引 `version` 与注意力排序下产出确定性的 L0/L1 地图文本，使系统提示消费方保持前缀稳定。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **无 LSP 时的局部对象方法调用**——静态解析可消解直接函数调用、同类 `this`/`self` 方法、导入的静态调用与命名空间导入，而动态接收者方法调用（`obj.run()`）需开启 `enableLspEnrichment: true` 并挂载 `ctx.lsp` 提供方。
- **LLM 摘要需要可用路由**——在调用 `setSummary` 或在挂载 `ctx.llm` 且具备 `summaryProvider`/`summaryModel` 或会话 `fallbackRoute` 后调用 `refreshSummaries` 之前，`blk:*` 接口约定默认使用过滤横幅后的静态文档字符串提取。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
