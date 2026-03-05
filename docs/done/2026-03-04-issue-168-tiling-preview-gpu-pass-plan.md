# Issue #168 Tiling Preview GPU Pass 升级计划（v2）

**日期**: 2026-03-04  
**状态**: In Progress（代码已落地，待手工验收）  
**关联 Issue**: `#168`  
**背景**: 已完成 v1（dab 跨边界 + 预览开关 + CPU/节流预览）。在 Windows + Chromium + WebGPU 路径下，`drawImage(webgpuCanvas)` 触发 `Invalid Texture/Invalid CommandBuffer`，导致预览中断与控制台连锁报错。

## Implementation Plan

## 1. 直接结论

下一阶段应将 `Tiling Preview` 在 GPU 显示模式下改为 **GPU 合成 pass 原生 3x3 实例绘制**，彻底移除对 `webgpu presentation canvas` 的读取依赖。  
目标是实现：

1. GPU 模式下预览可稳定实时刷新（不触发 WebGPU texture validation 错误）。  
2. 中心绘制延迟不受明显影响（保持当前 GPU-first 基线）。  
3. CPU 模式继续沿用现有 `canvas 2D` 预览路径，作为兼容 fallback。

---

## 2. 问题复盘（Root Cause）

### 2.1 现象

1. 第一笔可见预览，随后控制台出现大量：
   - `Invalid Texture is invalid`
   - `Invalid CommandBuffer is invalid`
2. `Tiling Preview` 消失，且后续 WebGPU 提交持续异常。

### 2.2 根因判断

1. 当前 GPU 路径尝试把 `gpuCanvas`（WebGPU 交换链展示面）作为 `drawImage` 源。  
2. 浏览器内部会触发额外拷贝编码（含 `CopyTextureToTexture`），在特定驱动/后端组合下会命中不可读或生命周期不满足的纹理路径。  
3. 一旦命中 validation error，会污染后续 queue submit，形成连锁失败。

---

## 3. 目标与非目标

### 3.1 本阶段目标

1. 新增 GPU 原生平铺预览渲染路径（3x3，周边 8 宫显示）。  
2. 将预览与中心层栈合成统一在 `GpuCanvasRenderer` 内完成。  
3. 保留 `tilingEnabled / tilingPreviewEnabled` 行为契约不变。  
4. 保留绘制中节流策略与超阈值降级策略（必要时降级到 `stroke-end-only`）。

### 3.2 非目标

1. 不调整输入链路（`UnifiedSessionRouterV3 + Gate` 保持不变）。  
2. 不变更导出/历史结构。  
3. 不在本阶段引入新快捷键与新设置项。

---

## 4. 方案设计

### 4.1 渲染路径拆分

1. CPU display path：继续使用现有 `tilingPreviewCanvas + drawImage(mainCanvas)`。  
2. GPU display path：新增 `renderLayerStackFrameWithTilingPreview(...)`（或等价 API）：
   - 输入：`layers/activeLayer/scratchTexture/strokeOpacity/compositeMode/renderScale`
   - 输入：`tilingPreviewEnabled`
   - 行为：同一 GPU frame 中绘制中心 + 周边 8 宫（或中心单独绘制、周边实例附加 pass）。

### 4.2 坐标与实例规则

1. 画布逻辑尺寸：`width x height`。  
2. 预览平移向量：`(-width, -height) ~ (+width, +height)` 的九宫格偏移。  
3. 中心实例仍由主内容绘制；周边 8 宫只读显示，不参与命中。  
4. 预览开关关闭时，GPU pass 直接走中心单实例路径。

### 4.3 性能与降级

1. 默认启用节流（例如 10-15 FPS）仅作用于预览增量更新，不影响中心绘制提交。  
2. 若检测到 `preview pass` 超预算连续 N 帧，降级为 `stroke-end-only`。  
3. 禁止引入强制 readback；GPU preview 失败时回退 CPU 预览或关闭 preview，不影响主绘制。

---

## 5. 影响范围

1. `src/gpu/layers/GpuCanvasRenderer.ts`（新增 tiling preview pass）  
2. `src/gpu/shaders/*`（新增/扩展 instancing shader 或 offset uniform 逻辑）  
3. `src/components/Canvas/index.tsx`（改为调用 GPU preview pass，不再碰 `drawImage(gpuCanvas)`）  
4. `src/components/Canvas/tilingPreview.ts`（保留 CPU fallback，或按职责收敛）  
5. `src/components/Canvas/Canvas.css`（如需调整层级，仅做最小变更）

---

## 6. 分阶段任务与退出条件

### Phase A：GPU Pass 最小可用闭环

任务：

1. 在 `GpuCanvasRenderer` 增加可控的 tiling preview 绘制入口。  
2. 完成 3x3 偏移绘制（先保证正确，再优化）。  
3. 在 `Canvas/index.tsx` 仅在 GPU 模式调用该入口。

退出条件：

1. GPU 模式下开启 preview 后无 `Invalid Texture/Invalid CommandBuffer` 连锁错误。  
2. 首笔和连续绘制都能稳定看到周边实例。

### Phase B：性能门禁与降级

任务：

1. 统计 preview pass 耗时与超预算连续计数。  
2. 接入 `stroke-end-only` 自动降级。  
3. 回归高频绘制场景。

退出条件：

1. 中心绘制手感无明显退化。  
2. 超预算时可自动保护，不影响主绘制。

### Phase C：测试与回归

任务：

1. 补齐渲染路径单测/集成测试（含开关组合与降级行为）。  
2. 执行已有 brush/gpu 回归集。  
3. 记录手工验证结果。

退出条件：

1. 新增测试通过。  
2. 关键回归命令全绿。  
3. 手工场景 A-E 全部通过。

---

## 7. 测试计划（建议）

1. `GpuCanvasRenderer` 新增测试：
   - `tilingPreviewEnabled=false` 仅中心绘制
   - `tilingPreviewEnabled=true` 绘制 8 个周边实例
2. `Canvas` 层测试：
   - GPU 模式下不再触发 `drawImage(gpuCanvas)` 路径
   - 预览开关对渲染路径分流正确
3. 回归命令：
   - `pnpm -s typecheck`
   - `pnpm -s vitest run src/components/Canvas/__tests__/useBrushRenderer.tiling.test.ts`
   - `pnpm -s vitest run src/components/Canvas/__tests__/useBrushRenderer.strokeEnd.test.ts`
   - `pnpm -s vitest run src/components/Canvas/__tests__/CanvasTransformGpuSync.test.ts`

---

## Task List

- [x] T0: 在 `GpuCanvasRenderer` 设计并实现 tiling preview pass API  
- [x] T1: 完成 GPU 模式 3x3 实例绘制（中心+周边）  
- [x] T2: `Canvas/index.tsx` 切换到 GPU preview pass，移除 GPU canvas 读取依赖  
- [x] T3: 接入 preview 节流与超预算降级  
- [x] T4: 补齐测试与回归命令  
- [ ] T5: 完成手工验收并更新 issue 记录

---

## Thought（思考与疑虑）

**当前置信度**: `0.80`（中高）

主要疑虑：

1. `GpuCanvasRenderer` 的现有层栈 pass 结构是否方便插入 3x3 预览实例；若耦合较高，可能需要先做轻量重构。  
2. 在大画布+高缩放情况下，九宫格实例可能带来 fill-rate 压力，需优先验证节流与降级阈值。  
3. GPU pass 若涉及额外纹理/中间 target，需严控生命周期，避免再次出现 validation 链式报错。

总体判断：路线正确，风险可控，建议按 Phase A->B->C 顺序推进，先稳定性后性能。
