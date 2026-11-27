# DeepSeek Harness 项目深度分析与多分辨率代码画布（`dsh-canvas`）落地计划

> 本文档结合当前仓库（`deepseek-harness` `v0.2.3-alpha.2`）的真实源码架构，以及 AWS Quick「长序列代码理解的多分辨率框架方案」对话沉淀的 4 份设计资产（[多分辨率代码画布方案.md](file:///D:/pythonproject/2/docx/多分辨率代码画布方案.md)、[dsh-canvas 接口草案.ts](file:///D:/pythonproject/2/docx/dsh-canvas%20接口草案.ts)、[M1 索引器说明.md](file:///D:/pythonproject/2/docx/M1%20索引器说明.md)、[M2 模拟会话记录.md](file:///D:/pythonproject/2/docx/M2%20模拟会话记录.md)），输出从原型经验到仓库工程化落地的完整实施计划。

---

## 一、DeepSeek Harness（`dsh`）项目全面分析

### 1.1 架构本质：无特权内核的全插件 Cordis Agent Harness

`deepseek-harness` 是基于自研/定制版 [Cordis](file:///D:/pythonproject/2/vendor/README.md) 插件框架构建的全插件化 Agent 运行底座（Node `^24.22.3 || >=26.13.1`，全仓纯 ESM `"type": "module"`，包作用域统一为 `@deepseek-ai/dsh-*`）。

- **无特权内核**：模型适配器（`ctx.llm`）、工具注册与调度管线（`ctx.tools`）、系统提示词组装（`ctx.systemPrompt`）、只追加会话日志（`ctx.sessions`）乃至主循环本身（`ctx.agentLoop`）全部是平等挂载的 Cordis 插件，所有注册均为可逆副作用（`ctx.effect()` / `ctx.on()`），支持卸载回滚与 HMR。
- **分层组装（Profiles & Bundles）**：
  - 应用仅允许通过 `dsh` CLI 的命名 Profile 启动（`web`、`headless`、`sdk`、`sdk-minimal`、`acp`，以及桌面端保留的 `desktop`），由 [verify-application-entrypoints.ts](file:///D:/pythonproject/2/scripts/verify-application-entrypoints.ts) 强门禁校验，**禁止新增绕过 `dsh` 的独立可执行入口**。
  - `dsh-base` 提供共享基础层；新能力或评估期能力通过 `packages/experimental/*` 下的 **Optional Official Bundle**（`dsh.bundle.patch: "./cordis.patch.yml"`）按需叠加，既可在 Web/Desktop 的 Plugins 页面一键开关，也可通过 `--patch` 注入到 `headless` / `sdk` 评测流中，与默认产品保持严格依赖隔离（`verify-default-product-isolation`）。
- **三角色能力接缝（Capability Seam）**：
  - 每个可替换能力均拆分为 **Service Definition（接口与事件声明）** / **Service Provider（具体实现后端）** / **Consumer（消费方，如模型工具或 UI 面板）**。扩展插件只依赖 Service Definition（如依赖 `dsh-agent` 而非具体的 `dsh-agent-loop`）。

### 1.2 核心回合流水线（Turn & Step Lifecycle）与状态铁律

对照 [docs/architecture.md](file:///D:/pythonproject/2/docs/architecture.md) 与 [packages/core/session/src/types.ts](file:///D:/pythonproject/2/packages/core/session/src/types.ts)，一个 Turn 包含 0 到多个 Step（每次模型调用 + 工具批处理为 1 个 Step）：

```mermaid
flowchart TD
  TS["turn/start"] --> CLAIM["认领输入 + 快照 ModelSelection + 组装 SystemPrompt 与步级准入工具"]
  CLAIM --> PRE["agent/pre-step (waterfall): 预算检查 / 压缩 / 注入裁剪"]
  PRE --> SS["step/start"]
  SS --> REQ["agent/request -> prepareCall -> 提交 system/message 与 user/message"]
  REQ --> HIST["deriveMessages(): 从 Session 日志纯函数推导模型可见历史"]
  HIST --> LLM["llm/stream -> assistant/message"]
  LLM --> TOOL["tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*"]
  TOOL --> PTC["(PTC 模式附加) tools/ptc-dispatch-log 处理子调用日志副本"]
  PTC --> SE["step/end (若仍欠请求或新输入到达则进入下一 Step)"]
  SE --> TE["agent/turn-stopping -> turn/end"]
```

仓库有三条直接决定 `dsh-canvas` 成败的核心工程铁律：

1. **模型可见 ⟺ 已记录（Model-visible ⟺ Logged）**：
   - 任何进入模型请求的内容必须能从 `SessionEvent` 只追加日志 100% 重建，严禁依赖进程内存中的隐藏可变状态。
   - 会话事件严格区分为两类：
     - **Surface 事件（`SurfaceEventType`）**：`system/message`、`developer/message`、`user/message`、`assistant/message`、`tool/result`。它们直接构成模型可见消息序列（`session.surface`），追加时必须携带 `surfaceOp: 'append' | { op: 'replace', startSeq, endSeq }`。
     - **非 Surface 日志事件（Log-only Events）**：如 `compaction/*`、`hook/*` 以及我们将引入的 `canvas/*`。它们不能携带 `surfaceOp`，不会直接变成对话消息，用于驱动状态折叠与审计。若标记 `ignorable: true`，则在未挂载该实验插件的读取器中也可安全跳过而不阻塞会话恢复。
2. **双投影体系（状态折叠投影 vs. 消息表面改写）**：
   - `ctx.sessionProjections`（[@deepseek-ai/dsh-session-projection](file:///D:/pythonproject/2/packages/session/session-projection/src/index.ts)）：纯同步函数（`init` + `apply` + Zod `stateSchema` + 可选 `wire.view`），要求**全值事件规则（Whole-value event rule）**——承载状态的事件应携带变更后的完整状态或自描述快照，供 Host 同步读取（`handle.stateOf(session)`）及浏览器端实时订阅（`SessionProjectionMap`）。
   - **表面节点替换（`SurfaceOp.replace` + Shadow-Price 协议）** 与 **`@messageProjection`（`ctx.sessions.registerMessageProjection`）**：用于改写已有历史消息的模型可见内容（详见第二章 2.2 节关键选型）。
3. **双平面构建与全量工程门禁**：
   - 源码平面（Source Plane，tsconfig `paths` 直指 `src/*.ts`）与产物平面（Artifact Plane，`lib/` + `tsdown` 打包）严格分离；Host 包注册于 `tsconfig.host.json`，Client 包注册于 `tsconfig.client.json`。
   - 门禁要求：`packages/*/*/src` 单文件测试覆盖率 100%（`test:coverage`）、无新增 `as unknown`、所有导出具备含 `@param`/`@returns` 的 JSDoc（`verify-export-jsdoc`）、持久化类型变更需通过 `pnpm run persistence-changes` 登记双语兼容性说明（`verify-persistence-changes`）、客户端文案必须走多语言字典（`verify-client-ui-i18n`）。

---

## 二、AWS Quick 既有经验复盘与仓库真实接口对齐（Gap Analysis）

在 AWS Quick 对话及 `docx/` 下的四份产物中，已经完成了极高价值的理论推演与 Python 原型验证：
- **M1 原型（`canvas_indexer.py`）**：在 `networkx`（289 文件 / 12.1 万行）上验证了 5 级 LOD（L0 系统地图 → L1 ETM 区块契约 → L2 模块骨架 → L3 符号控制流大纲与长函数分段 `seg:` → L4 磁盘实时源码行），全库 115 万 token 压缩至 L0/L1 地图仅 ~2.5K token（470 倍），全量静态建图 4.5s、增量更新 1.5s。
- **M2 原型（`canvas_sim.py`）**：在 15 轮多跳定位与编辑模拟中验证了核心闭环——若工具输出原样堆积，`raw_tokens` 达 **23,951**（仅一次 `read_file digraph.py` 即占 13,537 token）；引入**大输出拦截改写 + 编辑前 L4 守卫 + 预算软降级 + 旧展开结果折叠回收**后，最终模型可见 `projected_tokens` 压降至 **4,690**（降低 80.4%），且事件日志重放与跨进程恢复逐字节一致（`replay_ok: true`, `resume_ok: true`）。

将 [dsh-canvas 接口草案.ts](file:///D:/pythonproject/2/docx/dsh-canvas%20接口草案.ts) §8 的假设接口与当前仓库源码逐项比对，识别出 **7 处关键工程差异与升级点**：

| 维度 | AWS Quick 草案假设（`docx/`） | 当前 `dsh` 仓库真实机制 | 落地修正方案 |
|---|---|---|---|
| **1. 包组织与命名** | 顶层直接建 4 个 `dsh-canvas-*` 包 | 新评估能力须置于 `packages/experimental/*`，且**禁止**使用旧版 `dsh-experimental-*` 前缀，须使用无前缀 `@deepseek-ai/dsh-*` 并登记到 [experimental-package-policy.ts](file:///D:/pythonproject/2/scripts/experimental-package-policy.ts) | 采用实验子树 + 无前缀包名 + `canvas-bundle` 可选官方 Bundle，未来晋升正式分组零改名成本 |
| **2. 已折叠内容的上下文回收** | §8 草案仅写 `renderDelta` 追加消息；M2 模拟则发现必须把早期 `canvas_unfold`/`read` 大输出从模型上下文中缩减为占位符 | `ctx.sessionProjections` 只做状态折叠，不改写消息历史。改写历史有两条原生路径：<br>① `SurfaceOp.replace` + `compaction/prune`（[ToolResultPruner](file:///D:/pythonproject/2/packages/compaction/compaction-tool-result-pruner/src/index.ts) 模式）<br>② `@messageProjection`（[image-offload](file:///D:/pythonproject/2/packages/compaction/compaction-image-offload/src/projection.ts) 模式，卸载插件会锁死缓存读取） | **优先采用 `SurfaceOp.replace` + `compaction/prune` 影子计价协议**：折叠/淘汰节点时，将其关联的旧 `tool/result` 表面节点替换为含 `CanvasNote` 的单行占位符；既保留人类聊天记录（append-origin 不变），又原生兼容 `ctx.tokenMeter` 与离线读取器，且禁用插件后会话仍可正常打开 |
| **3. System Prompt 稳定前缀与模板转义** | `ctx.systemPrompt.section('canvas-map', () => ...)`，担忧缺少按会话隔离 | [SystemPrompt](file:///D:/pythonproject/2/packages/core/system-prompt/src/index.ts) 的 `text: (ctx: AssembleContext) => string` 原生接收 `ctx.session`，但默认开启严格 `{{var}}` 插值（源码注释含 `{{...}}` 会抛异常！） | 注册 `PromptSection` 时**必须显式设置 `interpolate: false`**，通过 `ctx.workingDirectory.get(context.session)` 定位工作区索引；同一 `indexVersion` 返回逐字节一致文本，100% 命中提供商 KV Cache |
| **4. 项目级作用域与存储位置** | 担忧 `dsh` 无项目作用域，默认把 SQLite 写在 `<repo>/.dsh-canvas/canvas.db` | 仓库已有 `ctx.workingDirectory`（单点目录权威，支持 Worktree 切换）及内置 `node:sqlite`（`DatabaseSync` + FTS5，零原生编译依赖）；写 `<repo>/.dsh-canvas` 会污染用户 Git 工作树并干扰 `dsh-deliverables` 变更检测 | 使用 Node 内置 `node:sqlite`；默认将索引库按规范化工作区路径哈希存放在 `$DSH_HOME/cache/canvas/<workspace-key>/canvas.db`（支持配置覆盖），彻底避免污染目标仓库工作树 |
| **5. 工具名、编辑守卫与 PTC 模式兼容** | 拦截 `read_file` / `write_file`；只监听 `tools/pre-execute` 和 `tools/post-execute` | 内置工具真实名称为 `read`、`write`、`edit`、`apply_patch`（`tool-fs`）、`str_replace_editor` 和 `glob`、`grep`（`tool-fs-search`）；且 **PTC 模式（`run_code`）** 下子工具通过 `exec.parent` 与 `tools/ptc-dispatch-log` 记录（见 [spill-policy](file:///D:/pythonproject/2/packages/spill/spill-policy/src/index.ts)） | 守卫覆盖全部内置文件修改工具（含 Native 与 PTC 子调用）；大输出改写同时挂载 `tools/post-execute` 与 `tools/ptc-dispatch-log`，并与 `dsh-fs-observation-policy`（先读后改版本校验）协同 |
| **6. Token 计量与自动压缩协同** | 按 `字符数 / 3.6` 自行估算，考虑直接替换 `dsh-compaction-basic` | 仓库已有统一计量服务 `ctx.tokenMeter`（[@deepseek-ai/dsh-token-meter](file:///D:/pythonproject/2/packages/llm/token-meter/README.md)），`dsh-compaction-basic` 在 `agent/pre-step` 和 `context-overflow` 时测量表面压力 | 画布节点预算与 `ctx.tokenMeter.estimateMessage` 对齐；在 `agent/pre-step` 中**画布软调度先于 `compaction-basic` 运行**（`prepend: true`），优先通过降级冷节点释放上下文，使常规对话几乎不再触发破坏性的整段摘要压缩，同时保留 `compaction-basic` 作为极端超限兜底 |
| **7. 前端画布面板槽位** | 挂载为 `main` 主面板（会遮挡并替换掉左侧/中间的聊天主视图） | `client/ui-sidebar-right` + `ui-dockkit` 原生提供**按会话隔离的可分屏、可悬浮、可一键全屏的右侧停靠栏**（`ctx.sidebarRightTabs` + `sidebar.right.pane.tab`） | 注册为右侧栏一级 Tab 类型（支持与对话**左右同屏联动**实时观察模型展开/折叠轨迹，也可点击面板顶栏自带全屏按钮切换为全视口无限画布） |

---

## 三、总体目标架构与包拓扑设计

遵循 `dsh` 的 **Capability Seam（能力接缝）** 与 `packages/experimental/AGENTS.md` 规范，在 `packages/experimental/` 下规划 **6 个职责正交的包**（5 个功能包 + 1 个组合 Bundle）：

```mermaid
flowchart LR
  subgraph Bundle["@deepseek-ai/dsh-canvas-bundle (Optional Official Bundle)"]
    direction TB
    DEF["@deepseek-ai/dsh-canvas<br/>(Service Definition + 数据模型 + SessionEventMap + Projection)"]
    IDX["@deepseek-ai/dsh-canvas-indexer<br/>(Service Provider: tree-sitter/SCIP/LSP + node:sqlite 图与 FTS5)"]
    CTX["@deepseek-ai/dsh-canvas-context<br/>(Policy & Engine: SystemPrompt 地图 + Pre-step 软调度 + 编辑守卫 + 结果改写)"]
    TOOL["@deepseek-ai/dsh-tool-canvas<br/>(Consumer: 5 个模型工具 + 纯函数 UI Presenter)"]
    UI["@deepseek-ai/dsh-client-ui-canvas<br/>(Host Typert Remote + 右侧栏/全屏交互式画布面板)"]
  end

  IDX -->|实现 ctx.canvasStore & ctx.canvasIndexer| DEF
  CTX -->|消费| DEF
  TOOL -->|消费| DEF
  UI -->|订阅 SessionProjection & Typert RPC| DEF
```

### 3.1 各包职责、类型面（Host / Client）与 `ctx` 键

| 包目录 | NPM 包名（无前缀登记） | 编译面 | 核心职责与暴露服务 |
|---|---|---|---|
| `packages/experimental/canvas` | `@deepseek-ai/dsh-canvas` | Host（含纯类型 `./types` 供 Client 共享） | **Service Definition**：定义 `LOD`、`NodeId`（`Branded<'CanvasNodeId'>`）、`CanvasNode`、`BlockContract`、`CanvasGraphStore`、`CanvasIndexer`、`CanvasEventMap`（扩展 `SessionEventMap`）及 `SessionProjectionMap['canvasView']` 折叠定义；提供 `ctx.canvas` 协调服务 |
| `packages/experimental/canvas-indexer` | `@deepseek-ai/dsh-canvas-indexer` | Host | **Service Provider**：首批内置 **TypeScript/TSX/JavaScript、Python、Go、Rust、C/C++** 五大语言家族静态解析（TypeScript Compiler AST + 词法/结构化语法分析器 + 可插拔 `CanvasLanguageBackend` 与可选 `ctx.lsp` 跨文件增强）；使用 `node:sqlite`（含按文件增量缓存落库与 FTS5 混合检索）按工作区维护图存储（默认 `$DSH_HOME/cache/canvas/<workspace-hash>/canvas.db`）；监听文件变更标记 `~stale` 并在后台支持 L1/L0 契约摘要挂载 |
| `packages/experimental/canvas-context` | `@deepseek-ai/dsh-canvas-context` | Host | **Policy & Runtime**：注册 `canvas-map` 系统提示段（`interpolate: false`）；在 `agent/pre-step` 执行 LRU + 焦点图距离 + Todo 关联度软降级调度；通过 `SurfaceOp.replace` + `compaction/prune` 回收已折叠/被取代/被淘汰的旧工具输出；挂载 `tools/pre-execute` 编辑 L4 守卫与 `tools/post-execute` + `tools/ptc-dispatch-log` 大输出改写 |
| `packages/experimental/tool-canvas` | `@deepseek-ai/dsh-tool-canvas` | Host | **Tool Consumer**：通过 `defineTool` 注册严格控制在 **5 个**以内的模型工具（`canvas_view`、`canvas_unfold`、`canvas_fold`、`canvas_search`、`canvas_trace`），内置纯函数 `presentCall` / `presentResult` 卡片渲染 |
| `packages/experimental/client-ui-canvas` | `@deepseek-ai/dsh-client-ui-canvas` | Host + Client（双叶配置） | **GUI Consumer**：Host 侧暴露 Typert Remote（读取图结构快照、人工触发 `pin`/`unfold`/`fold`/`note` 写入当前 Session）；Client 侧在 `ctx.sidebarRightTabs` 注册画布标签页，支持与聊天同屏观察焦点流转、手动钉住/折叠节点及一键全屏缩放浏览 |
| `packages/experimental/canvas-bundle` | `@deepseek-ai/dsh-canvas-bundle` | Host（配置包） | **Optional Bundle**：包含 `cordis.patch.yml`、官方插件图标 `icon.svg`（遵循 `dsh-official-plugin-artwork`）、8 语种 `locale/*.json` 与用户详情文档 `docs/DETAIL.md` |

---

## 四、核心机制详细工程设计

### 4.1 数据模型与增量 SQLite 图存储（升级自 M1 经验）

充分吸收 [M1 索引器说明.md](file:///D:/pythonproject/2/docx/M1%20索引器说明.md) 的实测经验与已知限制（第 71–78 行），在 TypeScript + `node:sqlite` 实现中直接解决 M1 的 5 项遗留短板：

1. **多语言静态解析（解决 M1 仅支持 Python 限制）**：
   - 统一定义语言无关的 `FileFacts` 中间层（模块导出、导入别名链、类/函数/方法签名、起止行号、控制流骨架行、调用点、全局共享读写符号）。
   - 内置零原生 C++ 编译依赖的跨平台解析栈（TypeScript Compiler AST 精确解析 TS/TSX/JS/JSX + 注释/字面量安全的词法与块结构解析器覆盖 **Python、Go、Rust、C / C++**，并暴露可逆 `registerLanguageBackend` 扩展点供外部语法后端接入），M1 首批完整支持五大语言家族（可直接自举索引 `deepseek-harness` 自身及多语言系统级仓库）。
   - **LSP / SCIP 增强通道**：当工作区存在 SCIP 索引或已挂载 `ctx.lsp` 时，自动消解局部对象方法调用（弥补纯 AST 无类型推断的短板），不可用时优雅退化为高置信同名/导入链解析（遵循 M1“宁缺毋滥、不连错边”原则）。
2. **增量按行 Diff 写入（解决 M1 每次 `update` 整表重写 0.4s 开销）**：
   - 在 `node:sqlite`（WAL 模式）中按 `file_path` 建外键索引与 `content_hash` 表：文件变更时仅在单事务内 `DELETE/UPSERT` 受影响文件的 `nodes`、`edges` 及 FTS5 虚表行，并沿 `parent` 链向上重算 `subtree_hash`。
   - **确定性分区（C5）**：优先按 workspace package（如 `packages/<group>/<pkg>`）和目录边界划分 `blk:*`；符号数 `< 12` 并入父级，`> 400` 时采用固定种子确定性图划分，增量更新保持既有 `blk:*` ID 稳定不漂移。
   - **`~stale` 显式标记（C3）**：每个 L1 区块记录 `summary_basis_hash`；当 `summary_basis_hash !== subtree_hash` 时，渲染器强制输出 `~stale` 警示，杜绝过期摘要静默误导模型。

### 4.2 会话事件、全值投影与表面消息回收（升级自 M2 经验）

为同时满足 `dsh` 的**全值事件规则**、**模型可见即已记录**与**插件热插拔安全**：

1. **扩展 `SessionEventMap`（Log-only 事件，标记 `ignorable: true`）**：
   - `canvas/snapshot`（承载完整变更后 `CanvasViewState` 及触发动作元数据：`init` / `unfold` / `fold` / `pin` / `evict` / `reindex`，直接满足 `dsh-session-projection` 的 Whole-value event rule，避免增量事件漏字段导致折叠脆弱）。
   - `canvas/note`（记录模型或人工写入的持久化排查结论笔记，同时同步至视图节点的 `notes` 列表，确保任何压缩后结论不丢失）。
   - 通过 `pnpm --silent run persistence-changes --record ...` 生成双语兼容性记录；由于新增的均为带独立判别符且标记 `ignorable: true` 的非表面事件，可在当前 `SESSION_FORMAT_VERSION` 下保持同版本前向/后向安全（`--decision same-version`）。
2. **表面消息精确回收（复刻并超越 M2 的 80% Token 压降效果）**：
   - 在 `CanvasViewState` 中为每个展开条目记录其产生源码/骨架输出的 `surfaceSeq: SessionSeq`（对应那次 `canvas_unfold` 或被接管的 `read` 的 `tool/result` 序号）。
   - 当发生以下三种情况之一时：
     - 模型主动调用 `canvas_fold(node, note)`；
     - 同一节点发生更大范围或新层级的 `canvas_unfold`（取代旧展开）；
     - `agent/pre-step` 软调度器触发 `evict` 降级（如 `L4 -> L3` 或 `L2 -> L1`）；
   - `dsh-canvas-context` 对旧 `surfaceSeq` 同步追加一对标准事件：
     1. `session.append('compaction/prune', { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount })`
     2. `session.append('tool/result', { ...oldData, message: compactedPlaceholderMessage }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })`
   - **收益**：旧的大段源码立即从下一次 LLM 请求的 `deriveMessages()` 中消失，替换为紧凑状态行（含模型留下的 `note` 或降级后的 L3 大纲），而人类聊天界面（读取 append-origin）仍可随时展开查看当时的完整历史输出！

### 4.3 五个正交模型工具与防幻觉编辑守卫

严格遵循方案第八节“控制工具常驻 Schema 开销”的结论，在 `@deepseek-ai/dsh-tool-canvas` 中仅注册 5 个工具（均使用 `defineTool` 声明严格输入/输出 Schema 与纯函数 Presenter）：

1. `canvas_search`：混合检索（符号名 / 路径 / FTS5 词法），仅返回稳定 `NodeId`、得分、命中行号与单行签名，绝不直接倾倒全文。
2. `canvas_unfold`：支持 `to: 'boundary' | 'module' | 'symbol' | 'source'` 及可选 `lines: [start, end]` 与必填 `reason`；单次展开超阈值（如 >3000 token 的超大函数）自动拒绝并提示按 `seg:*@k` 分段展开（复用 M2 `t9 -> t10` 验证机制）。
3. `canvas_fold`：将节点折叠回指定层级或地图，并支持附带 `note` 固化阶段性排查结论。
4. `canvas_trace`：沿 `calls` / `imports` / `inherits` / `hyper` 超边做 1–3 跳只读消息传递查看，返回邻居的契约或签名骨架。
5. `canvas_view`：查看当前展开区全景、焦点列表、`~stale` 提示与预算水位。

**编辑前 L4 守卫（`EditGuard`）与大输出接管（`ToolResultRewriter`）**：
- **编辑守卫**：在 `tools/pre-execute` 中检查针对已索引代码文件的 `edit`、`write`（覆盖已有文件时）、`apply_patch`、`str_replace_editor` 调用。若目标修改行区间未在当前 `CanvasView` 中处于 `LOD.Source (L4)` 展开状态：
  - `auto-unfold` 模式（默认）：自动计算覆盖目标行的最小符号/片段行区间，写入展开状态并在错误提示中直接返回该段带行号原文，要求模型核对真实源码后重试（与 M2 `t6` 完全一致）；同时与 `dsh-fs-observation-policy` 联动记录文件观察版本，确保重试编辑顺利通过 CAS 校验。
  - `reject` 模式：仅拦截并提示调用 `canvas_unfold`。
- **大输出接管**：在 `tools/post-execute` 与 `tools/ptc-dispatch-log` 中，当模型绕过画布直接对大文件调用 `read`（无小范围 `limit`）或大范围 `grep` 且结果超过 `thresholdTokens` 时，自动将其改写为对应模块 `mod:*` 的 L2 骨架 + 命中符号 `NodeId` 索引，并引导按需 `canvas_unfold`。

---

## 五、分阶段研发里程碑（M1 – M4）

### M1：核心接缝定义、多语言静态索引器与基础导航闭环（当前实施阶段）
- **目标**：在不调用额外摘要 LLM 的前提下，跑通 **TypeScript/TSX/JS + Python + Go + Rust + C/C++** 仓库（含 `deepseek-harness` 自身）的 L0–L4 静态建图、增量更新与 `canvas_search` / `canvas_unfold` / `canvas_trace` 闭环。
- **交付包**：
  1. `@deepseek-ai/dsh-canvas`：核心类型、Branded ID、`CanvasGraphStore` / `CanvasIndexer` / `CanvasService` 服务接口、错误类与配置契约。
  2. `@deepseek-ai/dsh-canvas-indexer`：五语言家族解析后端（TS/JS、Python、Go、Rust、C/C++）、确定性区块划分、长函数 `seg:` 切分、`node:sqlite` 增量存储与 FTS5 检索、`$DSH_HOME/cache/canvas/<workspace-hash>/canvas.db` 工作区缓存隔离（支持 `storeDir` 覆盖）。
  3. `@deepseek-ai/dsh-tool-canvas`（首批 3 工具：`canvas_search`、`canvas_unfold`、`canvas_trace` + Host Presenter）。
- **验收指标**：对 `deepseek-harness` 全仓全量静态建图 `< 10s`，单文件修改增量更新 `< 500ms`，单文件测试覆盖率 100%。

### M2：事件化视图投影、表面消息回收、预算软调度、L1 契约摘要与守卫（预计 2.5–3 周）
- **目标**：完整落地 M2 原型验证的上下文压降闭环，使长序列代码任务在固定小预算下稳定运行且支持 `fork` / `resume` 逐字节重放。
- **交付内容**：
  1. 补齐 `canvas_fold`、`canvas_view` 工具与 `CanvasNote` 持久化。
  2. 实现 `@deepseek-ai/dsh-canvas-context`：
     - `canvas/*` 会话事件声明与 `persistence-changes` 双语兼容性登记；
     - `ctx.sessionProjections` 视图折叠 + `SurfaceOp.replace` / `compaction/prune` 旧展开结果回收；
     - `SystemPrompt` 稳定 L0/L1 地图段（`interpolate: false`）；
     - `agent/pre-step` 软调度器（LRU + 图距离 + `ctx.goals` / `todo` 关联度权重，先于 `compaction-basic` 执行）；
     - `EditGuard`（L4 编辑守卫）+ `ToolResultRewriter`（兼容 Native 与 PTC 模式）；
  3. 在 `@deepseek-ai/dsh-canvas-indexer` 中接入自底向上 L1/L0 LLM 契约摘要流水线（利用 `ctx.llm` 后台并发生成，基于 `subtree_hash` 增量失效标 `~stale`）。
  4. 新增录制会话快照测试（`snapshots/`），验证多轮展开→编辑拦截→折叠写笔记→预算淘汰→恢复重放全链路。

### M3：人机共驾 Web/Desktop 画布面板与可选官方 Bundle 封装（预计 2 周）
- **目标**：实现人机共享同一多分辨率视图，封装为一键可启用的官方实验 Bundle。
- **交付包**：
  1. `@deepseek-ai/dsh-client-ui-canvas`：
     - Host Typert Remote：按 Session 查询当前画布子图、区块连线（`BlockLink`）、超边与节点详情，提供人工交互写接口；
     - Client 右侧停靠栏/全屏面板（注册于 `ctx.sidebarRightTabs`，遵循 `dsh-client-ui-ux` 与 `dsh-responsive-ui` 规范，全部文案走 8 语种 `locale/*.json`）：实时高亮当前 Agent 焦点与已展开层级，支持人工点击展开/折叠、钉住（`pin`，防调度器淘汰）和手写批注（同样写入 `canvas/*` 会话事件）。
  2. `@deepseek-ai/dsh-canvas-bundle`：`cordis.patch.yml`、符合 `dsh-official-plugin-artwork` 规范的 `icon.svg`、`docs/DETAIL.md` 及完整国际化元数据；录制真实浏览器交互 GIF。
  3. 轨迹导出器（`CanvasTrajectory`）：从持久化的 `SessionEvent` 日志无损提取 `fold/unfold/evict` 序列与最终修改文件的上下文命中率。

### M4：导航策略 Skill 化、基准评测（A–E 消融）与可选模型微调数据管线（持续演进）
- **目标**：量化验证多分辨率画布相比原生 `dsh` 与常规 `compaction-basic` 的收益，沉淀可复用策略。
- **交付内容**：
  1. 提炼高收益导航轨迹为内置 Skill（先看 L0/L1 地图 → `canvas_search` 定位 → `canvas_unfold(boundary)` 查跨块契约 → 局部 L4 核对 → 编辑 → `canvas_fold` 留笔记）。
  2. 基于 `dsh --profile headless --patch ...` 搭建自动化评测脚本，在 SWE-bench Verified 子集与 LoCoBench-Agent 长程多轮任务上运行方案第七节定义的 **A–E 五组消融实验**（A 原生、B 原生+auto-compact、C B+todo、D 完整画布、E 禁用再展开测可逆性价值），统计解决率、峰值/累计 Token、KV Cache 命中率及早先决策探针召回率。
  3. 输出标准化 SFT/RL 轨迹数据集（以 `解决率 / 消耗 Token` 为奖励信号）。

---

## 六、仓库质量门禁与合规检查清单

在每个里程碑提交前，严格按 [dsh-pre-push-checks](file:///D:/pythonproject/2/.agents/skills/dsh-pre-push-checks/SKILL.md) 执行最小充分验证集：

1. **包结构与隔离门禁**：
   - 新包全部登记入 [scripts/experimental-package-policy.ts](file:///D:/pythonproject/2/scripts/experimental-package-policy.ts) 的 `EXPERIMENTAL_PACKAGE_NAME_EXCEPTIONS`；
   - 运行 `pnpm run constraints`、`pnpm run verify-default-product-isolation`、`pnpm run verify-package-meta`、`pnpm run check:i18n`。
2. **类型、代码规范与持久化兼容性门禁**：
   - 运行 `pnpm run typecheck`、`pnpm run lint`、`pnpm run verify-export-jsdoc`、`pnpm run verify-no-unknown-casts`、`pnpm run verify-empty-catch`、`pnpm run duplication`；
   - 新增 `canvas/*` 会话事件后运行 `pnpm --silent run persistence-changes --record <slug> --decision same-version --prose ...` 并通过 `pnpm run doc-sync`。
3. **测试与产物完整性门禁**：
   - 目标包单元测试满足 **单文件 100% 覆盖率**（`pnpm run test:coverage` 对应分区）；
   - 更新生成的目录与图谱（`pnpm run gen-tool-catalog`、`pnpm run gen-config-catalog`、`pnpm run gen-cordis-catalog`、`pnpm run gen-plugin-packages`、`pnpm run gen-doc-graphs`）；
   - 完成 `pnpm run build`（含 `build:artifacts` 与 `build:check`）及 `pnpm run hygiene`。

---

## 七、已确认架构决策（2026-11-25 审阅定稿）

1. **M1 首批静态解析目标语言范围**：**已确认同期纳入全部五大语言家族**——**TypeScript/TSX/JavaScript + Python + Go + Rust + C/C++**，统一产出语言无关的 `FileFacts` 中间层，既可对齐 Python（`networkx`）基准，也可自举索引 `deepseek-harness` 及主流系统工程仓库。
2. **索引数据库默认存储路径**：**已确认采用 `node:sqlite` 默认存放于 `$DSH_HOME/cache/canvas/<workspace-hash>/canvas.db`**（使用 `dshCachePath('canvas', ...)`，同时保留 `storeDir` 配置项支持显式覆盖为 `<repo>/.dsh-canvas`），避免污染目标业务仓库 Git 工作树。
3. **M3 画布前端可视化技术栈选型**：**已确认采用轻量化 React Flow / 原生 SVG 缩放树图**注册于 `ctx.sidebarRightTabs`（支持与对话左右同屏联动及一键全屏），深度贴合 `dsh` 主题变量并避免重型自由画布依赖。
4. **启动阶段**：**已批准按计划启动 M1**（`@deepseek-ai/dsh-canvas` + `@deepseek-ai/dsh-canvas-indexer` + `@deepseek-ai/dsh-tool-canvas` 静态建图与导航闭环）。
