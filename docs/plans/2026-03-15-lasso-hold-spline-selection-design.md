# 2026-03-15 Lasso 长按进入 Spline 选区编辑设计

## 1. 直接结论

可行，且建议做。

当前代码已经有一套可复用的 Spline 编辑能力（控制点、Bezier handle、外框缩放/旋转/平移、提交/取消、局部撤销重做），主要在：

- `src/components/Canvas/StrokeSplineOverlay.tsx`
- `src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts`
- `src/components/Canvas/splineStroke/splineTransformUtils.ts`
- `src/components/Canvas/splineStroke/holdDetector.ts`

Lasso 选区链路也具备明确的创建与提交边界，主要在：

- `src/components/Canvas/useSelectionHandler.ts`
- `src/stores/selection.ts`
- `src/stores/selectionGeometry.ts`

因此这件事不是“从零做一个新系统”，而是“把 stroke spline 编辑内核抽出一层，并接入 lasso 的创建提交链路”。

## 2. 目标与边界

### 2.1 本次目标

- 当工具为 `lasso` 且用户在收尾阶段触发长按时，进入 `Spline 编辑选区` 模式。
- 在该模式中支持以下能力：
1. 控制点与 handle 编辑。
2. 与现有画笔 Spline 一致的外框控制（缩放、旋转、平移）。
3. 提交/取消。
- 最终提交后写回选区（`selectionPath + selectionMask + bounds`）。

### 2.2 非目标（本轮不做）

- 不处理多轮廓同时编辑（先支持单轮廓 lasso 创建路径）。
- 不改动 `UnifiedSessionRouterV3 + Gate` 输入主链不变量。
- 不引入 legacy/hybrid 快捷键或新并行键盘分发路径。

## 3. 方案对比

### 方案 A：Lasso 独立实现一套 Spline（不推荐）

效果/用途：
- 开发初期看起来快，不需要改动现有 stroke spline 会话。

优点：
- 对现有 stroke 功能影响面小。

缺点：
- 控制点、外框、命中测试、拖拽状态机会重复实现。
- 后续两套行为很容易漂移，维护成本高。

### 方案 B：抽取共享 Spline 编辑内核，stroke/lasso 双适配（推荐）

效果/用途：
- 用户体验保持一致，逻辑复用最大化。

优点：
- 复用 `StrokeSplineOverlay` 和 `splineTransformUtils`，避免重复代码。
- 后续 iPad/跨端时共享能力更容易沉淀。

缺点：
- 首次改造要做一次会话层解耦，设计与测试投入高于方案 A。

### 方案 C：先只做 lasso 长按切换 + transform 外框，控制点编辑二期补（不推荐）

效果/用途：
- 先交付一个“可移动/缩放/旋转选区轮廓”的过渡版本。

优点：
- 交付速度快。

缺点：
- 与需求“上面会有一些控制点”不完全匹配。
- 后续补控制点会涉及二次重构，返工概率高。

## 4. 推荐落地架构（方案 B）

### 4.1 总体思路

把当前 “last-stroke spline session” 拆成：

- 共享编辑内核（几何编辑 + 外框变换 + 本地 undo/redo + overlay 交互）。
- 业务适配层：
1. `StrokeAdapter`：编辑结果采样为 synthetic stroke 并回写笔触。
2. `LassoAdapter`：编辑结果采样为 selection contour 并回写选区。

### 4.2 关键数据流

1. `lasso` 正常创建路径（`creationPoints`）。
2. 满足长按阈值后，冻结当前创建路径快照，进入 `LassoSplineSession`。
3. `StrokeSplineOverlay` 渲染曲线、控制点和变换外框。
4. 用户编辑时仅更新会话内 spline/path，不立即写 `selectionMask`。
5. 用户点击提交：
1. 将 spline 采样为闭合 contour（`SelectionPoint[]`）。
2. 调用 `resolveSelectionGeometryFromContours` 生成 `selectionMask/selectionPath/bounds`。
3. 保持现有 `selectionMode` 语义，完成一次选区提交与历史记录。
6. 用户点击取消：
1. 退出会话并恢复到进入 Spline 前的 lasso 创建态（不丢已有路径）。

### 4.3 模块拆分建议

新增文件（建议）：

- `src/components/Canvas/splineStroke/useLassoSplineSession.ts`
- `src/components/Canvas/splineStroke/lassoSplineAdapter.ts`
- `src/components/Canvas/splineStroke/lassoSplineSampling.ts`
- `src/components/Canvas/splineStroke/useLassoHoldBridge.ts`

修改文件（建议）：

- `src/components/Canvas/useSelectionHandler.ts`
- `src/components/Canvas/usePointerHandlers.ts`
- `src/components/Canvas/splineStroke/useCanvasSplineSession.tsx`（可选：升级为通用入口）
- `src/components/Canvas/index.tsx`
- `src/components/Canvas/SelectionOverlay.tsx`（编辑态可选降噪）
- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
- `src/components/Canvas/__tests__/usePointerHandlers.test.ts`
- 新增 `lasso spline` 对应测试文件

## 5. 交互与状态机约束

- 仅在 `currentTool === 'lasso'` 且 `creationPoints.length >= 3` 时允许触发长按转 Spline。
- 进入 Spline 后，常规 lasso pointer 写点暂停，避免双写路径。
- Spline 编辑态优先级高于普通 pointer 消费（与现有 last-stroke spline 一致）。
- 工具切换时行为：
1. 切走 lasso 时默认自动提交（与当前 spline 会话“切工具自动提交”保持一致）。
2. 若处于临时吸管等短暂态，沿用现有“可挂起自动提交”的规则。
- 提交只产生一次 selection 历史记录，拖拽编辑过程不写历史。

## 6. 分阶段任务清单

### Phase 0：设计冻结（0.5 天）

- 冻结 `LassoSplineSession` 状态机与提交/取消语义。
- 冻结 “进入条件、退出条件、历史写入时机”。

### Phase 1：最小可运行链路（1 天）

- 增加 lasso 长按检测桥（复用 `holdDetector`）。
- 路径 `SelectionPoint[] -> SplinePathModel` 转换。
- 复用 `StrokeSplineOverlay` 跑通控制点与外框变换。

### Phase 2：提交写回与历史一致性（1 天）

- `SplinePathModel -> SelectionPoint[]` 采样。
- 调用 `resolveSelectionGeometryFromContours` 回写选区。
- 校准 `onSelectionCommitStart/onSelectionCommitted` 协议，确保只记一次历史。

### Phase 3：稳定性与体验打磨（0.5-1 天）

- 光标、hover handle、快捷键（Enter 提交 / Esc 取消）一致性。
- 取消路径恢复、工具切换自动提交、Alt/Shift 组合键兼容。

## 7. 验证计划

### 7.1 自动化测试

- `useSelectionHandler`：
1. 长按触发进入 Spline。
2. 取消后恢复原 lasso 创建路径。
3. 提交后 `selectionPath/selectionMask/bounds` 正确。
- `usePointerHandlers`：
1. lasso spline 编辑态下阻断普通选区写点。
2. 与现有 stroke spline 编辑态互斥。
- 新增 `useLassoSplineSession.test.ts`：
1. 控制点拖拽、handle 拖拽、外框缩放/旋转/平移、本地 undo/redo。

### 7.2 手动回归

- Wacom + 鼠标各跑一轮：
1. 自由 lasso 收尾长按 -> 进入 Spline -> 调整控制点 -> 提交。
2. 进入后做缩放/旋转/平移 -> 提交，观察选区边界与蒙版一致。
3. 编辑中切工具、Esc、Enter、Alt/Shift 组合。

## 8. 风险与应对

- 风险 1：`selectionMask` 重建开销过高导致卡顿。
- 应对：编辑阶段仅更新向量预览，提交时一次性重建 mask。

- 风险 2：历史记录重复写入。
- 应对：复用 `onSelectionCommitted` 现有协议，提交点单点写历史。

- 风险 3：与当前 lasso Alt 多段模式冲突。
- 应对：进入 Spline 时冻结 Alt 多段逻辑，退出后再恢复。

- 风险 4：会话并存冲突（stroke spline / lasso spline / free transform）。
- 应对：统一“单活动编辑会话”门禁，优先级明确：`freeTransform` 与 `spline` 互斥。

## 9. 里程碑验收标准

- 用户可以在 lasso 收尾长按后稳定进入 Spline 编辑。
- 控制点 + 外框变换行为与画笔 Spline 观感一致。
- 提交后选区几何正确，且只有一条 selection 历史记录。
- 不破坏现有 last-stroke spline 与 free transform 主链路。
