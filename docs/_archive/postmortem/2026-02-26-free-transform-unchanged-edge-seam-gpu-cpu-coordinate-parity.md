# Free Transform 未移动边细缝复盘（GPU/CPU 坐标语义不一致，2026-02-26）

**日期**：2026-02-26  
**状态**：已修复（用户复测通过）  
**关联**：
- `docs/postmortem/2026-02-21-free-transform-selection-seam-and-fringe.md`
- `docs/postmortem/2026-02-26-free-transform-warp-selection-integrity-and-checkerboard-holes.md`

## 1. 直接结论

“矩形选区只动上边、下边几何未动却出现细缝”这类问题这次确认到最终根因：

1. CPU 与 GPU transform 采样坐标语义不一致。  
2. CPU 路径按整数像素坐标判定/采样，GPU 路径使用了 `@builtin(position)` 的半像素中心。  
3. 在边界极限场景（未移动边）会触发覆盖判定分叉，表现为 1px 级透明缝。

## 2. 现象

1. Free Transform 做 skew（上边拖动、下边未动）后，底边出现细白缝。  
2. 该缝并非随机噪声，重复手势可稳定复现。  
3. 历史上虽做过 mask 硬化、边界 padding、clamp 等修复，但仍有残留场景。

## 3. 为什么之前修复后仍有残留

此前修复主要集中在：

1. mask 语义（硬边/软边）；
2. source bounds padding 与 clamp；
3. source-over 与 premul 采样。

这些修复解决了“采样内容”问题，但没有统一“采样坐标系”本身。  
只要 CPU/GPU 在像素位置定义上存在半像素差，边界 case 仍可能漏一行/一列。

## 4. 根因证据

1. CPU（`sampleProjectivePixel`）以整数 `dstX/dstY` 进入 projective 逆映射。  
2. GPU（`tileTransformComposite.wgsl`）此前使用 `pos + tile_origin` 作为 `canvas_xy_center`，天然带 0.5 偏移。  
3. `within_cell_quad` 与 `project_to_source` 使用该偏移坐标，边界像素判定与 CPU 分叉。  
4. 未移动边是最敏感场景，最容易暴露成连续 1px seam。

## 5. 修复

### 5.1 统一采样坐标语义

在 GPU shader 中改为使用整数全局像素坐标：

1. 以 `global_xy` 生成 `canvas_xy`（`vec2<f32>(f32(global_xy.x), f32(global_xy.y))`）。  
2. `within_cell_quad` 与 `project_to_source` 全部改用 `canvas_xy`。  
3. 移除 `canvas_xy_center` 路径，避免再次引入半像素偏移。

### 5.2 防回归

新增/调整 shader 文本测试：

1. 断言存在整数像素坐标路径；
2. 断言不存在 `canvas_xy_center` 旧实现。

## 6. 验证

通过：

1. `pnpm test -- src/gpu/layers/tileTransformCompositeShader.test.ts src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/components/Canvas/__tests__/transformGpuBridge.test.ts src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
2. `pnpm typecheck`

手测：

1. 按“只拉上边”复现路径验证，未移动边不再出现细缝。  
2. 用户确认“好了”。

## 7. 经验沉淀

1. 变换类 bug 若长期“修了又回”，优先排查 CPU/GPU 的几何语义是否同构（坐标系、边界规则、采样点定义）。  
2. `padding/clamp/mask` 只能修内容，不能替代坐标语义对齐。  
3. 对边界敏感链路，必须把“像素中心定义”作为显式不变量写入测试。
