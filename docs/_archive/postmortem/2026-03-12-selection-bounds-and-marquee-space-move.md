# 选区贴边裁剪与 Marquee Space 拖拽经验记录

## 日期
2026-03-12

## 问题描述

Issue #218 暴露了两类连续相关的问题：

1. `lasso / ellipse / rectangle` 在创建或移动阶段会被画布边界提前裁掉，用户无法先越界再由最终结果统一裁剪。
2. `lasso` 贴边时，可见轮廓已经被截成直线，但最终 mask 仍按原始曲线逻辑生成，导致轮廓、polygon 顶点和 mask 不一致。

在修复越界裁剪问题后，又补齐了 Photoshop 一致性的 marquee 交互：

- `rect / circle` 在拖拽创建阶段，按住 `Space` 可整体移动预览框；
- 松开 `Space` 且左键仍按住时，继续恢复为调整大小；
- 最终松开左键才提交选区。

## 影响范围

- `src/components/Canvas/useSelectionHandler.ts`
- `src/stores/selection.ts`
- `src/stores/selectionGeometry.ts`
- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
- `src/stores/__tests__/selection.commit.test.ts`

## 根因分析

### 1. 预览阶段与提交阶段使用了两套边界口径

旧实现里，选区创建和移动阶段会先把点坐标 clamp 到文档范围。这样会直接带来两个问题：

- 预览阶段不能越界，交互手感和 Photoshop 不一致；
- `lasso` 被逐点硬截断后，只是把越界点压到边界上，没有补入真正的边界交点。

结果就是：显示层看起来像被裁成了方形边，但提交后的 mask 并不是同一条几何边界。

### 2. move 与 commit 没有共享同一套几何裁剪逻辑

选区移动时，旧逻辑同样在预览阶段限制边界；提交时又重新光栅化，导致“能否越界”和“最终如何裁剪”不在同一个模型里维护。

### 3. marquee 创建交互缺少独立的拖拽状态建模

`rect / circle` 原本只有“起点 + 当前点 = 尺寸”这一种拖拽模型，没有区分：

- 正在调整大小；
- 正在按住 `Space` 平移预览框；
- 平移结束后继续以移动后的框为基准调整大小。

如果不显式保存 `resizePoint` 和最近一次鼠标点，就很难稳定复现 Photoshop 的 marquee 行为。

## 修复方案

### 1) 统一为“允许越界预览，提交时统一裁剪”

选区创建和移动阶段不再前置 clamp 到文档内，而是允许 path 临时越界。

最终提交时再统一进入 `selectionGeometry`：

- 对 polygon 做文档边界裁剪；
- 在边界处补入交点；
- 用裁后的 path 生成 mask；
- 用同一条裁后 path 作为 overlay / bounds / selectionPath 的来源。

这样显示轮廓、顶点数据、最终 mask 都来自同一个几何结果。

### 2) 抽离纯几何 helper，避免状态编排和几何计算混杂

新增 `src/stores/selectionGeometry.ts`，负责：

- `pathToMask`
- `calculateBounds`
- `resolveSelectionGeometryFromContours`
- `resolveSelectionGeometryFromMask`

这样 `selection.ts` 只负责 store 状态流转，不再直接混着实现裁剪、边界交点和 mask 生成细节。

### 3) 为 marquee 增加 Photoshop 风格的 Space 平移状态

在 `useSelectionHandler` 中为 `rect / circle` 创建态新增：

- `spacePressedRef`
- `marqueeResizePointRef`

当拖拽中按住 `Space` 时：

- 锁定当前框尺寸；
- 根据鼠标增量整体平移 `startPoint` 与 `resizePoint`。

松开 `Space` 后：

- 继续以移动后的 `startPoint + resizePoint` 为基准调整大小；
- 不需要进入“已提交选区移动”路径。

## 验证结果

已通过：

```bash
pnpm vitest run src/stores/__tests__/selection.commit.test.ts src/components/Canvas/__tests__/useSelectionHandler.test.ts
pnpm typecheck
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

覆盖点包括：

- lasso 贴边时边界交点补入；
- ellipse/rectangle 允许越界创建并在提交时裁剪；
- 选区 move 允许越界预览并在提交时裁剪；
- marquee 创建中 `Space` 平移后恢复调整大小。

## 经验教训

1. 选区系统里“预览 path”和“最终 mask”不能使用两套边界规则，否则一定会出现显示与结果不一致。
2. 对复杂交互，不要只在事件里临时 patch；需要先把中间状态建模清楚，例如 marquee 的 `resizePoint`。
3. 逐点 clamp 只能防越界，不能代替真正的 polygon clipping；边界交点必须显式补入。
4. 这类交互修复必须同时补两类测试：
   - 几何结果测试（path / bounds / mask）
   - 用户交互测试（按键切换、拖拽阶段状态）

## 后续行动

- 继续把 `useSelectionHandler` 按 marquee / lasso / modifier handling 拆分，降低单文件复杂度。
- 后续若再补 Photoshop 一致性交互（如 `Shift` 锁比例、`Alt` 从中心绘制），应继续沿用显式状态建模，而不是在 pointer move 内叠加分支。
