# Issue #167 Brush 直线模式（Classic / Ruler）执行计划（v1）

**日期**: 2026-03-04  
**状态**: Draft v1（待评审）  
**关联 Issue**: `#167`  
**目标分支**: `feat/167-brush-brush-classic-ruler-ps`

## Implementation Plan

## 1. 直接结论

建议采用“**保留现有 Shift 直线行为作为 Ruler，新增 Classic 分支并显式可切换**”的方案推进。

1. UI 层在 Brush Toolbar 增加 `lineMode` 切换（`Classic` / `Ruler`），并持久化到 settings。  
2. Runtime 层在现有 `useShiftLineMode` 基础上增加模式分流，避免重写整条输入链。  
3. `Ruler` 语义保持现状，优先保证老用户零回归。  
4. `Classic` 补齐 Issue 中要求的三点：Shift+Click 连续折线、压力插值、Shift+Drag 仅水平/垂直吸附。  
5. 严格遵守输入不变量：`wintab/macnative/pointerevent` 均先进入 `UnifiedSessionRouterV3 + Gate`，不新增旁路写主队列。

---

## 2. 现状基线（代码事实）

1. 现有直线逻辑集中在 `src/components/Canvas/useShiftLineMode.ts`，已具备：  
   `anchor`、`lockLine`、`constrainPoint`、`guideLine`、`onStrokeEnd`。  
2. 当前存在 `Ctrl+Shift` 的 45° 吸附（8 方向）；这更接近“标尺式”约束，不是 Issue 要求的 Classic 语义。  
3. `usePointerHandlers.ts` 在笔触 `pointerdown` 时会调用 `lockShiftLine` 与 `constrainShiftLinePoint`，并将点写入统一入口后的 `pendingPointsRef/inputQueueRef`。  
4. `BrushToolbar.tsx` 尚无 `lineMode` 控件。  
5. `useToolStore` 尚无 `lineMode` 字段与 action；目前只存在 `tilingEnabled/tilingPreviewEnabled` 一组相似 UI 状态。  
6. `useBrushRenderer` 目前只暴露 `getLastDabPosition`，未暴露 last dab pressure，无法直接满足 Classic 的 `p0 -> p1` 明确插值策略。

---

## 3. 需求映射（Issue -> 可执行目标）

### 3.1 UI/状态目标

1. 在 Brush Toolbar 新增直线模式切换控件：`Classic` / `Ruler`。  
2. 新增全局状态 `lineMode: 'classic' | 'ruler'`。  
3. 默认值设为 `ruler`（对齐当前线上行为，降低回归风险）。  
4. 跨会话持久化 `lineMode`。

### 3.2 Classic 行为目标

1. Shift+Click：从“最后有效 dab 锚点”到点击点绘制直线段。  
2. 连续 Shift+Click：段结束后更新锚点，支持连续折线。  
3. 压力规则：沿段执行 `p(t)=lerp(p0,p1,t)`；`p1` 缺失时按统一回退规则取值。  
4. Shift+Drag：仅 0°/90° 锁轴，不启用 45°。

### 3.3 Ruler 行为目标

1. 保持当前行为与手感不变。  
2. 不引入快捷键分发旁路，不改 Unified 输入入口。

---

## 4. 方案对比与选型

### 方案 A（推荐）：在 `useShiftLineMode` 内部做模式策略分流

1. 思路：沿用当前 Hook，增加 `mode` 参数，按 `classic/ruler` 切换几何与按键语义。  
2. 优点：改动收敛，复用现有测试与调用点，回归面可控。  
3. 缺点：Hook 复杂度会上升，需要补充模式分支测试。

### 方案 B：拆成两个 Hook（`useClassicLineMode` / `useRulerLineMode`）

1. 思路：彻底拆分逻辑，由上层切换。  
2. 优点：语义边界清晰。  
3. 缺点：接入点增多，短期内重复代码多，重构成本高于本 Issue 目标。

### 方案 C：将模式逻辑直接下沉到 `usePointerHandlers`

1. 思路：不改 `useShiftLineMode`，在 pointer 侧硬分支。  
2. 优点：短期可做。  
3. 缺点：几何状态和输入状态耦合，后续维护成本高，不利于测试。

**结论**: 选择方案 A。

---

## 5. 详细设计（按模块）

### 5.1 状态与持久化

目标文件：

1. `src/stores/tool.ts`  
2. `src/stores/__tests__/tool.test.ts`

设计：

1. 新增类型 `BrushLineMode = 'classic' | 'ruler'`。  
2. 在 `ToolState` 增加：
   `lineMode`、`setLineMode(mode)`、`toggleLineMode()`（可选）。  
3. 初始值：`lineMode: 'ruler'`。  
4. `persist.version` 从 `11` 升级到 `12`。  
5. `migrate` 对旧版本补齐 `lineMode='ruler'`。  
6. `partialize` 增加 `lineMode`，确保重启可恢复。

测试新增点：

1. 默认值为 `ruler`。  
2. `setLineMode('classic')` 生效且可持久化。  
3. v11 -> v12 迁移后，旧数据自动补齐 `lineMode='ruler'`。

### 5.2 Toolbar 与 i18n

目标文件：

1. `src/components/Toolbar/BrushToolbar.tsx`  
2. `src/components/Toolbar/Toolbar.css`  
3. `src/locales/en-US.json`  
4. `src/locales/zh-CN.json`  
5. `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`

设计：

1. 增加 `lineMode` 切换控件（下拉或双态按钮组）。  
2. 文案使用 i18n key，不新增硬编码字符串。  
3. 新增 key 建议：
   `toolbar.brush.lineMode`、`toolbar.brush.lineMode.classic`、`toolbar.brush.lineMode.ruler`。  
4. 与现有 `tool-option-btn` 风格一致，保持工具栏视觉一致性。

测试新增点：

1. i18n 渲染正确。  
2. 切换控件可更新 store 的 `lineMode`。  
3. 刷新后 `lineMode` 从持久化恢复。

### 5.3 运行时策略（Classic / Ruler 分流）

目标文件：

1. `src/components/Canvas/useShiftLineMode.ts`  
2. `src/components/Canvas/index.tsx`

设计：

1. `useShiftLineMode` 增加 `mode: 'classic' | 'ruler'` 参数。  
2. `index.tsx` 从 `useToolStore` 读取 `lineMode` 并下传。  
3. Ruler 分支保持当前语义：  
   Shift 线段锁定 + Ctrl+Shift 45° 吸附 + 锚点更新逻辑不变。  
4. Classic 分支新增语义：  
   Shift 拖拽仅支持水平/垂直锁轴，不启用 45°。  
5. 轴锁建议使用“阈值后锁定”的策略：  
   当 `abs(abs(dx)-abs(dy)) >= threshold` 后确定轴向，减少抖动。

### 5.4 Classic 的 Shift+Click 折线与压力插值

目标文件：

1. `src/components/Canvas/usePointerHandlers.ts`  
2. `src/components/Canvas/useStrokeProcessor.ts`  
3. `src/components/Canvas/useBrushRenderer.ts`

设计要点：

1. 锚点数据从仅 `(x,y)` 扩展为 `(x,y,pressure)` 语义来源。  
2. 新增 last dab sample 获取能力（至少暴露 pressure），供 `onStrokeEnd` 写回锚点。  
3. Classic 下 Shift+Click 触发“锚点到点击点”的段生成，复用现有笔刷插值链，不新增旁路渲染。  
4. 段压力规则：
   `p0 = anchor.pressure`；`p1` 优先点击事件压力，其次当前笔尖压力采样，否则回退 `p0`。  
5. 段结束后锚点更新到段终点，支持连续 Shift+Click 折线。

实现边界：

1. 不改变 `UnifiedSessionRouterV3 + Gate` 的入口次序。  
2. 不允许后端直接写绘制主队列。  
3. 合成路径继续走现有 `initializeBrushStroke -> process -> finishCurrentStroke` 状态机。

### 5.5 回归保护与兼容策略

1. `lineMode='ruler'` 作为默认值，保证升级后老用户行为不变。  
2. `lineMode='classic'` 仅改 Shift 直线交互，不影响普通自由笔触。  
3. 不改 Alt 吸色、Tiling、GPU commit/readback 等非本 Issue 目标逻辑。  
4. 如 Classic 在 native 输入链路出现不一致，允许临时加 debug trace，但不引入常驻并行消费路径。

---

## 6. 分阶段落地与退出条件

### Phase 0：计划冻结与基线确认（必须）

任务：

1. 锁定 `lineMode` 数据模型与默认值。  
2. 明确 Classic 的压力回退规则与锁轴阈值。  
3. 记录当前 Ruler 行为作为回归基线。

退出条件：

1. 评审通过 v1 计划。  
2. Classic/Ruler 行为边界无歧义。

### Phase 1：状态与 UI（必须）

任务：

1. 完成 `useToolStore` 的 `lineMode` 字段、action、persist 与 migration。  
2. 完成 BrushToolbar 控件接入与 i18n 补齐。  
3. 更新 Toolbar 与 ToolStore 对应测试。

退出条件：

1. `lineMode` 可切换并可持久化。  
2. i18n 无 key 泄漏。

### Phase 2：Classic/Ruler 运行时（必须）

任务：

1. `useShiftLineMode` 增加模式分流。  
2. Classic 实现 Shift+Drag 水平/垂直锁轴。  
3. Classic 实现 Shift+Click 折线段生成与锚点连续更新。  
4. 接入 last dab pressure，完成 `p0->p1` 规则闭环。

退出条件：

1. Classic 与 Ruler 均可稳定运行。  
2. Ruler 行为与基线一致。

### Phase 3：自动化测试补齐（必须）

任务：

1. `src/components/Canvas/__tests__/useShiftLineMode.test.ts` 增加 Classic/Ruler 分支用例。  
2. `src/components/Canvas/__tests__/usePointerHandlers.test.ts` 增加 Classic Shift+Click 与锁轴行为用例。  
3. `src/stores/__tests__/tool.test.ts` 增加 `lineMode` persist/migrate 用例。  
4. `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx` 增加 line mode UI 用例。

退出条件：

1. 新增测试全部通过。  
2. 现有 Canvas/Toolbar/Store 关键测试无回归。

### Phase 4：回归验收（必须）

任务：

1. 自动化回归：
   `pnpm -s vitest src/components/Canvas/__tests__/useShiftLineMode.test.ts`  
   `pnpm -s vitest src/components/Canvas/__tests__/usePointerHandlers.test.ts`  
   `pnpm -s vitest src/stores/__tests__/tool.test.ts`  
   `pnpm -s vitest src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`  
2. 全量检查：
   `pnpm check:all`。  
3. 手动验收（见第 8 节）。

退出条件：

1. 自动化 + 手测通过。  
2. `wintab/macnative/pointerevent` 三路入口链路无旁路回归证据。

---

## 7. 非目标（本 Issue 不做）

1. 不新增独立“标尺工具”或几何辅助系统。  
2. 不修改快捷键统一命令系统结构。  
3. 不改 GPU-first 主渲染链路与导出 readback 策略。  
4. 不在本次引入 iPad 端适配实现。

---

## 8. 人工验收步骤（逐步）

### 场景 A：模式切换与持久化

1. 打开 Brush Toolbar，切换 `Ruler -> Classic`。  
2. 重启应用。  
3. 预期：模式保持为 Classic；再切回 Ruler 同理。

### 场景 B：Classic Shift+Click 连续折线

1. 普通画一笔，建立锚点。  
2. 按住 Shift，在远处点击一次。  
3. 再保持 Shift 连续点击多个点。  
4. 预期：每次都从上次终点连到新点，形成连续折线，无断裂。

### 场景 C：Classic 压力插值

1. 使用数位笔执行 Shift+Click 线段。  
2. 对比段首和段尾粗细变化。  
3. 预期：线段粗细沿路径连续变化，无突变台阶。

### 场景 D：Classic Shift+Drag 锁轴

1. 按住 Shift 拖拽，分别做近水平和近垂直拖动。  
2. 预期：仅吸附到水平或垂直；不出现 45° 吸附。

### 场景 E：Ruler 回归

1. 切到 Ruler，重复当前线上常用操作。  
2. 预期：行为与本次改动前一致，无新增异常。

### 场景 F：三路输入链路回归

1. 在 PointerEvent、WinTab、MacNative（可用环境）各做一轮 Shift 直线测试。  
2. 预期：三路均通过统一入口，均可稳定绘制，无丢笔、串笔、旁路消费。

---

## Task List

- [ ] T0 冻结 `lineMode` 数据模型与 Classic 压力/锁轴规则  
- [ ] T1 `useToolStore` 增加 `lineMode` 与 persist/migrate（v12）  
- [ ] T2 BrushToolbar 增加 Classic/Ruler 切换并补齐 i18n  
- [ ] T3 `useShiftLineMode` 实现 Classic/Ruler 策略分流  
- [ ] T4 `usePointerHandlers` 接入 Classic Shift+Click 段生成  
- [ ] T5 `useBrushRenderer/useStrokeProcessor` 补齐 last dab pressure 锚点回写  
- [ ] T6 增加并通过 Canvas/Toolbar/Store 相关测试  
- [ ] T7 执行手动验收并输出回归结论

---

## Thought

**当前置信度**: `0.84`（中高）

主要不确定点：

1. Classic 的“Shift+Click 段生成”要在不破坏现有状态机和统一入口约束下落地，细节需要实现时做一次最小 PoC。  
2. 压力插值是否完全由现有笔刷插值链保证，需要通过实际渲染采样验证；若不足，需补充显式 pressure 序列插值。  
3. 不同驱动下点击事件 pressure 可靠性不同，`p1` 回退策略必须在实现中固定并测试覆盖。

缓解策略：

1. 先在 pointerevent 路径闭环，再回归 wintab/macnative。  
2. 以 `ruler` 默认值控制发布风险。  
3. 通过单测 + 手测双轨验证，确保 Classic 新行为与 Ruler 旧行为边界清晰。
