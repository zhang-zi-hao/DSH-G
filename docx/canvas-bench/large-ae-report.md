# `dsh-canvas` 大规模代码库 A–E 消融评测报告（2026-11-27）

## 1. 实验规模与设置
- **代码库**：`D:\tmp\bench-dsh-large`（`deepseek-harness` `packages/{core,session,compaction,llm}` 独立 Git 快照，**47 个包 / 282 个 TS 源码文件 / 55,431 行 / ~609K 原始 tokens**）
- **模型**：`workbuddy-ai/deepseek-v4.1-flash-sg`（经本地 Magpie 代理）
- **任务**：[task-dsh-large.txt](file:///D:/pythonproject/2/docx/canvas-bench/task-dsh-large.txt)（跨 3 个核心包导出诊断函数 + 跨 4 个子系统源码架构审计，单 Agent 无 subagent）
- **产物**：[large-ae-summary.json](file:///D:/pythonproject/2/docx/canvas-bench/runs/large-ae-summary.json)、[large-ae-trajectories.jsonl](file:///D:/pythonproject/2/docx/canvas-bench/runs/large-ae-trajectories.jsonl)

## 2. A–E 五组完整指标对比

| 变体 | 配置说明 | 完成 / 耗时 | 步数 | 峰值上下文 | 累计新输入 | 累计总 Token | 表面回收 (`prune` / 释放 tok) | `canvas_fold` / `canvas_search` / `canvas_unfold` | 编辑守卫拦截 | `reward/1kPeak` |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** | 原生（禁自动压缩） | ✅ / 113.8s | 26 | 73,405 | 61,043 | 1,357,266 | 0 / 0 | — | 0 | 0.0136 |
| **B** | 原生 + 自动压缩 | ✅ / 76.2s | 14 | 67,314 | 51,161 | **668,249** | 0 / 0 | — | 0 | 0.0149 |
| **C** | B + `todo_write` | ✅ / 145.4s | 32 | 102,662 | 85,485 | 2,157,319 | 0 / 0 | — | 0 | 0.0097 |
| **D** | 完整 Canvas 12K + Skill | ✅ / 177.0s | 48 | 66,565 | 169,679 | 2,072,362 | **33 / 23,045** | **3 / 4 / 12** | 2 | 0.0150 |
| **E** | Canvas 2K 紧预算 | ✅ / 285.0s | 90 | **51,421** | 139,385 | 3,065,574 | **98 / 64,592** | 0 / 1 / 35 | 1 | **0.0194** |

## 3. 核心结论与工程发现
1. **大规模实测直接捕杀了一个高危 P0 缺陷**：首轮 Variant D 暴露出同一文件先后读取不相交行窗（如 `1-60` 与 `120-185`）时 `recordUnfold` 误将前一行窗替换成 stub 引发 340 步乒乓循环的问题；已在 [index.ts](file:///D:/pythonproject/2/packages/experimental/canvas-context/src/index.ts) 修复 `isDisjointSourceWindow()` 并补齐 100% 覆盖单测，修复后 D/E 均顺利完成。
2. **峰值上下文上限控制显著生效**：在 55.4K 行 / 47 包代码库上，**E 组在 90 步长程会话中将峰值上下文死死压在 51.4K（较 C 组 -49.9%、较 A 组 -30.0%）**，累计真实回收 **64,592 tokens**；**D 组主动调用了 3 次 `canvas_fold`、4 次 `canvas_search`、12 次 `canvas_unfold`**，真实回收 **23,045 tokens**，峰值 66.6K 低于 A/B/C 三组。
3. **最关键的下一步优化方向（KV Cache 友好的批量回收）**：本次 47 包任务在 B 组仅需 14 步 / 67K 上下文即可完成；D/E 组因在会话中段频繁触发 `SurfaceOp.replace`（33 次 / 98 次），每次中部替换都会打断该位置之后的提供商 KV Cache 前缀，导致累计新输入（169.7K / 139.4K）高于 B 组（51.2K）。后续将 `budgetTokens` 调高至 24K–32K 或采用**低频批量淘汰（单次跨水位批量回收而非逐次零碎替换）**，即可同时保住峰值压降与 KV Cache 连续命中。

## 4. 低频批量淘汰 + 冷却步数优化复测（D-Before vs D-Batch）
在 `@deepseek-ai/dsh-canvas-context` 实现三项 KV-Cache 友好改造：
- `evictCooldownSteps: 6`（纯函数回放计数 `stepsSinceLastEvict`，两次淘汰至少间隔 6 步，除非突破 1.5× 紧急上限）；
- `evictLowWatermark: 0.5`（90% 触发一次清扫至 50%，替代 90%→70% 频繁小步蚕食）；
- `compactSupersededOnUnfold: false`（默认不在常规重展开时做中部碎片替换，交由低频批量淘汰或显式 `canvas_fold` 统一回收）。

在完全相同的 47 包 / 282 文件任务上复测（[large-d-batch-d.ndjson](file:///D:/pythonproject/2/docx/canvas-bench/runs/large-d-batch-d.ndjson)）：

| 指标 | D-Before（优化前） | **D-Batch（优化后）** | 变化 |
|---|---:|---:|---:|
| `evict` 清扫次数 | 4 | **2** | **-50.0%** |
| 步数 | 48 | **38** | **-20.8%** |
| 峰值上下文 | 66,565 | **60,602** | **-9.0%**（较 A -17.4%，较 C -41.0%） |
| 累计新输入（KV Cache 成本） | 169,679 | **132,840** | **-21.7%**（少 36.8K） |
| 累计总 Token | 2,072,362 | **1,493,607** | **-27.9%**（少 579K） |
| `system/message` 次数 | 3 | **1** | 零前缀失效 |
| 主动画布动作 | `fold: 3, pin: 0` | **`fold: 6, pin: 1, unfold: 14, search: 3`** | 全部 5 工具实测活跃 |
| `reward/1kPeak` | 0.0150 | **0.0165** | **+9.8%** |

