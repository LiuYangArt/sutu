# 2026-03-17 Lasso Polygonal 进入 Spline 的角点保留与 Mask 一致性计划

## 直接结论

这一轮不应再把问题拆成几个零散小修，而应把它视为同一条链路上的三个相关缺陷一起治理：

1. `lasso` 在 `polygonal` 模式下，按住 `Alt` 再长按时，也必须能进入 spline 编辑态。
2. 进入 spline 后，`polygonal` 顶点必须保留为“硬转折语义”，不能全部退化成平滑点。
3. spline 编辑态里看到的预览轮廓，必须与最终提交后的 selection mask 完全一致；当前“预览是多边形、提交后边缘变弧线”的现象，说明提交链路和预览链路没有使用同一份几何语义。

因此，这次建议按“语义保留 + 编辑能力 + 导出一致性”三段一起设计，而不是只修一个表面现象。

---

## 背景与当前问题

### 已确认的现状

1. `lasso` 已支持长按进入 spline 编辑。
2. `Polygon` 按钮已支持转换为多边形，`Shift + 点击` 已约定为正多边形。
3. 进入 spline 后的预览轮廓，用户视觉上可以看到正确的多边形形状。
4. 但提交后，部分边会弯成弧线，最终选区 mask 与编辑态不一致。

### 新增目标

1. `Alt` 只是 `lasso` 创建阶段的输入模式切换键，不应该阻止长按进入 spline。
2. `polygonal` 点进入 spline 后，应保留为硬边拐点。
3. 用户需要在 spline 编辑态中自由把某个点在“硬点 / 平滑点”之间切换。
4. 右键菜单的样式要与现有 context menu 体系一致，例如 selection / free transform 那一套。

---

## 术语冻结

本次直接复用当前 spline 数据模型已有术语，不新增产品名词：

1. `corner anchor`
   中文建议统一叫“角点”。
   含义：该点为硬转折点，默认不形成圆滑过渡。
2. `smooth anchor`
   中文建议统一叫“平滑点”。
   含义：该点两侧通过 handle 形成平滑曲线过渡。

当前代码基础已经存在：

1. [`types.ts`](/Users/apple/CodeProjects/sutu/src/components/Canvas/splineStroke/types.ts) 中已有 `SplineAnchorKind = 'smooth' | 'corner'`
2. [`useCanvasLassoSplineSession.tsx`](/Users/apple/CodeProjects/sutu/src/components/Canvas/splineStroke/useCanvasLassoSplineSession.tsx) 的 handle 编辑逻辑已经按 `anchor.kind === 'smooth'` 区分行为

所以这次不需要引入第三种点型作为首版方案。

---

## 方案对比

### 方案 A：删除角点 handle（不推荐）

效果：

1. `corner` 点的数据结构里直接没有 `handleIn / handleOut`

问题：

1. 需要把大量现有 spline 代码从“handle 永远存在”改成“handle 可能不存在”
2. 命中测试、path 构建、拖拽、序列化都要加判空
3. 会放大实现面，风险高

### 方案 B：保留 handle 字段，但把 handle 折叠到锚点（推荐）

效果：

1. `corner` 点在数据层仍保留 `handleIn / handleOut`
2. 几何层令 `handleIn = anchor`、`handleOut = anchor`
3. UI 层默认不显示角点 handle

优点：

1. 与现有 `SplineAnchor` 结构完全兼容
2. 直线边天然成立
3. 后续把角点切成平滑点时，不需要改数据结构，只需要重新展开 handle
4. 这是当前仓库最小风险、最稳的做法

### 方案 C：引入第三种 `cusp` 点型（暂不做）

效果：

1. 允许两侧 handle 独立、不强制镜像，能力更完整

问题：

1. 这是过度设计
2. 当前需求只要求“保留硬边”和“允许切换平滑点”
3. 引入 `cusp` 会扩大状态机和 UI 范围

### 推荐结论

采用方案 B：

1. polygonal 点 -> `corner anchor`
2. `corner` 点的 handle 折叠到锚点
3. 右键菜单提供“转换为角点 / 转换为平滑点”

---

## 根因分析与新风险

### 问题 1：`Alt + 长按` 可能被当前 polygonal 输入逻辑阻断

推测原因：

1. `useSelectionHandler.ts` 当前对 `Alt` 的 polygonal 流程有单独分支
2. 长按进入 spline 的判定链路更偏向 freehand 连续点输入
3. 因此需要显式确认：只要 `lasso` 正在创建且路径满足长度，就允许 hold 触发，不管当前是否按着 `Alt`

### 问题 2：进入 spline 后 polygonal 顶点语义丢失

当前风险：

1. `SelectionPoint.type === 'polygonal'` 只是创建态语义
2. 一旦进入 spline，会被统一拟合/转换，顶点信息可能没有映射进 `SplineAnchor.kind`
3. 结果就是所有点都成了 `smooth`

### 问题 3：预览对、提交错，说明导出链路和编辑链路不一致

这条是本次最重要的新风险。

从你给的现象看，至少说明下面三者里有一个成立：

1. 预览 overlay 用的是当前 `spline`，但提交时不是基于同一份 `spline` 导出 contour
2. 提交时虽然用了 `spline`，但导出 contour 的逻辑没有正确保留 `corner` 几何
3. 自动填色预览与最终 `selection mask` 构建没有共用同一个 contour exporter

这意味着本次不能只做“进入 spline 时把点型改成 corner”，还必须把下面三条统一：

1. 编辑态 preview contour
2. 自动填充/临时选区 preview contour
3. 最终 commit 时写入 `selectionPath + mask + bounds` 的 contour

如果三条链路仍然是不同导出函数，后面还会继续出现“看起来对、提交后不对”。

---

## 推荐架构

## 1. 输入语义层

在 `lasso` 创建态中继续保留：

1. `SelectionPoint.type === 'freehand'`
2. `SelectionPoint.type === 'polygonal'`

进入 spline 时，不只是“拿路径去拟合”，还要把这些点的语义一并带进去：

1. `polygonal` 点映射为 `corner anchor`
2. `freehand` 采样点默认生成 `smooth anchor`

对于混合路径：

1. polygonal 顶点保留硬拐点
2. 其余 freehand 段保持平滑

## 2. Spline 编辑层

`corner anchor` 的表现规则：

1. `kind = 'corner'`
2. `handleIn` 与 `handleOut` 初始折叠到锚点
3. overlay 默认不显示该点的 handle
4. 拖锚点时仍可移动
5. 只有转换为 `smooth` 后，才进入现有 handle 编辑模式

`smooth anchor` 的表现规则：

1. 沿用现有 spline 编辑规则
2. handle 可见、可拖拽

## 3. Context Menu 层

新增 “anchor context menu”，样式复用现有 context menu 体系，例如：

1. [`SelectionContextMenu.tsx`](/Users/apple/CodeProjects/sutu/src/components/Canvas/SelectionContextMenu.tsx)
2. free transform 在 [`CanvasSurface.tsx`](/Users/apple/CodeProjects/sutu/src/components/Canvas/canvasUi/CanvasSurface.tsx) 中的菜单样式链路

首版只放两项：

1. 当前点为 `corner` 时：`转换为平滑点`
2. 当前点为 `smooth` 时：`转换为角点`

首版非目标：

1. 不做“断开手柄”
2. 不做“对称 / 非对称手柄”
3. 不做“删除锚点”

## 4. 导出一致性层

必须新增一条统一原则：

1. preview
2. auto-fill preview
3. commit selection

三者都必须来自同一条 `SplinePathModel -> SelectionContour` 导出函数。

建议新增一个统一 exporter，例如：

1. `lassoSplineContourExporter.ts`

职责只有一件事：

1. 按当前 `SplineAnchor.kind` 把 `SplinePathModel` 导出为闭合 selection contour

并规定：

1. `corner` 段只能导出为直线连接
2. `smooth` 段才允许曲线采样

这样才能从根上消除“预览和提交结果不一致”。

---

## 实施范围

### 需要修改的模块

1. `src/components/Canvas/useSelectionHandler.ts`
   作用：确保 `Alt + 长按` 也能进入 spline
2. `src/components/Canvas/splineStroke/useCanvasLassoSplineSession.tsx`
   作用：进入会话时保留 polygonal 顶点语义；右键菜单切点型；提交时走统一 contour exporter
3. `src/components/Canvas/StrokeSplineOverlay.tsx`
   作用：锚点右键命中、菜单触发、corner 点 handle 显示策略
4. 新增 `src/components/Canvas/splineStroke/lassoSplineContourExporter.ts`
   作用：统一 preview / commit / auto-fill 的 contour 导出
5. 可能需要新增 `src/components/Canvas/splineStroke/lassoSplineAnchorSemantics.ts`
   作用：把 `SelectionPoint` 的 polygonal/freehand 语义转换为 `SplineAnchor.kind`
6. 可能需要新增 `src/components/Canvas/LassoSplineAnchorContextMenu.tsx`
   作用：复用现有 context menu 样式实现锚点右键菜单

### 需要补的测试

1. `Alt + 长按 polygonal lasso` 也能进入 spline
2. 进入 spline 后 polygonal 顶点被标记为 `corner`
3. `corner` 点默认不显示 handle
4. 右键 `corner` 点可切为 `smooth`
5. 右键 `smooth` 点可切为 `corner`
6. preview contour 与 commit 后 selection mask 保持一致
7. `Shift + polygon` 进入 regular polygon 后，提交结果仍保持正多边形边语义，不会弯边

---

## Implementation Plan

### Phase 0：设计冻结

1. 冻结点类型命名：`corner / smooth`
2. 冻结角点实现策略：保留 handle 字段，但折叠到锚点
3. 冻结 context menu 首版范围：只做“角点 / 平滑点”互转
4. 冻结 contour 一致性原则：preview / auto-fill / commit 同源

### Phase 1：输入与会话接入

1. 审核 `useSelectionHandler` 的 hold 进入条件，保证 `Alt + 长按` 不会被 polygonal 分支阻断
2. 在 lasso spline session 入口中保留 `polygonal` 点语义，而不是全部统一拟合成 smooth
3. 定义从 `SelectionPoint[]` 到 `SplineAnchor[]` 的语义映射规则

### Phase 2：角点编辑能力

1. 为 `corner` 点补充默认表现：折叠 handle、不显示 handle
2. 增加 anchor 右键命中与菜单唤起
3. 实现 `corner <-> smooth` 的双向转换
4. 确认转换后 undo/redo 与局部历史正常

### Phase 3：统一 contour exporter

1. 新增单一 contour exporter
2. preview 改走该 exporter
3. auto-fill preview 改走该 exporter
4. commit selection 改走该 exporter
5. 修复“预览是多边形、提交后 mask 弯边”的问题

### Phase 4：回归与收尾

1. 回归 freehand lasso -> spline
2. 回归 polygon button / shift polygon / polygon drag
3. 回归 selection auto-fill 与 selection history
4. 记录已知限制和后续可选增强项

---

## Task List

1. 梳理 `Alt` 键下 polygonal lasso 与 hold 触发的当前状态机。
2. 增加 polygonal 点到 `corner anchor` 的语义映射层。
3. 给 `StrokeSplineOverlay` 增加 anchor 右键菜单入口。
4. 实现 `corner` 点默认折叠 handle 的编辑表现。
5. 实现 `corner / smooth` 切换命令。
6. 抽取统一 contour exporter，并替换 preview / auto-fill / commit 三条链路。
7. 增加“预览与提交一致性”的自动化测试。
8. 增加“Shift + polygon + commit 后仍保持正多边形边语义”的自动化测试。

---

## 风险与注意事项

1. 不能只修 overlay 显示，不修 commit exporter；否则仍会出现“看着对、提交错”。
2. 不能把 `corner` 做成字段判空式实现；会让现有 spline 代码复杂度明显升高。
3. context menu 首版必须控范围，否则很容易扩成完整矢量编辑器。
4. 当前相关文件已经接近 1000 行，实施时应尽量新增小模块，不要继续堆进单文件。

---

## 验收标准

1. `Alt + 长按` 的 polygonal lasso 可以进入 spline。
2. 进入 spline 后，polygonal 顶点显示为硬转折角点，而不是全部圆滑。
3. 角点默认不显示 handle，右键可以切成平滑点。
4. 平滑点右键可以切回角点。
5. 编辑态预览轮廓、自动填充预览轮廓、最终提交 mask 三者一致。
6. 多边形与正多边形在提交后不会出现边变弧线的问题。

---

## 当前建议

这份计划建议先按上面 4 个 phase 实施，不要把“更多点型”“更复杂 handle 模式”“删除锚点”等增强项一起带入。  
先把语义保留和结果一致性做好，用户体验会立刻稳定很多，后续再扩展高级点型也更安全。
