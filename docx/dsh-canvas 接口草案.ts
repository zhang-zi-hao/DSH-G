/**
 * dsh-canvas —— 多分辨率代码画布插件接口草案（v0.1）
 *
 * 结构：
 *   §1 核心数据模型（与框架无关）
 *   §2 图存储 / 索引器接口（与框架无关）
 *   §3 视图状态 & 会话事件（SessionEventMap 扩展）
 *   §4 视图投影（纯函数：事件 → 当前视图）
 *   §5 渲染器（视图 → 模型可见文本）
 *   §6 Agent 工具（fold / unfold / search / trace / view）
 *   §7 预算调度器 & 守卫
 *   §8 dsh 适配层（Cordis 插件挂载）
 *
 * 设计约束：
 *   C1 模型可见即已记录：视图只能从 canvas/* 会话事件推导，不能有隐藏的内存状态。
 *   C2 前缀稳定：L0 地图进 system prompt，只在索引版本变化时更新；视图变化以增量追加。
 *   C3 摘要只导航不定论：编辑某段代码前，它必须已经展开到 L4。
 *   C4 可逆：每个聚合节点都记录 members；fold 不丢信息，只是换了分辨率。
 *   C5 确定性：节点 ID 是稳定的字符串符号（SCIP 风格），区块划分可复现。
 *
 * 注意：§8 用到的 dsh API（ctx.tools / agent/pre-step / sessionProjections 等）来自 dsh
 * 文档调研，dsh 仍在 developer preview，具体签名以仓库当前版本为准。§1–§7 不依赖 dsh。
 */

/* ============================================================================
 * §1 核心数据模型
 * ========================================================================== */

/** 分辨率级别（Level of Detail） */
export enum LOD {
  System = 0,   // 系统：子系统列表 + 顶层数据流
  Block = 1,    // 功能区块：契约摘要
  Module = 2,   // 文件/模块：符号骨架（签名）
  Symbol = 3,   // 函数/类：签名 + 控制流大纲（超大函数可再切分为 Segment）
  Source = 4,   // 源码原文（带行号）
}

/**
 * 稳定、人类可读的节点 ID（借鉴 SCIP symbol）。示例：
 *   "sys:"                                   根
 *   "blk:payments"                           区块
 *   "mod:src/payments/refund.ts"             文件
 *   "sym:src/payments/refund.ts#Refund.apply" 符号
 *   "seg:src/payments/refund.ts#Refund.apply@3" 超大函数的第 3 个片段
 */
export type NodeId = string;

export type NodeKind = 'system' | 'block' | 'module' | 'class' | 'function' | 'segment';

export interface SourceSpan {
  path: string;
  startLine: number; // 从 1 开始，闭区间
  endLine: number;
}

/** 区块的"接口契约"——对应 EDA 的 ETM：只描述外部怎么看它 */
export interface BlockContract {
  responsibility: string;            // 一句话职责
  publicApi: NodeId[];               // 对外暴露的符号
  sideEffects: string[];             // IO、DB、全局状态、网络……
  dependsOn: NodeId[];               // 依赖的其它区块
  invariants: string[];              // 不变量 / 前置条件
  boundarySymbols: NodeId[];         // 跨区块边界函数（ILM 式边界展开用）
}

export interface CanvasNode {
  id: NodeId;
  kind: NodeKind;
  level: LOD;                        // 节点"本身"所在的层级
  parent: NodeId | null;
  /** 分配映射 S：聚合节点 → 直接子成员。保证可逆展开（C4） */
  members: NodeId[];
  span?: SourceSpan;                 // module / symbol / segment 才有
  /** 各分辨率下的表示；L4 不存在这里，按需从文件读取 */
  repr: {
    contract?: BlockContract;        // L1
    summary?: string;                // L0/L1 自然语言摘要
    skeleton?: string;               // L2 签名骨架
    outline?: string;                // L3 签名 + 控制流大纲
  };
  /** 估算 token 数，供预算调度用 */
  tokens: Partial<Record<LOD, number>>;
  /** 源内容哈希：子树任何源码变化都会改变祖先的 subtreeHash */
  contentHash: string;
  subtreeHash: string;
  /** 摘要生成时依据的 subtreeHash；不等于当前 subtreeHash 即为 stale */
  summaryBasis?: string;
  /** 模型 / 人写在节点上的工作笔记，压缩时不丢 */
  notes?: CanvasNote[];
  meta?: Record<string, unknown>;    // owner、语言、复杂度、测试覆盖……
}

export interface CanvasNote {
  at: string;                        // ISO 时间
  author: 'agent' | 'human';
  text: string;                      // 例："已确认此处无并发问题"
  turnId?: string;
}

export type EdgeType = 'calls' | 'imports' | 'inherits' | 'dataflow' | 'tests' | 'contains';

export interface CanvasEdge {
  from: NodeId;
  to: NodeId;
  type: EdgeType;
  weight: number;                    // 调用次数 / 引用次数
}

/** 超边：一组节点共享同一资源（数据结构、配置、事件总线、DB 表……） */
export interface CanvasHyperedge {
  id: string;                        // 例："he:table:orders"
  label: string;
  resource: 'type' | 'config' | 'event' | 'table' | 'env' | 'other';
  members: { node: NodeId; role: 'read' | 'write' | 'define' | 'emit' | 'listen' }[];
}

/** 区块间汇总边（芯片里的跨块 net），在 L1 层展示 */
export interface BlockLink {
  from: NodeId;                      // blk:*
  to: NodeId;                        // blk:*
  byType: Partial<Record<EdgeType, number>>;
  /** 产生这条汇总边的边界符号对，用于边界展开 */
  witnesses: Array<[NodeId, NodeId]>;
}

/* ============================================================================
 * §2 图存储 / 索引器
 * ========================================================================== */

export interface CanvasGraphStore {
  /** 索引版本：每次增量更新 +1。L0 地图和缓存都靠它失效 */
  readonly version: number;
  readonly repoRoot: string;

  getNode(id: NodeId): CanvasNode | undefined;
  getNodes(ids: NodeId[]): CanvasNode[];
  children(id: NodeId): CanvasNode[];
  ancestors(id: NodeId): CanvasNode[];          // 从父到根
  edges(id: NodeId, opts?: { type?: EdgeType; dir?: 'in' | 'out' | 'both' }): CanvasEdge[];
  hyperedgesOf(id: NodeId): CanvasHyperedge[];
  blockLinks(blockId?: NodeId): BlockLink[];

  /** 图距离（用于"离焦点越远越粗"） */
  distance(a: NodeId, b: NodeId, maxHops?: number): number;

  /** 混合检索：符号名 / 路径 / 关键字 / 可选向量；只返回节点 ID 与得分 */
  search(q: CanvasQuery): CanvasSearchHit[];

  /** 读取 L4 原文（不入库，每次从工作区读，保证新鲜） */
  readSource(span: SourceSpan): Promise<string>;
}

export interface CanvasQuery {
  text: string;
  kinds?: NodeKind[];
  within?: NodeId;                   // 限定子树
  limit?: number;
  mode?: 'symbol' | 'lexical' | 'semantic' | 'hybrid';
}

export interface CanvasSearchHit {
  id: NodeId;
  score: number;
  why: string;                       // 例："符号名匹配 refund"、"命中第 42 行"
  lines?: number[];                  // 若为文本命中，给出行号
}

/** 区块划分策略（C5：以结构为主，聚类为辅） */
export interface PartitionConfig {
  primary: 'directory' | 'package' | 'build-target';
  codeowners?: boolean;
  /** 目录内符号数超过该值时才对它跑聚类 */
  clusterThreshold: number;
  clusterAlgo: 'leiden' | 'metis';
  seed: number;                      // 固定种子
  targetBlockCount: [min: number, max: number]; // 例：[50, 300]
}

export interface IndexerConfig {
  languages: string[];               // tree-sitter 语法
  scipIndexPath?: string;            // 若有 SCIP 索引，优先用它建引用边
  lspServers?: Record<string, string[]>;
  partition: PartitionConfig;
  /** 超过此行数的函数按基本块/语句组切 Segment */
  segmentFunctionOverLines: number;  // 例：150
  summarizer: SummarizerConfig;
  ignore: string[];
}

export interface SummarizerConfig {
  /** L2 以下纯静态，不调 LLM；L1/L0 才调用 */
  model: string;
  maxConcurrency: number;
  /** 契约摘要的 token 上限 */
  blockContractMaxTokens: number;    // 例：150
  /** 自底向上消息传递：生成父摘要时附带多少个子契约 */
  childContractsPerParent: number;
}

export interface CanvasIndexer {
  /** 全量构建 */
  build(cfg: IndexerConfig, signal?: AbortSignal): Promise<IndexReport>;
  /**
   * 增量更新：根据 git diff / 文件监听得到变化的文件
   *   1) 重新解析变更文件 → 更新 L2/L3/边（秒级，不调 LLM）
   *   2) 沿祖先链标记 stale
   *   3) 在后台队列中重算 L1/L0 摘要（可延后、可合并）
   */
  update(changedPaths: string[], signal?: AbortSignal): Promise<IndexReport>;
  /** 列出摘要已过期的节点 */
  stale(): NodeId[];
}

export interface IndexReport {
  version: number;
  nodes: number;
  edges: number;
  blocks: number;
  staleSummaries: number;
  durationMs: number;
  llmTokensSpent: number;
}

/* ============================================================================
 * §3 视图状态 & 会话事件
 * ========================================================================== */

/** 一个节点在当前视图中的显示分辨率 */
export interface ViewEntry {
  node: NodeId;
  shownAt: LOD;
  pinned: boolean;                   // 被钉住的节点不会被调度器自动降级
  by: 'agent' | 'human' | 'scheduler' | 'guard';
  lastTouchedTurn: number;
  reason?: string;
  /** shownAt = Source 时可只展开部分行 */
  lineRange?: [number, number];
}

export interface CanvasView {
  indexVersion: number;
  focus: NodeId[];                   // 当前焦点（最近展开 / 编辑过的节点）
  entries: Record<NodeId, ViewEntry>;// 未出现的节点 = 默认分辨率（区块在 L1，其余隐藏）
  budget: { limit: number; used: number };
  turn: number;
}

/**
 * 画布会话事件。通过 declaration merging 扩展 dsh 的 SessionEventMap，
 * 使视图可以从日志重放（C1）。所有 payload 都必须可 JSON 序列化。
 */
export interface CanvasEventMap {
  'canvas/init':      { indexVersion: number; budget: number; mapDigest: string };
  'canvas/unfold':    { node: NodeId; to: LOD; lineRange?: [number, number]; by: ViewEntry['by']; reason?: string };
  'canvas/fold':      { node: NodeId; to: LOD; by: ViewEntry['by']; note?: string };
  'canvas/pin':       { node: NodeId; pinned: boolean; by: 'agent' | 'human' };
  'canvas/note':      { node: NodeId; note: CanvasNote };
  'canvas/focus':     { nodes: NodeId[] };
  'canvas/reindex':   { fromVersion: number; toVersion: number; invalidated: NodeId[] };
  /** 调度器一次批量降级，单独成事件，便于分析"被自动折叠后又重新展开"的比例 */
  'canvas/evict':     { evictions: Array<{ node: NodeId; from: LOD; to: LOD }>; usedBefore: number; usedAfter: number };
}

// [dsh-adapter] 实际集成时：
// declare module '@deepseek-ai/dsh-core-session' {
//   interface SessionEventMap extends CanvasEventMap {}
// }

export type CanvasEvent = {
  [K in keyof CanvasEventMap]: { type: K; turn: number; payload: CanvasEventMap[K] }
}[keyof CanvasEventMap];

/* ============================================================================
 * §4 视图投影：纯函数（events → view），可以在 fork/resume 时重放
 * ========================================================================== */

export interface ViewProjection {
  initial(): CanvasView;
  /** 纯函数：不得读取图存储以外的可变状态；图存储按 indexVersion 视为不可变快照 */
  reduce(view: CanvasView, ev: CanvasEvent, store: CanvasGraphStore): CanvasView;
}

/** 参考实现骨架 */
export const canvasProjection: ViewProjection = {
  initial: () => ({ indexVersion: 0, focus: [], entries: {}, budget: { limit: 0, used: 0 }, turn: 0 }),
  reduce(view, ev, store) {
    const v: CanvasView = { ...view, entries: { ...view.entries }, turn: ev.turn };
    switch (ev.type) {
      case 'canvas/init':
        return { ...v, indexVersion: ev.payload.indexVersion, budget: { limit: ev.payload.budget, used: 0 } };
      case 'canvas/unfold': {
        const { node, to, lineRange, by, reason } = ev.payload;
        const prev = v.entries[node];
        v.entries[node] = { node, shownAt: to, lineRange, by, reason, pinned: prev?.pinned ?? false, lastTouchedTurn: ev.turn };
        v.focus = [node, ...v.focus.filter(n => n !== node)].slice(0, 8);
        break;
      }
      case 'canvas/fold': {
        const { node, to, by } = ev.payload;
        if (to <= LOD.Block) delete v.entries[node];
        else v.entries[node] = { ...(v.entries[node] ?? { node, pinned: false }), shownAt: to, by, lastTouchedTurn: ev.turn };
        break;
      }
      case 'canvas/pin': {
        const e = v.entries[ev.payload.node];
        if (e) v.entries[ev.payload.node] = { ...e, pinned: ev.payload.pinned };
        break;
      }
      case 'canvas/evict':
        for (const x of ev.payload.evictions) {
          if (x.to <= LOD.Block) delete v.entries[x.node];
          else v.entries[x.node] = { ...v.entries[x.node], shownAt: x.to, by: 'scheduler' };
        }
        break;
      case 'canvas/focus':
        v.focus = ev.payload.nodes;
        break;
      case 'canvas/reindex':
        v.indexVersion = ev.payload.toVersion;
        break;
      case 'canvas/note':
        break; // 笔记写进图存储（由工具负责），视图不变
    }
    v.budget = { ...v.budget, used: estimateViewTokens(v, store) };
    return v;
  },
};

export function estimateViewTokens(v: CanvasView, store: CanvasGraphStore): number {
  let sum = 0;
  for (const e of Object.values(v.entries)) {
    const n = store.getNode(e.node);
    if (!n) continue;
    if (e.shownAt === LOD.Source && e.lineRange) sum += (e.lineRange[1] - e.lineRange[0] + 1) * 12;
    else sum += n.tokens[e.shownAt] ?? 0;
  }
  return sum;
}

/* ============================================================================
 * §5 渲染器：视图 → 模型可见文本
 * ========================================================================== */

export interface CanvasRenderer {
  /**
   * L0 地图 + 全部 L1 区块契约（一行一块）。放 system prompt，作为稳定前缀（C2）。
   * 只依赖 indexVersion，同一版本输出逐字节相同，便于 KV cache 命中。
   */
  renderMap(store: CanvasGraphStore): string;

  /** 增量：本轮新展开 / 折叠了什么。以追加消息注入，不重写前文 */
  renderDelta(prev: CanvasView, next: CanvasView, store: CanvasGraphStore): string;

  /** 全量视图：仅在压缩后、或模型调用 canvas_view 时使用 */
  renderFull(view: CanvasView, store: CanvasGraphStore): string;
}

/*
 * 渲染格式建议（紧凑、可被模型直接引用 ID）：
 *
 * <canvas v=42 budget=18.3k/40k focus=sym:src/payments/refund.ts#Refund.apply>
 * [blk:payments] L1 退款/支付编排 | api: charge, refund | fx: DB(orders), HTTP(stripe) | deps: blk:ledger, blk:notify
 *   [mod:src/payments/refund.ts] L2
 *     class Refund { apply(order: Order, amt: Money): Result; validate(...): void }
 *     [sym:src/payments/refund.ts#Refund.apply] L4 lines 40-96
 *       40| apply(order, amt) {
 *       ...
 * ~stale: blk:ledger (摘要基于旧版本，请勿依赖细节)
 * hyper: he:table:orders  write←Refund.apply, Charge.create  read←Report.daily
 * </canvas>
 */

/* ============================================================================
 * §6 Agent 工具（控制在 5 个，降低常驻 schema 开销）
 * ========================================================================== */

export interface ToolResult<T = unknown> {
  ok: boolean;
  /** 给模型看的文本（已经过渲染与截断） */
  text: string;
  data?: T;
  /** 本次调用产生的画布事件，由适配层写入会话日志 */
  events: CanvasEvent[];
}

export interface CanvasTools {
  /** 查看当前视图（全量渲染）+ 预算使用情况 */
  canvas_view(args: { within?: NodeId }): Promise<ToolResult<CanvasView>>;

  /**
   * 展开节点。
   *   to: 'block' | 'module' | 'symbol' | 'source' | 'boundary'
   *   boundary = ILM 式边界展开：只把该区块的 boundarySymbols 展开到 L3
   *   lines: 只展开 L4 的部分行（例如从搜索命中的行号前后各 20 行）
   */
  canvas_unfold(args: {
    node: NodeId;
    to: 'block' | 'module' | 'symbol' | 'source' | 'boundary';
    lines?: [number, number];
    reason: string;                  // 强制写理由：利于后续轨迹分析和训练
  }): Promise<ToolResult>;

  /** 折叠节点，并可留下工作笔记（压缩后仍保留在节点上） */
  canvas_fold(args: { node: NodeId; to?: 'block' | 'module' | 'symbol'; note?: string }): Promise<ToolResult>;

  /** 检索：返回节点 ID + 命中原因，不返回原文 */
  canvas_search(args: CanvasQuery): Promise<ToolResult<CanvasSearchHit[]>>;

  /**
   * 沿边多跳查看（"消息传递"）：返回邻居节点在指定分辨率下的表示，默认用契约/骨架。
   * 不改变视图（只读），想保留就再调 canvas_unfold。
   */
  canvas_trace(args: {
    node: NodeId;
    edge?: EdgeType | 'hyper';
    dir?: 'in' | 'out' | 'both';
    hops?: number;                   // 默认 1，最大 3
    at?: 'block' | 'module' | 'symbol';
  }): Promise<ToolResult<{ nodes: NodeId[]; edges: CanvasEdge[] }>>;
}

/** 给模型的工具描述（节选），也是第一阶段"教会"模型的主要手段 */
export const TOOL_GUIDE = `
你在一张多分辨率代码画布上工作。system prompt 里已经有全局地图（L0/L1）。
标准流程：看地图 → canvas_search 定位 → canvas_unfold(区块, "boundary") → 下钻到 symbol/source
→ 修改 → canvas_fold(…, note=结论)。
规则：
1. 摘要只用于导航。修改或断言某段代码的行为之前，必须已经把它展开到 source。
2. 优先展开部分行（lines），不要整文件展开。
3. 处理完一个区域就折叠并写笔记，为后续步骤留出预算。
4. 标记为 ~stale 的摘要不可信，需要时直接展开。
`.trim();

/* ============================================================================
 * §7 预算调度器 & 守卫
 * ========================================================================== */

export interface SchedulerConfig {
  budgetTokens: number;              // 展开区上限，例：40_000
  highWatermark: number;             // 例：0.9 —— 超过时开始降级
  lowWatermark: number;              // 例：0.7 —— 降到这里为止
  /** 冷度打分权重：越大越优先被降级 */
  weights: { idleTurns: number; graphDistanceToFocus: number; sizeTokens: number; notTodoRelated: number };
  /** 每次降一级（L4→L3→L2→L1），不直接收起 */
  stepDown: true;
}

export interface BudgetScheduler {
  /** 在 agent/pre-step 调用；返回需要追加的 canvas/evict 事件（可能为空） */
  plan(view: CanvasView, store: CanvasGraphStore, ctx: { todoNodes: NodeId[] }): CanvasEvent | null;
}

export interface EditGuard {
  /**
   * 在 tools/pre-execute 拦截编辑类工具（write_file / apply_patch / str_replace …）。
   * 若目标行没有在视图中展开到 L4：
   *   mode='auto-unfold'：自动展开并让模型重试（写 canvas/unfold, by='guard'）
   *   mode='reject'：拒绝并返回提示
   */
  check(edit: { path: string; lines?: [number, number] }, view: CanvasView, store: CanvasGraphStore):
    | { allow: true }
    | { allow: false; message: string; autoUnfold?: CanvasEvent };
  mode: 'auto-unfold' | 'reject';
}

/** 工具结果改写：把 read_file / grep 的大输出替换为节点引用 + 命中片段 */
export interface ToolResultRewriter {
  /** 在 tools/post-execute 调用；返回 null 表示不改写 */
  rewrite(tool: string, args: unknown, rawOutput: string, store: CanvasGraphStore):
    | { text: string; events: CanvasEvent[] }
    | null;
  /** 超过该 token 数才改写 */
  thresholdTokens: number;
}

/* ============================================================================
 * §8 dsh 适配层（Cordis 插件）—— 以下 API 名基于调研，落地前需对照源码
 * ========================================================================== */

export interface CanvasPluginConfig {
  indexer: IndexerConfig;
  scheduler: SchedulerConfig;
  guard: { mode: EditGuard['mode']; editTools: string[] };
  rewriter: { thresholdTokens: number; tools: string[] };
  /** 是否替换 dsh-compaction-basic：压缩时先按分辨率降级，再做对话摘要 */
  replaceCompaction: boolean;
  /** 画布状态存储位置（按 workspace 隔离，弥补 dsh 缺少项目级作用域） */
  storeDir: string;                  // 例：<repo>/.dsh-canvas/
}

/** 最小化的 dsh 上下文形状（仅列出本插件用到的部分，均为假设签名） */
export interface DshCtxLike {
  tools: { register(def: { name: string; description: string; schema: unknown; execute(args: any, call: DshCallLike): Promise<unknown> }): void };
  systemPrompt: { section(id: string, render: () => string, opts?: { order?: number }): void };
  sessionProjections: { register<V>(id: string, unit: { initial(): V; fold(v: V, ev: any): V }): void };
  on(event: 'agent/pre-step', fn: (e: any, next: () => Promise<any>) => Promise<any>): void;
  on(event: 'tools/pre-execute' | 'tools/post-execute', fn: (e: any, next: () => Promise<any>) => Promise<any>): void;
  on(event: 'session/event', fn: (ev: any) => void): void;
}
export interface DshCallLike {
  sessionId: string;
  turn: number;
  appendEvent(ev: { type: string; payload: unknown }): Promise<void>;
  inject(text: string): void;        // 对应 agent.inject()
}

/**
 * 插件挂载顺序（建议拆成 4 个包，可单独替换）：
 *   dsh-canvas-indexer  —— 建图、监听文件变化，提供 CanvasGraphStore 服务
 *   dsh-canvas-context  —— 投影 + 渲染 + 调度器 + 守卫 + 改写器（本函数）
 *   dsh-canvas-tools    —— 注册 §6 的 5 个工具
 *   dsh-canvas-panel    —— client plugin：main panel 订阅 session/event 渲染画布（可基于 tldraw）
 */
export function applyCanvasContext(
  ctx: DshCtxLike,
  deps: { store: CanvasGraphStore; renderer: CanvasRenderer; scheduler: BudgetScheduler; guard: EditGuard; rewriter: ToolResultRewriter },
  cfg: CanvasPluginConfig,
) {
  const { store, renderer, scheduler, guard, rewriter } = deps;

  // 1) 稳定前缀：L0/L1 地图进 system prompt（C2）
  ctx.systemPrompt.section('canvas-map', () => renderer.renderMap(store), { order: 50 });

  // 2) 视图投影：从 canvas/* 事件折叠出当前视图（C1）
  ctx.sessionProjections.register<CanvasView>('canvas-view', {
    initial: canvasProjection.initial,
    fold: (v, ev) => (String(ev.type).startsWith('canvas/') ? canvasProjection.reduce(v, ev, store) : v),
  });

  // 3) 每步之前：预算调度（降级事件），并注入视图增量
  ctx.on('agent/pre-step', async (e, next) => {
    const view: CanvasView = e.projections?.['canvas-view'];
    const todoNodes: NodeId[] = e.goals?.canvasNodes ?? [];
    const evict = view ? scheduler.plan(view, store, { todoNodes }) : null;
    if (evict) await e.call.appendEvent(evict);
    // renderDelta 由适配层对比上一轮快照得到；这里略
    return next();
  });

  // 4) 编辑守卫（C3）
  ctx.on('tools/pre-execute', async (e, next) => {
    if (!cfg.guard.editTools.includes(e.tool)) return next();
    const r = guard.check(e.args, e.projections['canvas-view'], store);
    if (r.allow) return next();
    if (r.autoUnfold) await e.call.appendEvent(r.autoUnfold);
    return { ok: false, output: r.message };
  });

  // 5) 大输出改写为节点引用
  ctx.on('tools/post-execute', async (e, next) => {
    const out = await next();
    if (!cfg.rewriter.tools.includes(e.tool)) return out;
    const rw = rewriter.rewrite(e.tool, e.args, String(out.output ?? ''), store);
    if (!rw) return out;
    for (const ev of rw.events) await e.call.appendEvent(ev);
    return { ...out, output: rw.text };
  });
}

/* ============================================================================
 * 附：训练 / 评测用的轨迹记录格式（M3 起收集）
 * ========================================================================== */

export interface CanvasTrajectory {
  taskId: string;
  repo: string;
  indexVersion: number;
  outcome: { resolved: boolean; tokensTotal: number; peakContext: number; turns: number };
  steps: Array<{
    turn: number;
    viewTokens: number;
    events: CanvasEvent[];           // 本步的 fold/unfold/evict
    toolCalls: string[];
    /** 事后标注：本步展开的节点是否出现在最终 patch 中（上下文命中率） */
    unfoldUsedInPatch?: Record<NodeId, boolean>;
  }>;
}
