# dsh-canvas 修复记录（2026-11-26）：P0 + P1

审核报告见 `docx/dsh-canvas-审核报告.html`。本次只修改 `packages/experimental/{canvas,canvas-context,tool-canvas}`，没有改动核心包。

## P0-1 回收没有真正替换模型上下文
- `CanvasViewEntry` 新增 `callId` 字段，`canvasView` 的 `stateVersion` 从 1 升到 2，zod schema 同步修改。
- `canvas_unfold` 和编辑守卫在工具执行期间记录 `exec.callId`。此时 `tool/result` 还没落盘，所以只能先记 callId。
- `resolvePayloadSeq()`：如果 `surfaceSeq` 还在当前 surface 上就直接用；否则倒序扫描 surface，找 `toolCallId` 匹配的 `tool/result`。replace 不会改变 toolCallId，所以多次替换后仍能找到。
- fold 和 evict 用"实际展示的内容"作为占位：降级时放 module 骨架或 symbol 大纲，退回 map 时放一行 stub 并附上该节点的笔记。被取代（superseded）的展开也走同一路径。

## P0-2 编辑守卫死循环
- `locateEditLines()`：对 `edit`（不含 replace_all）和 `str_replace_editor`（str_replace/insert），用 old_string 唯一匹配出行区间，CRLF 也能处理。
- `findInnermostCoveringNode()`：找覆盖该行区间的最内层 symbol/seg。
- 自动展开时总是带 `lines`，窗口为编辑区间上下各加 3 行。整文件编辑取前 120 行。带 lines 的展开必定是 source 级别，因此不会再触发 maxSourceTokens 上限。
- 放行条件改为 `hasSourceCoverage()`，按行判断是否已覆盖。

## P1-3 地图缺失与 KV 失效
- 在 `agent/created` 时预热地图，第 1 步请求就能带上。
- `stableMapText()` 去掉头部的 `v=`、`modules=`、`symbols=` 计数，只改函数体时 system 前缀保持字节一致。

## P1-4 文档与实现不一致
- 实际实现是"必需事件"（`session.append` 不设置 ignorable），因此 persistence 记录（中英文）改为如实描述，并补充 callId 字段的说明。

## P1-5 滞回
- 新增配置 `evictHighWatermark`（默认 0.9）和 `evictLowWatermark`（默认 0.7）。`planBudgetEvictions` 增加 `limits` 参数。
- 由于规划阶段的 token 是估算值，最多再按真实状态重新规划 2 轮，降到低水位为止。

## P1-6 降级计数
- 状态里的 tokens 改用真实的较粗渲染计数。如果降级后并不更小，或节点已被删除，就退回 map。
- 附带修复 P2-7：`distance` 返回 Infinity 时按"不可达"处理。

## 新增/修改的测试
- canvas-context：新增 5 个用例，覆盖 callId 回收、大文件守卫一次放行、行覆盖判断、滞回、地图预热与字节稳定；修改 1 处原有断言。
- tool-canvas：新增断言，检查 `canvas_unfold` 记录的 callId。

## 需要在本机执行
```
corepack pnpm exec vitest run --coverage packages/experimental/canvas/tests packages/experimental/canvas-context/tests packages/experimental/tool-canvas/tests packages/experimental/client-ui-canvas/tests
corepack pnpm exec tsc -b packages/experimental/canvas-context packages/experimental/tool-canvas
```
接着依次执行：
```
corepack pnpm gen-config-catalog          # 新增了 evictHighWatermark / evictLowWatermark
corepack pnpm persistence-changes         # snapshot schema 新增 callId，after 哈希会变化
corepack pnpm gen-persistence-catalog
corepack pnpm lint
```


---

# 第二轮（2026-11-26 下午）：P2

## P2-7 Infinity 距离
上一轮已修复。

## P2-8 refreshSummaries 没有调用方
- canvas-context 新增配置 `refreshSummariesWhenIdle`（默认 true）。agent 变为 idle 时，每个工作区最多启动一个后台刷新任务，有摘要被更新时才刷新地图缓存。
- 失败只记一条 warn 日志；插件释放时会取消正在进行的刷新并等待它结束。
- 只有索引器配置了 `summaryProvider` / `summaryModel` 才会真正调用 LLM。

## P2-9 每次编辑都全量重写、BFS 次数过多
- 索引器 `commitGraph`：module_blocks、edges、block_links、hyperedges 改为与已存行比对，只写入变化的行（nodes 原本就是差量写入）。内存中的图仍然全量重编译，这一步计算量不大。
- 新增 `CanvasService.distancesFrom()`。基类提供默认实现（逐对调用 distance）；索引器重写为一次多源 BFS，所有目标都到达后提前停止。
- canvas-context：编辑成功后只把路径加入待处理队列，在下一次读取索引时（pre-step、编辑守卫、read/grep 改写、后台摘要）合并成一次 `updatePaths`。

## P2-10 录制会话快照测试
- tool-canvas 新增用例：通过真实工具管线执行 5 步（unfold×3、view、fold），再加一次预算淘汰，结果按 agent loop 的方式提交。断言内容：模型可见 token 少于原始输出、工作集不超预算，用 `toMatchSnapshot` 固定替换后的内容，并验证回放后 view 和 surface 都一致。
- **首次运行会生成 `__snapshots__/tool-canvas.spec.ts.snap`，请检查内容后提交。** CI 带 `--ci` 运行时，缺少快照会直接失败。

## P2-11 scratch-canvas
- 已删除 `D:\pythonproject\2\scratch-canvas\`，仓库内没有其他地方引用它。备份保存在 Quick 会话工作区的 `artifacts/dsh-canvas/scratch-canvas-backup/`（未包含 .store-python 数据库）。

## 新增测试
- canvas：`distancesFrom` 默认实现。
- canvas-indexer：多源距离；"增量差量写入的结果与从零建索引一致"（删除超边、调用边、区块链接，再恢复超边）。
- canvas-context：同一步多次编辑合并为一次 updatePaths；idle 摘要刷新（成功、无更新、Error/非 Error 失败、合并、释放时取消）；关闭开关。修改了 1 处原有断言（编辑后需要读取一次才会提升版本号）。

## 需要在本机执行（同上一轮，另加快照）
```
corepack pnpm exec vitest run --coverage packages/experimental/canvas/tests packages/experimental/canvas-indexer/tests packages/experimental/canvas-context/tests packages/experimental/tool-canvas/tests packages/experimental/client-ui-canvas/tests
corepack pnpm typecheck
corepack pnpm gen-config-catalog
corepack pnpm persistence-changes
corepack pnpm gen-persistence-catalog
corepack pnpm lint
```
