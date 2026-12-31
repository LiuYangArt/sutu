# Free Transform GPU 提交后重叠区深色边缘回归复盘（2026-02-22）

**日期**：2026-02-22  
**状态**：已修复（GPU 路径默认开启前完成修复）  
**关联计划**：`docs/plans/2026-02-22-free-transform-gpu-path-implementation-plan.md`

## 背景

在 Free Transform 的 B1 GPU 路径接入后，用户手测发现：

1. 拖拽预览本身可用，但 `Confirm/Commit` 后，和原图重叠区域出现暗色细边。
2. 暗边在透明背景和软边 mask 场景更明显。

该问题属于视觉正确性回归，会直接影响 GPU 路径可上线性。

## 现象

1. 典型复现：白色几何块在绿色背景上变形并提交，重叠边界出现比背景更深的轮廓线。  
2. 轮廓线并非路径描边，而是像素混合产生的暗化 fringe。  
3. CPU 路径不会稳定复现同等强度的暗边。

## 根因

`tileTransformComposite.wgsl` 的采样与混合链路使用了 straight-alpha 语义：

1. 变换采样使用 `textureSampleLevel` 直接对 `rgba` 做双线性；
2. 合成时按 straight-alpha `source-over` 计算；
3. 透明 texel 的 `rgb`（常见接近黑）参与插值，导致边缘在重叠区被拉暗。

本质是“**透明像素颜色泄漏**”：双线性过滤必须在 premultiplied-alpha 空间执行。

## 修复

1. 新增 `sample_bilinear_premul`：改为 `textureLoad` 四点采样，先 `rgb * a` 再插值。  
2. 合成改为 `source_over_premul`，统一 premul 语义。  
3. `selection_alpha` 同时作用于 `src_premul.rgb` 与 `src_alpha`，避免 alpha/rgb 路径不一致。  
4. 清理冗余绑定：删除 transform pass 中不再使用的 `sampler` 绑定及渲染器对应资源，减少 shader/layout 偏差风险。

## 验证

自动化：

1. `pnpm -s vitest run src/gpu/layers/tileTransformCompositeShader.test.ts src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
2. `pnpm -s typecheck`

手测：

1. `Ctrl/Cmd+T` 进入 Free Transform，执行 skew/distort/perspective 并提交；
2. 检查重叠区域边缘，不应再出现暗色 fringe。

## 防回归约束

1. Transform shader 的重采样默认约束为 premul 流程；禁止回退 straight-alpha 双线性。  
2. 变换合成路径（preview/commit）必须保持同一套 alpha 语义。  
3. shader 结构测试需保留 premul 关键片段断言（`sample_bilinear_premul`、`source_over_premul`）。

## 关键改动文件

1. `src/gpu/shaders/tileTransformComposite.wgsl`
2. `src/gpu/layers/GpuCanvasRenderer.ts`
3. `src/gpu/layers/tileTransformCompositeShader.test.ts`
4. `src/components/Canvas/index.tsx`

