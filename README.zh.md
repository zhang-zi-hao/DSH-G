# DeepSeek Harness

[English](README.md) | 中文

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 基于 [Cordis](https://github.com/cordiverse/cordis) 构建的开源**一切皆插件**智能体框架（设计论文见 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)）。

本仓库在 `dsh` 之上扩展了**多分辨率代码画布（`dsh-canvas` / DSH-G）**实验插件栈（`packages/experimental/*canvas*`），将传统一维滑动文本流升级为分级代码图（`L0`–`L4`）、个性化 PageRank 软注意力场、保 KV-Cache 的 Epoch 可逆粗化、确定性改后测试验收、离线反事实策略回放与人机双向共驾画布。

文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 基准实测

### 端到端代码任务评测

在同一仓库快照、同一客观判分套件（`vitest` 断言）与同一模型（`deepseek-v4.1-flash-sg`）下，对比原生 `dsh` 与挂载 [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.zh.md) 的表现：

| 评测基准 | 指标 | 原生 `dsh` | `dsh` + 代码画布 | 变化 |
| --- | --- | ---: | ---: | ---: |
| 47 包跨包重构与审计（282 个 TS 文件） | 客观断言通过率 | 7/7 | 7/7 | — |
| 47 包跨包重构与审计 | 推理步数 / 墙钟耗时 | 29 / 140.97 s | **21 / 64.32 s** | **-27.6% / -54.4%** |
| 47 包跨包重构与审计 | 未缓存输入 / 累计总 Token | 115.8K / 2.20M | **67.4K / 1.14M** | **-41.8% / -48.0%** |
| 402 包 5 轮长程演进（`>80K` 上下文，7,267 文件） | 隐藏 `vitest` 断言 | 24/25（96%） | **25/25（100%）** | **+4.0 pt** |
| 402 包 5 轮长程演进 | 峰值上下文窗口 | 505.1K | **320.4K** | **-36.6%** |
| 402 包 5 轮长程演进 | 累计总 Token / 总耗时 | 86.59M / 47.5 m | **59.13M / 43.5 m** | **-31.7% / -8.4%** |
| 402 包 5 轮长程演进 | 第 5 轮跨子系统联调耗时 | 842.3 s | **618.2 s** | **-26.6%** |

### 热核微基准与离线缓存门禁

在本地 Node.js（`win32`，`warmup=10`，`iterations=60`）下通过 [`bench-hotkernels.mjs`](docx/canvas-bench/bench-hotkernels.mjs) 与 [`benchmark-prompt-cache.ts`](docx/canvas-bench/benchmark-prompt-cache.ts) 实测：

| 套件 / 核函数 | 测量对象 | 实测结果 |
| --- | --- | --- |
| `ppr`（`computeAttention`） | CSR `Float64Array` 个性化 PageRank 扩散激活 | 中位 **0.12 ms** |
| `codingChecks` | 提示词验收命令提取与改后回执失效 | 中位 **0.09 ms** |
| `trajectory` | `CanvasTrajectory` 增量轨迹累加 | 中位 **0.13 ms** |
| `replayOptimizer` | 离线反事实 Epoch 策略回放与零回归判定 | 中位 **0.22 ms** |
| `enforceBudget` | KV-Cache 摊还式 Epoch 粗化规划 | 中位 **0.30 ms** |
| `layout` | 稠密类型数组 Sugiyama DAG 重心布局 | 中位 **0.30 ms** |
| `projectChecks` | 零子进程工作区清单与锁文件检查发现 | 中位 **0.35 ms** |
| Prompt Cache 门禁（离线） | 前台续问缓存命中率 vs 后台摘要命中率 | **94.8%** vs **8.6%**（5/5 不变量） |

## 工作方式

- **多分辨率代码图（`L0`–`L4`）与静态 `project_checks`**：将 TypeScript/TSX/JS、Python、Go、Rust、C/C++ 与 `CMakeLists.txt` 编译为分级代码图（`sys:` → `blk:*` → `mod:*` → `sym:*` → `seg:*@k`），持久化于 `node:sqlite` WAL + FTS5。零子进程静态扫描清单发现测试与构建命令及锁文件冲突，直接挂载至 `L1` 区块契约。
- **查询条件化 PPR 软注意力场**：自动从用户提示、目标待办、原生 `read`/`edit`/`write` 调用与终端栈帧采集种子，计算连续图注意力 $a_t(v) \in [0, 1]$，不阻塞原生编辑工作流。[`canvas_focus`](packages/experimental/tool-canvas/README.zh.md) 一步组装 `L4`→`L1` 多分辨率视锥切片。
- **保 KV-Cache 的 Epoch 可逆粗化**：静态 `systemPrompt.section` 全程逐字节锁定（`systemMessageCount = 1`），动态 `<canvas-map>` 经 `systemPrompt.context` 带滞回更新，`epochTriggerTokens` 按模型窗口自适应缩放（128K/256K 与 1M 差异化水位），并由 `selectAmortizedSurfaceCut` 仅在回收净收益摊平后缀重算成本时将冷 `L4` 源码可逆降级为 `L2`/`L1` 骨架。
- **哈希锚定记忆与 Merkle `~stale` 追踪**：[`canvas_note`](packages/experimental/tool-canvas/README.zh.md) 将架构不变量锚定到节点 `subtreeHash`，免于长程压缩冲刷；底层文件改动即翻转 `stale: true`，避免静默信任过期摘要。
- **确定性改后验收与证据门控恢复**：从用户指令提取显式验收命令（过滤否定、示例与 shell 元字符子句），并在任意后续文件编辑或非只读 shell 执行后自动使旧测试绿灯失效。跨任务编辑恢复仅传递类型化结果（`missing_anchor` / `ambiguous_anchor`），需经独立任务对照胜出才激活，遇反例自动停用。
- **离线反事实回放与训练飞轮**：增量导出 `CanvasTrajectory`，并直接基于录制日志（`session.v4.jsonl.zstd` 或 JSONL）对候选 Epoch 策略做离线反事实回放，仅在历史零回归时晋级。
- **小模型（`<70B`）Harness 适配与双时钟看门狗**：自动识别紧凑／本地模型（`modelProfile: 'auto' | 'small' | 'standard'`），确定性裁剪模型侧 JSON Schema 冗长描述并在宿主端保留完整校验，收紧聚焦预算；后台摘要刷新接入语义 JSON 进展看门狗，忽略网关空白保活心跳。
- **交互式 Web 代码画布**：[`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.zh.md) 提供语义缩放 Sugiyama DAG、实时注意力热力图、`~stale` 与 `checks` 徽标，以及覆盖 8 语种的无竞态人机双向共驾（聚焦 / 钉住 / 折叠 / 笔记）。

## 架构与包组成

| 包名 | 角色 | 核心能力 |
| --- | --- | --- |
| [`@deepseek-ai/dsh-canvas`](packages/experimental/canvas/README.zh.md) | Service Definition | 品牌化 `CanvasNodeId` / `CanvasHyperedgeId`、5 级 LOD、`CanvasBlockContract` 上的 `CanvasProjectCheck`、零核心侵入 `plugin:canvas/*` 记录、`canvasView` 投影与 `CanvasTrajectory` 类型 |
| [`@deepseek-ai/dsh-canvas-indexer`](packages/experimental/canvas-indexer/README.zh.md) | Service Provider | 五大语言族 + `CMakeLists.txt`、跨包与跨根消解、加权模块度聚类、零子进程 `project-checks`、CSR `Float64Array` PPR、`node:sqlite` WAL + FTS5 与复用会话路由的 L1→L0 摘要 |
| [`@deepseek-ai/dsh-canvas-context`](packages/experimental/canvas-context/README.zh.md) | 运行时上下文引擎 | `<canvas-map>` 滞回注入、PPR 种子采集、窗口自适应 Epoch 压缩、`coding-checks` 改后失效、`replay-optimizer`、类型化 `recovery-rules`、`<70B` `model-profile` 与 `progress-watchdog` |
| [`@deepseek-ai/dsh-tool-canvas`](packages/experimental/tool-canvas/README.zh.md) | 模型工具与 Skill | 支持小模型 Schema 裁剪的 `canvas_focus` 与 `canvas_note` 原语、纯函数 Host 展示卡片与内置 `canvas-navigation` Skill |
| [`@deepseek-ai/dsh-client-ui-canvas`](packages/experimental/client-ui-canvas/README.zh.md) | Web 右侧栏面板 | Host Typert Remote（`ctx.canvasPanel`）、稠密类型数组 Sugiyama DAG、语义下钻、实时 PPR 热力图、`checks`/`~stale` 徽标与 8 语种人机双向共驾 |
| [`@deepseek-ai/dsh-canvas-bundle`](packages/experimental/canvas-bundle/README.zh.md) | 可选实验组合包 | 单一 `cordis.patch.yml` 组合全部运行时与 UI 画布插件，与默认配置零耦合 |

子系统参考文档见 [docs/subsystems/canvas.zh.md](docs/subsystems/canvas.zh.md)。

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

如需从仓库源码运行（可选挂载代码画布）：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build

# Standard Web UI
pnpm dsh web

# Web UI with the interactive Code Canvas sidebar panel
pnpm dsh web --patch packages/experimental/canvas-bundle/cordis.patch.yml

# Headless task with Multi-Resolution Code Canvas enabled
pnpm dsh --profile headless --patch packages/experimental/canvas-bundle/cordis.patch.yml "Audit and refactor the target module"
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，不会重新构建。

## 验证与基准

全部 5 个活跃实验性画布包均通过逐文件 100% V8 语句／分支／函数／行覆盖率、`oxlint`、严格 TypeScript、零 `jscpd` 克隆与中英双语文档校验：

```sh
# Unit tests with 100% per-file V8 coverage across all canvas packages
pnpm vitest run --coverage packages/experimental/canvas packages/experimental/canvas-indexer packages/experimental/canvas-context packages/experimental/tool-canvas packages/experimental/client-ui-canvas

# Build, lint, and clone detection
pnpm run build
pnpm run lint
pnpm run duplication

# Offline KV-cache regression gate (no API key required)
node --import tsx/esm docx/canvas-bench/benchmark-prompt-cache.ts

# Offline counterfactual Epoch policy replay (synthetic corpus or --input <file.zstd|jsonl>)
node --import tsx/esm docx/canvas-bench/run-counterfactual-replay.ts

# Hot-kernel microbenchmarks
node docx/canvas-bench/bench-hotkernels.mjs
```

## 持久化与边界

- **零核心会话侵入**：画布快照与笔记以 `plugin:canvas/*` 记录写入会话日志并投影至 `canvasView`，与默认 `dsh` 会话和配置完全解耦。
- **工作区路径隔离**：源码读取、增量路径刷新与静态 `project_checks` 统一通过 `realpath` 与 `isPathOutsideRoot` 校验，阻断符号链接与父目录越界，同时保留合法的工作区内点前缀路径。
- **源码面与产物面分离**：静态校验与单元测试直接解析工作区 `src/`；构建后的运行时与 CLI 消费 `pnpm run build` 生成的 `lib/` 产物。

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
