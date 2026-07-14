# 移动会话状态机重构 handoff（Issue #237 后续，结构性消灭三类缺陷生成器）

> 日期: 2026-07-13
> 状态: 待实施（建议浮动移动功能稳定使用一周、无新报障后启动）
> 前置阅读: `docs/postmortem/2026-07-13-issue-237-floating-move-eleven-rounds.md`（三类缺陷生成器与本方案动机）
> 行为基准: **重构不改变任何用户可见行为**。当前 `e2e/move-tool.spec.ts`（17 用例）+ `e2e/move-floating-large.spec.ts` + 相关 70+ 单测是像素级安全网，全程必须保持绿；禁止修改既有断言"适配"新代码。
> 用途: 自包含。执行者无需对话上下文。按 M1→M5 分步实施，每步独立可验收、可合并。

## 1. 动机（现状的结构性问题）

浮动选区移动功能正确性已达标，但结构上有三个 bug 温床（11 轮修复的复盘结论）：

1. **状态散落**：会话状态分布在 `useMoveTool` 的 MoveSession ref、`stores/floatingSelectionSession` 单例、`useCanvasGpuMovePreviewPipeline` 的 activeSessionRef、`stores/selectionMovePreview`——四处各持一份，靠约定同步；`gpuHistoryEntryId` 等资源的生命周期靠 5+ 个调用点自觉维护。
2. **触发点靠调用方自觉**：anchor/cancel 需要在 10+ 个出口手工接线（deselect、Esc、切工具、图层操作、resize、保存、undo/redo、取色…），R10 审查证明"新增出口必漏"（LayerPanel、resize、保存路径都漏过）。原始 store 方法（`deselectAll` 等）可绕过钩子。
3. **双路径与集合派生分散**：mask 裁剪、tile 捕获集、偏移源各处各算，历史上多次两处算不一致。

## 2. 目标架构

### 2.1 单一状态宿主：`MoveSessionMachine`

新模块 `src/components/Canvas/moveTool/moveSessionMachine.ts`（纯 TS 类/闭包，不依赖 React）：

```ts
type MoveSessionState =
  | { phase: 'idle' }
  | { phase: 'preparing'; token: symbol }            // 异步 prepare 中，token 防过期回调
  | { phase: 'floating'; ... }                        // 浮层存活，无拖拽
  | { phase: 'dragging'; ... }                        // 手势进行中
  | { phase: 'anchoring' }                            // 合并中（同步临界区）
  // cancel/anchor 完成后回到 idle；无 closed 状态，资源随迁移释放

interface MoveSessionResources {                      // 全部资源唯一所有权在此
  gpuSourceId: string | null;
  historyEntryId: string | null;
  historySnapshotMode: 'gpu' | 'cpu';
  cpuBeforeImage: ImageData | null;
  selectionBefore: SelectionSnapshot;                 // 会话开始捕获一次，只读
  sourceBounds: TransformBounds;                      // 初始 bounds，只读
  localMask: ImageData;                               // 裁剪后的局部 mask，唯一 mask 来源
  accumulatedOffset: { dx: number; dy: number };      // 唯一偏移源
}
```

硬规则：
- **状态迁移表显式**：非法迁移（如 anchoring 中 beginGesture、preparing 中 upsert 覆写）直接 throw（dev）/拒绝+诊断（prod）。这就是 R10-P2 的"状态单调性断言"的落点。
- **资源生命周期与状态绑定**：进入 idle 时机器自身负责释放 gpuSourceId/丢弃未消费 entry/清 mask——调用方无释放义务（消灭"5 个调用点自觉 discard"）。
- **偏移单源**：GPU 预览 transform、蚂蚁线 overlay、idle 叠加、锚定 commit 全部从 `machine.getCurrentOffset()` 读取（= accumulatedOffset + 进行中手势 delta）。删除 `selectionMovePreview` store 中的独立偏移字段（该 store 退化为机器状态的只读投影或直接删除）。
- **mask/捕获集单源**：局部 mask 只在 prepare 裁剪一次存入 resources；tile 捕获集只由 `commitTransform({historyCapture})` 逐写产生（这两条已是现状，机器把它们变成唯一入口，删除备用路径）。

### 2.2 集中拦截：store 层 mutation 守卫

替代"每个出口手工接线"：

- 新模块 `src/stores/canvasMutationGuard.ts`：暴露 `guardCanvasMutation(reason)` 与 `guardSelectionMutation(reason)`，内部调用 `moveSessionMachine.anchorIfActive(reason)`（以及未来其它需要拦截的会话类型）。
- **下沉到 store**：`useDocumentStore` 的图层内容/结构变更 action（透明度、混合模式、重排、删除、resize）、`useSelectionStore` 的几何变更 action（deselectAll、selectAll、invert、path 替换）在 store 内部第一行调用对应 guard——**调用方无法绕过**。React 层现有 `onBeforeCanvasMutation`/`onBeforeSelectionMutation` 钩子保留为兼容层，逐步删除。
- Move 工具自身的选区更新（commitMoveByOffset 等）通过 guard 白名单（携带机器颁发的 token）放行，避免自拦截。
- 保存/导出/取色等**读路径**不走 mutation guard，走既有 `finalizeFloatingSelectionForReadback`（R1/R10 已建），但改为调用机器的 `composeForReadback()`（临时合成，不打断浮动）——单一实现点。

### 2.3 合成调度接口

渲染侧只问机器一个问题：`machine.getOverlayTransform()`（floating/dragging 时非空）。合成调度层（`useCanvasGpuSyncRuntime` 的帧入口）无条件在每帧查询并注入——R11 的"浮动期间任何合成帧必须带 overlay"从约定变成结构。

## 3. 实施步骤（每步可独立合并，全程测试绿）

- **M1 机器骨架 + 状态迁移表**：新建 moveSessionMachine（状态+资源+迁移断言），先作为"影子"挂在现有代码旁：现有各处状态写入时同步写入机器，机器只断言不驱动。跑全量测试 + dev 真机冒烟，收集迁移断言违例（预期暴露隐藏竞态）。违例清零后进 M2。
- **M2 偏移与 mask 单源化**：预览/蚂蚁线/idle/锚定改从机器读偏移与 mask；删除 selectionMovePreview 的独立偏移与 resolveMoveGpuSelectionMask 的分支。验收：R2/R6 相关对齐 e2e 与"拖动中蚂蚁线==内容"断言绿。
- **M3 资源所有权迁移**：gpuSourceId/historyEntryId/cpuBeforeImage/selectionBefore 移入机器，删除 useMoveTool/floatingSelectionSession/pipeline 中的重复字段与散落 discard；`floatingSelectionSession` store 退化为机器的持久化投影（供 Free Transform 互操作）或直接由机器实现其接口。验收：R7/R9/R11 相关 undo/redo e2e 绿 + "20 会话 usedBytes 有界"绿。
- **M4 mutation guard 下沉**：建 canvasMutationGuard，document/selection store 的 action 内接入；逐个删除 React 层手工接线（每删一个跑对应触发点单测）；补 R10-P1 未接线出口（LayerPanel 三处、invert/grow 等——下沉后天然覆盖）。验收：触发点矩阵单测（每个出口恰好一次 anchor）+ 全量 e2e。
- **M5 清理与文档**：删除兼容层死代码；`useMoveTool.ts` 应显著瘦身（目标 <600 行）；更新 `docs/architecture.md` 增加移动会话状态机小节；`pnpm check:all` + standard verification。

## 4. 测试要求

- 新增 `moveSessionMachine.test.ts`：全迁移表（合法/非法各一例）、资源释放于每条离开路径、token 过期回调拒绝、anchorIfActive 幂等。
- 迁移断言在 CI 中为 throw（非 warn）。
- 既有 17 e2e + 单测全程绿；M4 后补触发点矩阵参数化单测。
- 性能门槛不回退：首帧/undo/锚定 P95 与重构前基线对比（用现有 moveSelectionPerfDiag artifact 流程）。

## 5. 禁止项

- 不改变任何用户可见行为与性能门槛；发现行为分歧先停下报告，不得顺手"改进"。
- 不引入通用状态机库依赖（Zustand 之外零新依赖），机器是手写的小模块。
- 不在本次重构中扩展功能（如逐手势 undo、浮层透明度调节）——记 next_action。
- Free Transform 本次只做接口适配（经 floatingSelectionSession 投影互操作），不迁入机器。
- 每个 M 步独立提交；任一步测试不绿禁止进入下一步。

## 6. 交付格式

`status` / `summary`（M1-M5 各自完成度）/ `verification`（每步命令+结果）/ `behavior`（全量 e2e 与性能基线对比）/ `next_action` / `retry_command`
