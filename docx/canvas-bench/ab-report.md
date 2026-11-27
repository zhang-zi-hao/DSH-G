# `dsh-canvas` 真实会话 A/B/C 基准评测报告（2026-11-26）

## 1. 实验设置
- **模型**：`workbuddy-ai/deepseek-v4.1-flash-sg`（经本地 Magpie OpenAI-compatible 代理 `http://127.0.0.1:3425/v1`）
- **目标代码库**：`D:\tmp\bench-indexer`（独立 Git 仓库，含 `canvas-indexer` 全部 9 个 TS 源码文件 / ~213 KB / ~5,500+ 行，多文件单文件超过 3,000 token）
- **任务提示**：[task-m4-ab.txt](file:///D:/pythonproject/2/docx/canvas-bench/task-m4-ab.txt)（3 组完全一致的字节输入）
  - **Part 1（跨文件精确修改）**：修改 `src/sqlite-store.ts`（`getStaleNodeIds`）、`src/render.ts`（导出 `formatStaleSummary`）、`src/index.ts`（新增 `getStaleSummary`）。
  - **Part 2（全库 9 文件深度架构审计）**：覆盖 `graph-builder.ts`、`scanner.ts`、`facts.ts` 与全部 3 个语言后端（`typescript.ts` / `python.ts` / `c-family.ts`）。
- **三组对照**：
  - **A · Baseline（无画布）**：`magpie.patch.yml` + `magpie-dsflash.patch.yml`
  - **B · Canvas 12K（默认预算）**：A + `packages/experimental/canvas-bundle/cordis.patch.yml`
  - **C · Canvas 2K（紧预算压测）**：B + [canvas-tight-budget.patch.yml](file:///D:/pythonproject/2/docx/canvas-bench/canvas-tight-budget.patch.yml)（`budgetTokens: 2000`, `0.9/0.7` 滞回）

## 2. 核心指标汇总

| 指标 | A · Baseline（无画布） | B · Canvas 12K | C · Canvas 2K（紧预算） | B 相对 A 变化 |
|---|---:|---:|---:|---:|
| 任务完成度（3 文件改写 + 3 项审计） | 完成（exit 0） | 完成（exit 0） | 完成（exit 0） | 等价通过 |
| 步数 / 耗时 | 17 步 / 105.3s | 27 步 / 112.2s | 32 步 / 168.4s | +10 步 / +6.9s |
| **峰值上下文窗口（Final `totalTokens`）** | **89,975** | **41,628** | **51,049** | **-53.7%** |
| **累计新输入（Uncached `inputTokens`）** | **142,031** | **33,745** | **47,909** | **-76.2%** |
| **单步峰值新输入** | **65,773**（S9） | **9,756**（S1） | **9,667**（S12） | **-85.2%** |
| **全会话累计总 Token** | **1,009,088** | **693,404** | **928,635** | **-31.3%** |
| `system/message` 数量 & 字节一致性 | 1 / 一致 | 1 / 一致 | 1 / 一致（S1 新输入仅 156） | 零失效 + 跨会话缓存 |
| 大文件 `read` 自动改写为 L2 骨架 | 0 | 2（`sqlite-store.ts` 9.3K / `render.ts` 5.6K） | 2 | 生效 |
| L4 编辑守卫拦截 / 死循环次数 | 0 / 0 | 1 / **0**（次步直接通过） | 2 / **0**（次步均通过） | **P0-2 验证通过** |
| `compaction/prune` + `SurfaceOp.replace` | 0 | 0（峰 3.3K < 10.8K 水位） | **2 次 / 回收 1,019 tok** | **P0-1 / P1-5 验证通过** |

## 3. P0/P1 修复实测核验结论
1. **P0-1（`callId` 上下文回收）**：在 Run C 中真实触发 2 次 `compaction/prune` + `SurfaceOp.replace`（S10、S12），`peakCanvasUsedTokens: 1580 -> finalCanvasUsedTokens: 866`，真实替换了历史 `tool/result`。
2. **P0-2（大文件编辑守卫防死循环）**：在 Run B 触发 1 次（`src/index.ts:48`）、Run C 触发 2 次，均在自动展开窗口行后于下一步一次性编辑成功，零卡死。
3. **P1-3（首步地图预热与前缀 KV Cache 稳定）**：Run B 与 Run C 均在 Step 1 带出 `<canvas-map blocks=2>`，全程 27/32 步内编辑 3 个文件均保持 `systemMessageCount = 1`；Run C 的 Step 1 更是直接命中了 Run B 留下的跨会话前缀缓存（`inputTokens = 156 / totalTokens = 10,022`，命中率 **98.4%**）。

## 4. 实战暴露的两项关键洞察（直接指导下一步 M3/M4）
1. **预算阈值与 KV Cache 的权衡（Run B vs Run C）**：Run C 在 S10 与 S12 触发中部 `SurfaceOp.replace` 后，紧随其后的两步分别产生了 `9,197` 与 `9,667` 的重算新输入（因中部消息替换使之后的前缀缓存失效）。因此默认 `budgetTokens: 12000` + `0.9/0.7` 滞回远优于过紧预算（2K），只在真正长程任务逼近预算上限时才触发批量降级。
2. **模型工具习惯与 M4 导航 Skill 的必要性**：在 Run B / Run C 中，模型仍调用了 20–24 次小窗 `read` 与 12–16 次 `grep`，`canvas_unfold` 仅 4–5 次，且 **`canvas_fold` 与 `canvas_note` 调用次数均为 0**。需要通过 **M4 导航策略 Skill**（先看地图 → `canvas_search`/`canvas_trace` → `canvas_unfold` → 用完主动 `canvas_fold(note)`）进一步压缩小窗 `read` 带来的冗余步数与上下文残留。

## 5. Run D 复测：挂载内置 `canvas-navigation` Skill 后的行为变化
- **配置**：B（Canvas 12K）+ `@deepseek-ai/dsh-tool-canvas` 内置 `canvas-navigation` Skill（[canvas-navigation.md](file:///D:/pythonproject/2/packages/experimental/tool-canvas/assets/canvas-navigation.md)）与精炼系统提示词。
- **结果**（[ab-canvas-skill-dsflash.ndjson](file:///D:/pythonproject/2/docx/canvas-bench/runs/ab-canvas-skill-dsflash.ndjson)，28 步 / 172s，3 文件修改全部通过）：
  - **峰值上下文**：**53,333**（较 Baseline **-40.7%**）
  - **累计新输入**：**45,498**（较 Baseline **-68.0%**）
  - **累计总 Token**：**871,566**（较 Baseline **-13.6%**）
  - **行为变化**：模型在 Step 1 **主动加载了 `canvas-navigation` Skill**；`canvas_search` 从 **0 次提升至 5 次**，`canvas_unfold` 提升至 **6 次**；大文件 `read` 倾倒降为 **0 次**；默认 12K 预算下即因取代展开触发 **2 次有机 `compaction/prune` + `SurfaceOp.replace`**（回收 **1,623 tokens**，工作集从 `3,227 -> 1,718`）。
  - **暴露的新机会**：Run D 中 `editGuardRejects` 为 4 次（模型用小窗 `read(offset, limit)` 查看行后直接调用 `edit`，而 `EditGuard` 尚未将小窗 `read` 记录为 L4 行覆盖），且 off-the-shelf 模型仍未主动调用 `canvas_fold`。后续将小窗 `read` 纳入 L4 覆盖登记 + M4 SFT/RL 轨迹微调即可彻底消除这部分摩擦。

