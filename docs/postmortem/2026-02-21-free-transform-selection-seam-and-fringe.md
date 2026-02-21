# Free Transform 选区变形边缘异常复盘（2026-02-21）

**日期**：2026-02-21  
**状态**：已修复（回归测试已补齐）

## 背景

本轮目标是把 Free Transform 交互和视觉结果对齐 Photoshop。  
在连续迭代中，用户稳定复现了三类边缘问题：

1. 进入 `Ctrl+T` 或变形过程中，选区周围出现“镂空边”。
2. 修复镂空后，重叠区域出现“黑边”。
3. 矩形选区只移动上边（下边几何上未动）时，下边仍有细缝。

这些问题都发生在“有选区 + 变形 + 重叠合并”的链路上。

## 现象与定位

### 现象 1：镂空边

- 进入会话后，选区原区域会露出下层。
- 变形后，镂空边跟随变形，视觉像动态切割。

### 现象 2：黑边

- 在覆盖重叠区域附近出现暗色边缘。
- lasso 场景更明显。

### 现象 3：下边细缝

- 矩形选区 `Ctrl + 拖上边中点` 做 skew。
- 下边未动，但会出现一条浅色细线。

## 根因

### 根因 A：会话模型不正确（直接在原图层上“清空+写回”）

最初 Free Transform 预览路径没有完整复用 Move 的“临时浮层”语义，导致底图与浮层职责混淆，出现镂空感。

### 根因 B：合成策略不正确（覆写而非 source-over）

变形像素写回时做了直接覆写，边缘半透明像素在重叠区域会形成不自然缝隙。

### 根因 C：颜色采样使用 straight-alpha 双线性

透明像素的 RGB（常见为 0）参与插值，导致重叠边缘出现黑边。  
本质是应在 premultiplied-alpha 空间插值，再反预乘输出。

### 根因 D：边界采样与 mask 语义不一致

1. `sourceBounds` 若依赖 path bounds，容易有像素级 off-by-one。  
2. 边缘 AA 子采样在 source 边界外返回 0，会把本应“未变化的边”稀释成半透明。  
3. 矩形选区 mask 在栅格化后可能带半透明边，skew 后更容易暴露细缝。

## 修复方案

### 1) 统一为 Move-like 浮层模型

在 transform 会话打开时拆分：

- `beforeImage`
- `baseImage`（原图减去选区）
- `floatingImage`（选区内容）

预览阶段始终是 `base + transformed(floating)`，提交时再落盘。

### 2) 重叠区域改为 source-over 合成

替换直接覆写，避免重叠边缘被错误打薄。

### 3) RGBA 双线性采样改为 premul 流程

先按 alpha 预乘后插值，再反预乘，消除黑边。

### 4) sourceBounds 以 mask 覆盖范围为准

优先用 `selectionMask` 的 alpha 覆盖计算 bounds，避免 path bounds 的 off-by-one。

### 5) 浮层路径边界采样做 clamp + 半像素容差

仅在选区浮层合成路径：

- 对 source 采样坐标进行边界 clamp；
- source inside 判定引入 `0.5px` 容差；
- 避免边缘子采样被错误当成透明，导致“未移动边”出现缝。

### 6) 轴对齐矩形选区在 transform 会话内硬化 mask

对“单轮廓、轴对齐矩形”选区，将 mask 归一为 `0/255`，避免软边 mask 在 skew 时产生底边细缝。  
lasso 等自由形状仍保留软边语义。

### 7) 手势对齐 Photoshop

- `Ctrl/Cmd + 边中点`：自由 skew（不锁方向）
- `Ctrl/Cmd + Shift + 边中点`：约束 skew（沿边方向）

### 8) 工具栏对齐项目 UI 规范

Free Transform 工具栏接入顶部 Toolbar 系统，不再使用独立悬浮条，样式与其他工具一致。

## 关键改动文件

- `src/components/Canvas/useFreeTransformTool.ts`
- `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
- `src/components/Canvas/TransformOverlay.tsx`
- `src/components/Canvas/TransformOverlay.css`
- `src/components/Canvas/index.tsx`
- `src/components/Toolbar/index.tsx`
- `src/components/Toolbar/Toolbar.css`
- `src/components/Toolbar/TransformToolbar.tsx`
- `src/stores/transformToolbar.ts`
- `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`

## 验证

已通过：

1. `pnpm -s vitest run src/components/Canvas/__tests__/useFreeTransformTool.test.ts src/components/Canvas/__tests__/transformMath.test.ts`
2. `pnpm -s typecheck`

新增/强化的关键回归点：

1. 会话打开时像素不应被意外清空（identity 场景）。
2. source-over 重叠区域不应出现镂空 seam。
3. `Ctrl/Cmd + 边中点` skew 自由移动；`Ctrl/Cmd + Shift` 保持约束。
4. 矩形选区只动上边时，下边保持无缝（硬边 mask 场景与软边矩形场景）。

## 经验沉淀

1. 选区几何编辑工具必须统一“浮层会话模型”，不要在主图层上直接做清空+覆写预览。  
2. 透明图像重采样必须使用 premultiplied-alpha；straight-alpha 双线性很容易产生暗边。  
3. bounds 的真值应来自 mask 覆盖像素，而不是 path 几何框。  
4. 对矩形选区这类“离散像素语义更强”的场景，可以在 transform 会话内使用硬掩码稳定边缘。  
5. 本类问题必须先补可失败回归测试，再改实现；否则肉眼“看起来好了”很容易回归。

## 后续建议

1. 增加 Playwright 像素对比用例，覆盖“矩形 skew 下边无缝”和“lasso 重叠无黑边”。  
2. 长期可考虑在 Selection Store 提供“几何变换用途的 mask 视图”（display mask 与 transform mask 分离），减少工具内部特判。
