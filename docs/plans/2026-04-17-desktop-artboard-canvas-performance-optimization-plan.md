# Desktop Artboard / Canvas Performance Optimization Plan

> 日期：2026-04-17  
> 状态：Draft v1，待执行  
> 计划置信度：0.96（高）  
> 关联文档：  
> [2026-04-13-artboard-canvas-latency-optimization-plan.md](./2026-04-13-artboard-canvas-latency-optimization-plan.md)  
> [2026-04-14-artboard-canvas-desktop-web-parity-plan.md](./2026-04-14-artboard-canvas-desktop-web-parity-plan.md)  
> [2026-04-15-desktop-artboard-ux-fix-plan.md](./2026-04-15-desktop-artboard-ux-fix-plan.md)  
> [2026-04-15-sutu-workspace-performance-refactor-plan.md](./2026-04-15-sutu-workspace-performance-refactor-plan.md)  
> 一句话结论：桌面端当前问题不是单点 I/O 慢，而是 browse 热路径、enter warm-path、return background commit、以及 benchmark 体系没有形成同一套可验证闭环；本计划的目标是先把“用户感知延迟”打下来，再把基准、阈值和回归门槛固定住。

---

## 1. 目标

本计划只解决一个明确问题：

> 桌面版 `artboard` 在进入/退出 `canvas` 编辑时，即使已有缓存，体感仍明显慢于 web；目标是在缓存命中时做到与 web 基本一致，在冷路径上做到“先响应、后补齐”。

本计划要同时交付两类结果：

1. **体验结果**：用户在 browse、enter、return 三条主链上的可感知延迟显著下降。
2. **工程结果**：建立一套能持续回答“是否变快、慢在哪、是否回归”的 benchmark 与 perf 门禁。

---

## 2. 范围与边界

### 2.1 范围内

本计划覆盖：

1. `artboard-browse` 中的高频交互热路径：select、move、scale、pan、zoom。
2. `artboard -> canvas` 的 enter 主链：mode switch、shell mount、project resolve、layer hydrate、overlay 时序。
3. `canvas -> artboard` 的 return 主链：fast-path、preview 刷新、background return commit、sync status。
4. 桌面 `.sutu` 路径下的 warm-path / cold-path / cache-hit 行为。
5. benchmark、instrumentation、性能门禁和落地节奏。

### 2.2 范围外

本计划不做：

1. 旧 `.sutuboard + sidecar` 路径的体验打磨。
2. ORA / PSD 作为热保存主链的回归式增强。
3. brush / renderer 主绘制链的大范围重构。
4. iPad 或非桌面平台适配。
5. 为“兼容旧路径”添加新的长期 fallback 分支。

### 2.3 前提

本计划默认：

1. 桌面 `artboard` 主工作格式以 `.sutu` 为基线。
2. `artboard-inline-edit` 是当前主交互模型，不回退到旧的 standalone enter/return 语义。
3. “已有缓存”和“已有 preview”不是一个概念；本计划的 cache-hit 以 **可直接进入编辑的 warm data** 为准。

---

## 3. 成功标准

### 3.1 用户体验标准

必须达到：

1. browse 模式下拖动 item、平移 viewport、滚轮缩放时，不再出现稳定可感知卡顿。
2. cache-hit enter 时，不再出现明显的空白 canvas 或后知后觉的 loading；界面应立即进入编辑态。
3. cache-hit return 时，用户应立即回到 artboard，并看到最新 preview；后台保存失败只影响 sync badge，不反向阻塞交互。
4. 冷路径允许慢，但必须先给出稳定反馈，不能出现“像没点到”的无响应阶段。

### 3.2 定量阈值

建议把以下阈值作为首版性能门槛：

1. `browse pointermove -> visible item move`：P95 `< 16ms`（50 items），P95 `< 24ms`（200 items）。
2. `browse wheel/pan -> visible viewport update`：P95 `< 16ms`。
3. `enter click -> mode switch`：P95 `< 32ms`。
4. `enter click -> shell visible`：P95 `< 80ms`（warm），P95 `< 150ms`（cold）。
5. `enter click -> first interactive stroke ready`：P95 `< 120ms`（warm），P95 `< 350ms`（cold）。
6. `return click -> artboard visible`：P95 `< 50ms`。
7. `return click -> preview refreshed in memory`：P95 `< 120ms`（warm），P95 `< 300ms`（cold）。
8. `return click -> durable persist settled`：允许后台完成，但 P95 `< 1200ms`；失败率必须可观测。

这些阈值的重点不是追求极限，而是建立“web parity”和“不可感知阻塞”的清晰红线。

---

## 4. 当前问题归因

当前性能问题分四层，而不是一个单点瓶颈。

### 4.1 Browse 热路径仍然不是纯前台交互

历史计划已经证明 browse 模式的问题不是 enter/return 的附属症状，而是根因之一：

1. 高频手势和 durable board state 更新耦合过深。
2. preview / autosave / persist queue 的语义容易回流到 browse 交互层。
3. 这会放大 enter/return 期间的资源争用和状态门控问题。

结论：browse smoothness 必须被视为本计划的一级目标，而不是“后续再看”。

### 4.2 Enter 路径当前有“壳已热、编辑未热”的错位

当前桌面端已有：

1. `LazyCanvas` 预热。
2. background canvas workspace 保活。
3. snapshot / projectData cache。

但现状仍然存在：

1. cache-hit enter 时仍要重新 `mountProjectShellIntoDocument(...)`。
2. 仍要重新跑 `hydrateProjectLayerImages(...)`。
3. warm module、warm canvas 容器、warm editable session 三者并未统一建模。

这意味着“明明已经缓存命中，用户还是在等一轮进入流程”。

### 4.3 Return 路径已经部分后台化，但体验语义还没有彻底收口

当前 return 已具备：

1. zero-change fast-path。
2. 先切回 artboard，再启动 background return commit。
3. 先更新内存 preview / managed snapshot，再 durable persist。

但仍有两个风险点：

1. `returnCommitState` 与交互门控耦合过深时，用户仍会感知“保存中不能操作”。
2. return commit 与 browse/enter 共享主线程和缓存资源时，仍会拖慢后续交互。

结论：return 的问题不只是“写盘慢”，更是“后台状态还在污染前台体验”。

### 4.4 现有 benchmark 体系是割裂的

当前已有三类观测，但不能独立回答本问题：

1. `src-tauri/src/bin/sutu_workspace_benchmark.rs`
   适合衡量 `.sutu` metadata-only save、dirty tile transport、board shell load、canvas snapshot load。
   它明确不覆盖 frontend request build / IPC / shell mount / hydrate。
2. `src/benchmark/*`
   适合衡量笔刷实时绘制链路的 FPS / latency / lagometer，不覆盖 artboard browse、enter、return。
3. `src/artboard/perf.ts`
   已经覆盖 enter/return 多段 perf label，并可导出 NDJSON，但缺少统一聚合脚本、明确 cache-hit 标签和回归门槛。

结论：现有工具够做第一轮诊断，不够做 acceptance-grade benchmark。

---

## 5. 优化原则

本计划统一采用五条原则。

### 5.1 Transient-First

高频交互先写 transient state，不直接写 durable board state。

适用范围：

1. browse item move / scale。
2. browse viewport pan / zoom。
3. enter / return 过程中的短时 UI 显示状态。

### 5.2 Shell-First

用户点击后必须先看到稳定的壳层反馈，再等待重数据补齐。

适用范围：

1. enter canvas。
2. startup restore to artboard。
3. return to artboard。

### 5.3 Memory-First Preview

只要内存里已经有足够生成最新 preview 的结果，就先刷新 artboard；durable persist 放到后台。

### 5.4 Commit-Later

snapshot build、preview encode、tile write、SQLite commit、checkpoint 等 durable 工作只进入后台队列，不再进入用户点击的主路径。

### 5.5 Benchmark-First Acceptance

任何“感觉快了”的改动都必须落到统一 benchmark 报告里：

1. 同一条链路的 P50 / P95 / max。
2. warm / cold / fallback 命中率。
3. web / tauri 对照。

---

## 6. 基准体系设计

## 6.1 目标

建立三层 benchmark，分别回答三个问题：

1. **底层是否慢**：`.sutu` 持久化和 transport 有没有结构性瓶颈。
2. **前台是否慢**：browse / enter / return 的用户可感知时间线到底慢在哪。
3. **是否回归**：改动后能否稳定低于阈值，而不是偶然快一次。

---

## 6.2 Layer 1：保留 Rust workspace micro-benchmark

继续使用：

1. `pnpm benchmark:workspace`
2. `src-tauri/src/bin/sutu_workspace_benchmark.rs`

它继续负责：

1. `metadata_only_save`
2. `dirty_tile_transport_save`
3. `load_board_shell`
4. `load_canvas_snapshot`
5. `load_canvas_snapshot_transport`

本层不改目标，只补两个要求：

1. 作为 navigation benchmark 的 backend 子证据保留。
2. 结果输出里固定保留 request build / IPC 不覆盖的说明，避免误用为全链路 UX 结论。

---

## 6.3 Layer 2：新增 Artboard Navigation Benchmark

新增一个专门面向 artboard UX 的 benchmark 层，建议命名：

1. `artboard_navigation_benchmark`
2. 或前端脚本入口 `pnpm benchmark:artboard-nav`

### 覆盖场景

必须至少覆盖 6 个场景：

1. `browse_pan_50_items`
2. `browse_drag_50_items`
3. `enter_warm_cache_hit`
4. `enter_cold_disk_hit`
5. `return_clean_fast_path`
6. `return_dirty_background_commit`

### 覆盖维度

每个场景必须记录：

1. `runtime`: `web | tauri`
2. `cache_state`: `warm | cold | fallback`
3. `item_count`
4. `canvas_size`
5. `duration_p50 / p95 / max`
6. `failure_count`

### 首版实现建议

首版不要求一上来自动驱动完整 UI；可以分两步：

1. **Step A**：基于 `artboard-perf` 日志和轻量脚本聚合，先做半自动 benchmark。
2. **Step B**：再接 browser automation / Playwright 或内部 action hook，做可重复回放。

这能避免一开始把时间都花在 UI 驱动器，而不是先把指标闭环建起来。

---

## 6.4 Layer 3：用 `artboard-perf` 作为立即基线

`src/artboard/perf.ts` 已经是当前最有价值的诊断来源，首轮必须直接使用。

### 已有标签

当前已有：

1. `enter click -> mode switch`
2. `enter canvas total`
3. `enter canvas project load`
4. `canvas shell mount`
5. `canvas layer hydrate`
6. `return click -> mode switch`
7. `return to board total`
8. `artboard flow`

### 必补字段

为了让它能承担 benchmark 基线，建议补以下字段：

1. `cache_hit`: `true | false`
2. `cache_source`: `canvasProjectDataCache | managedSnapshots | desktopCache | sutuTransport | sourcePath`
3. `overlay_visible_ms`
4. `first_interactive_ms`
5. `browse_item_count`
6. `return_path`: `fast | background | fallback`
7. `persist_started_before_ready`: `true | false`

### 输出方式

继续保留 NDJSON，但新增一个聚合脚本，例如：

1. `scripts/artboard-perf-report.mjs`

输出：

1. 场景分组摘要表
2. P50 / P95 / max
3. warm / cold / fallback 命中率
4. 最近一次基线与当前分支对比

---

## 6.5 前端 benchmark runner 的定位调整

`src/benchmark/BenchmarkRunner.ts` 不再承担 artboard UX benchmark，只继续服务笔刷实时渲染性能。

原因：

1. 现有默认 scenario 全是 stroke replay。
2. 它的输出是 FPS / render latency / lagometer，而不是 navigation UX timing。
3. 强行把 artboard enter/return 塞进去，只会让一个工具承担两套完全不同的模型。

建议：

1. 保留 `src/benchmark/*` 现有定位。
2. 给 artboard navigation 单独建立结果 schema。
3. 最终在 DebugPanel 或单独脚本里统一展示两套报告。

---

## 6.6 基线采样矩阵

首轮 benchmark 统一用下表采样：

| Case | Runtime | Board Size | Canvas Size | Warm State | Notes |
|---|---|---:|---:|---|---|
| B1 | web | 20 items | 2K | warm | 当前 web 体验基线 |
| B2 | tauri | 20 items | 2K | cold | 桌面冷启动基线 |
| B3 | tauri | 20 items | 2K | warm | 桌面缓存命中目标 |
| B4 | tauri | 100 items | 2K | warm | browse 压测 |
| B5 | tauri | 20 items | 4K | warm | 大画布 enter/return |
| B6 | tauri | 20 items | 8K | warm | 极限回归样本 |

每个 case 至少 20 次迭代，记录 P50 / P95 / max。

---

## 7. 目标架构与落地方案

## 7.1 Workstream A：Browse 热路径彻底前台化

### 目标

让 browse 成为真正的 transient-first 交互层，不再被 save / preview / persist 语义污染。

### 核心改动

1. item move / scale 期间只更新 transient transform。
2. viewport pan / zoom 期间只更新 transient viewport。
3. pointerup / settle 时再一次性 commit 到 runtime board state。
4. browse UI state 不再触发实时 autosave。

### 主要文件

1. `src/components/Artboard/ArtboardWorkspace.tsx`
2. `src/stores/artboard.ts`
3. 必要时补小型 interaction state 模块，但避免再造大 store。

### 验收

1. browse 期间不触发 `.sutu` persist request。
2. 50 items / 200 items 下 pointermove P95 达标。
3. 拖动中无明显 React tree 抖动。

---

## 7.2 Workstream B：把 Enter 的 warm-path 变成真正热路径

### 目标

“已有缓存”必须等于“能快速进入编辑”，而不是“还是重新 mount + hydrate 一遍”。

### 核心改动

1. 明确区分 `warm editable session` 与普通 snapshot cache。
2. 浏览态对当前选中 item / 最近打开 item 做低优先级 warmup。
3. enter 时优先命中 `canvasProjectDataCache + layer payloads`，避免退回 disk load。
4. 如果目标 item 已完成 warm hydrate，则直接进入 `ready`，跳过 loading overlay。
5. enter 期间的 background board persist 后移到 `ready` 后或 idle，再不与点击主链竞争。

### 主要文件

1. `src/artboard/storeCanvasNavigation.ts`
2. `src/artboard/canvasEntry.ts`
3. `src/artboard/snapshotCache.ts`
4. `src/artboard/storeWarmManagedSnapshot.ts`
5. `src/AppCanvasWorkspace.tsx`
6. `src/App.tsx`

### 验收

1. warm enter 时 overlay 不再稳定可见。
2. `enter canvas total` 和 `canvas layer hydrate` 显著下降，且 warm/cold 差异可被 perf log 量化。
3. warm-path 命中率可观测。

---

## 7.3 Workstream C：Return 的 UI 语义完全后台化

### 目标

用户点击 return 后，当帧回到 artboard；preview 立即更新；后台 commit 只改 sync state。

### 核心改动

1. 任何 dirty return 都先保证 artboard 可交互，再做 background commit。
2. `returnCommitState` 不再作为 browse 全局禁用条件。
3. preview、item size、managed snapshot 先以内存 head 更新。
4. persist failure 只标记 `retrying / unsynced`，不回滚已显示的 preview。

### 主要文件

1. `src/artboard/storeCanvasNavigation.ts`
2. `src/artboard/returnCommit.ts`
3. `src/components/Artboard/ArtboardWorkspace.tsx`
4. `src/stores/artboard.ts`

### 验收

1. `return click -> artboard visible` 达标。
2. dirty return 期间仍可选中、移动、再次进入其他 canvas。
3. sync badge 语义正确，失败可重试。

---

## 7.4 Workstream D：`.sutu` 读写继续 tile-native 化，但只做高 ROI 项

### 目标

把后端真正慢的部分持续往 tile-native transport 推进，但不让这项工作阻塞前台 UX 收口。

### 核心改动

1. metadata-only save request 继续瘦身。
2. dirty return commit 优先走 dirty tile / native raster payload。
3. canvas load 尽量直接返回前端可消费 transport payload，减少重建 layer PNG 的中间态。
4. 保留必要冷路径 fallback，但必须被显式计数。

### 主要文件

1. `src-tauri/src/bin/sutu_workspace_benchmark.rs`
2. `src-tauri/src/workspace/*`
3. `src/artboard/persistence.ts`
4. `src/artboard/projectBridge.ts`

### 验收

1. Rust workspace benchmark 中 `dirty_tile_transport_save`、`load_canvas_snapshot_transport` 继续下降。
2. fallback 命中率被记录，而不是静默发生。

---

## 7.5 Workstream E：统一 benchmark 与 perf 报告

### 目标

让“感觉快了”变成“报告里确实快了”。

### 核心改动

1. 新增 navigation benchmark 结果 schema。
2. 新增 `artboard-perf` 聚合脚本。
3. 报告里固定展示 warm/cold/fallback 分组。
4. DebugPanel 或 CLI 能一键导出最新报告。

### 主要文件

1. `src/artboard/perf.ts`
2. `scripts/artboard-perf-report.mjs`
3. 如需要，再新增 `src/benchmark/artboardNavigation/*` 或 `scripts/benchmark-artboard-nav.mjs`

### 验收

1. 任一分支可在 10 分钟内复现完整导航报告。
2. 报告可直接对比 web 与 tauri。
3. 回归阈值和失败条件固定成文档规则。

---

## 8. 执行顺序

严格按用户感知收益排序，避免先做大而慢的后端重构。

### Phase 0：建立基线

1. 打开 `artboard-perf`。
2. 采集 web / tauri 的 warm/cold enter/return 样本。
3. 跑一次 `pnpm benchmark:workspace`，记录 `.sutu` 底层基线。
4. 固定首版阈值表。

**输出**：一份 baseline 报告。

### Phase 1：Browse 热路径收口

1. browse move / pan / zoom 彻底脱离 save 语义。
2. 调整交互门控，只保留真正需要冻结的状态。

**原因**：如果 browse 仍卡，任何 enter/return 优化都会被日常操作体感抵消。

### Phase 2：Enter warm-path 收口

1. 增强 warmup。
2. 建立真正的 cache-hit fast-path。
3. 把 enter 期间的 durable persist 彻底移出主链。

### Phase 3：Return 后台语义收口

1. 保证 preview 立即刷新。
2. background return commit 不再阻塞 browse。
3. retry / unsynced 语义固定。

### Phase 4：高 ROI backend/transport 持续优化

1. 继续压低 `.sutu` transport / load / save 成本。
2. 以 workspace benchmark 作为子基准跟踪。

### Phase 5：benchmark 门禁成型

1. 输出 navigation benchmark。
2. 输出 perf 聚合脚本。
3. 固定回归阈值。

---

## 9. 风险与约束

### 9.1 风险：把 warm-path 做成隐式魔法

风险：看似命中缓存，实际依赖不稳定的内存状态，导致复现困难。

约束：

1. 必须显式记录 `cache_hit` 与 `cache_source`。
2. 所有 warm-path 都要有可观测标签。

### 9.2 风险：过早把后端 transport 大改和前台 UX 改绑死

风险：后端大重构会拖慢整个落地周期。

约束：

1. Phase 1 到 Phase 3 优先解决前台体验语义。
2. backend 只做高 ROI、可独立验证的改动。

### 9.3 风险：sync 状态语义不清导致“看起来快，但数据不安全”

约束：

1. `saving / retrying / unsynced` 必须稳定呈现。
2. app exit 必须有 bounded flush 与恢复策略。

### 9.4 风险：benchmark 做成了开发期脚本，而不是回归工具

约束：

1. benchmark 输出必须结构化。
2. 必须固定场景和阈值。
3. 必须支持跨分支对比。

---

## 10. 文件级落地清单

### 第一批必改

1. `src/components/Artboard/ArtboardWorkspace.tsx`
2. `src/stores/artboard.ts`
3. `src/artboard/storeCanvasNavigation.ts`
4. `src/artboard/canvasEntry.ts`
5. `src/artboard/returnCommit.ts`
6. `src/artboard/perf.ts`

### 第二批高 ROI

1. `src/artboard/snapshotCache.ts`
2. `src/artboard/storeWarmManagedSnapshot.ts`
3. `src/App.tsx`
4. `src/AppCanvasWorkspace.tsx`
5. `src/artboard/projectBridge.ts`
6. `src/artboard/persistence.ts`

### 基准与工具

1. `src-tauri/src/bin/sutu_workspace_benchmark.rs`
2. `scripts/artboard-perf-report.mjs`
3. 如需要，再新增 `scripts/benchmark-artboard-nav.mjs`

---

## 11. 验收清单

本计划完成时，必须同时满足以下条件：

1. 浏览态下移动 item、平移 viewport、缩放 viewport，不再触发前台 durable persist。
2. cache-hit enter 时，桌面端体感与 web 基本一致，overlay 不再稳定可见。
3. dirty return 时，preview 立即可见，browse 不再被 background commit 锁住。
4. `artboard-perf` 能区分 warm/cold/cache source，并可输出聚合报告。
5. `pnpm benchmark:workspace` 与 navigation benchmark 都有当前基线和改造后结果。
6. 文档中定义的阈值有对应样本，不是空规则。

---

## 12. 立即执行建议

如果按最小风险开始，建议从下面三件事启动：

1. 先补 `artboard-perf` 的 `cache_hit/cache_source/first_interactive_ms` 字段和聚合脚本，把基线跑出来。
2. 再收 browse 热路径，把 UI 态与 durable save 彻底脱钩。
3. 然后只攻 enter warm-path，把“已有缓存仍慢”这件事先做掉。

原因很简单：

1. 这三步能最快把用户最敏感的问题压下去。
2. 这三步都能用当前代码结构渐进落地，不需要先推翻后端。
3. 做完后再推进 return 细化和 transport 深化，风险最低。

---

## 13. 最终判断

桌面端 `artboard` 的性能问题已经不是“再补几个缓存”能解决的阶段。真正需要收口的是一条完整闭环：

1. browse 是纯前台交互。
2. enter 的 cache-hit 真正变成 warm fast-path。
3. return 的保存彻底后台化，只留下 preview 和 sync status 在前台。
4. benchmark 把这三条链路固定成可回归的数字。

只有这四件事一起成立，桌面端才会从“功能上能用”进入“体感上和 web 对齐”的状态。