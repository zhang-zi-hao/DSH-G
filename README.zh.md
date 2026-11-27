# DeepSeek Harness

[English](README.md) | 中文

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 开发的开源 agent harness（智能体框架）。

它构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 多分辨率代码画布（`dsh-canvas` / DSH-G）

本仓库在 DeepSeek Harness 基础上扩展了实验性的**多分辨率代码画布（Multi-Resolution Code Canvas）**插件栈（`packages/experimental/*canvas*`），面向长序列代码理解与跨文件编辑场景，在可控上下文预算内实现「按需下钻 + 用完即折叠回收」。

### 架构与包组成

| 包名 | 角色 | 核心能力 |
|---|---|---|
| [`@deepseek-ai/dsh-canvas`](packages/experimental/canvas/README.zh.md) | Service Definition | 品牌化 `CanvasNodeId` / `CanvasHyperedgeId`、5 级 LOD（`sys:` → `blk:*` → `mod:*` → `sym:*` → `seg:*@k`）、`canvas/snapshot` 与 `canvas/note` 会话事件、`canvasView` 投影契约与 `CanvasTrajectory` 轨迹类型 |
| [`@deepseek-ai/dsh-canvas-indexer`](packages/experimental/canvas-indexer/README.zh.md) | Service Provider | 支持五大语言族（**TypeScript/TSX/JS、Python、Go、Rust、C/C++**）、确定性 `blk:*` 分区、可选 `ctx.lsp` 跨文件调用增强、`$DSH_HOME/cache/canvas/` 下 `node:sqlite` WAL + FTS5 差量存储、Merkle `subtreeHash` / `~stale` 失效传播与自底向上 L1→L0 摘要刷新 |
| [`@deepseek-ai/dsh-canvas-context`](packages/experimental/canvas-context/README.zh.md) | 运行时上下文引擎 | 前缀稳定的 `<canvas-map>`（`interpolate: false`）、基于 `SurfaceOp.replace` + `compaction/prune` 的历史 `tool/result` 影子计价回收、低频批量淘汰与冷却步数（`evictCooldownSteps: 6`、`90% → 50%` 滞回）保护 KV Cache、L4 编辑守卫与小窗 `read` 自动行覆盖登记、Native 与 PTC（`tools/ptc-dispatch-log`）大输出改写 |
| [`@deepseek-ai/dsh-tool-canvas`](packages/experimental/tool-canvas/README.zh.md) | 模型工具与 Skill | 5 个正交导航工具（`canvas_search`、`canvas_unfold`、`canvas_fold`、`canvas_trace`、`canvas_view`）、纯函数 Host 展示卡片与内置 `canvas-navigation` 导航 Skill |
| [`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.zh.md) | Web 右侧栏面板 | Host Typert Remote（`ctx.canvasPanel`）+ 右侧栏 `code-canvas` 标签页，支持 `canvasView` 投影实时订阅、L0/L1 区块拓扑 SVG、人工展开/折叠/钉住/笔记交互与 8 语种文案 |
| [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.zh.md) | 可选实验组合包 | 一键组合全部 4 个运行时与 UI 插件（`cordis.patch.yml`），与默认产品配置零耦合 |

### 快速体验代码画布

```sh
pnpm install
pnpm run build

# 启动带代码画布右侧栏的 Web UI
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml

# 在 headless 模式下挂载多分辨率代码画布执行任务
pnpm dsh --profile headless --patch packages/experimental/canvas-bundle/cordis.patch.yml "审计并重构目标模块"
```

### 真实会话基准实测（`workbuddy-ai/deepseek-v4.1-flash-sg`）

- **中等规模代码库（`bench-indexer`，9 个 TS 文件 / 213 KB）**：Canvas 12K 将峰值上下文从 **89,975 压降至 41,628 tokens（-53.7%）**，累计新输入从 **142,031 压降至 33,745 tokens（-76.2%）**，总 Token 消耗下降 **31.3%**（详见 [ab-report.md](docx/canvas-bench/ab-report.md)）。
- **大规模多包代码库（`dsh-large`，47 个包 / 282 个 TS 文件 / 55,431 行 / ~609K 原始 tokens）**：完整 **A–E 五组消融** 5/5 全部通过；紧预算 E 组在 90 步超长会话中将峰值上下文稳控在 **51,421 tokens（较 C 组 -49.9%、较 A 组 -30.0%）**，累计真实回收 64.6K tokens。D 组引入**低频批量淘汰 + 6 步冷却**后，总 Token 消耗下降 **27.9%（2.07M → 1.49M）**、累计新输入下降 **21.7%**、步数减少 **20.8%（48 → 38）**、峰值上下文降至 **60,602 tokens**（详见 [large-ae-report.md](docx/canvas-bench/large-ae-report.md)）。
- **工程门禁**：全部 6 个画布包通过 **45/45 单元测试与 100% 逐文件 V8 覆盖率**、`oxlint` 0 警告 0 错误与全量 10 门禁 `pnpm run build`。子系统文档见 [docs/subsystems/canvas.zh.md](docs/subsystems/canvas.zh.md)。

## 开发者预览

DeepSeek Harness 处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

### 通过 `npm` 运行

安装 `Node.js`，然后运行：

```sh
npx @deepseek-ai/dsh web
```

该命令默认会在 `http://127.0.0.1:3080` 启动 Web UI，本机启动时还会用默认浏览器打开页面。通过 SSH 启动时只打印宿主机 URL，因为本地转发地址由 SSH 客户端或编辑器持有。传入 `--no-open` 可仅运行服务器而不打开浏览器。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

<a id="run-from-source"></a>

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，不会重新构建。

## 社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
