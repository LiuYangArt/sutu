# Skysphere Tiling Preview 调试复盘

> **日期**: 2026-07-03
> **状态**: ✅ 已修复
> **关联**: `docs/plans/2026-07-03-ue-skysphere-painting-mode-design.md`

---

## 问题概述

| 项目 | 描述 |
| --- | --- |
| 现象 1 | Skysphere Tiling Preview 首次开启透明，需要画一笔才刷新 |
| 现象 2 | Sphere 预览首次进入蓝屏，需要切换 Tiling 才显示 |
| 现象 3 | Skysphere 下笔触相对 cursor 偏移，偏移接近侧边 preview 宽度 |
| 现象 4 | Skysphere 上下方向仍发生 tiling 穿越 |
| 现象 5 | 普通 Canvas 的 3x3 Tiling Preview 中心框跑到左侧 |
| 现象 6 | 开启 Tiling 后 WebGPU `setScissorRect` 因负坐标崩溃，UI 消失 |

---

## 根因分析

### 1. Skysphere 需要独立的 panorama 布局

普通 Canvas 的 tiling preview 是 `3x3`：显示尺寸为 `width * 3` 和 `height * 3`，主画布位于中间格，DOM/GPU offset 是 `-width, -height`。

Skysphere 的 preview 不是 3x3，而是：

```text
[left seam] [main canvas] [right seam]
```

因此显示尺寸应该是 `side + width + side`，高度仍为 `height`。不能复用普通 3x3 的 offset、尺寸和 GPU support 判断。

### 2. GPU preview 切换时缺少强制刷新

普通 CPU canvas preview 会在 2D canvas 上直接重绘；GPU path 开启 preview 时需要重新设置 presentation size 并触发 composite。

缺少这一步时，画布会先显示透明或旧的空 GPU surface，直到下一次笔触触发 composite。

### 3. Panorama 左侧 preview 会产生负 tile origin

GPU display pass 中，左侧 seam preview 需要把右边缘内容画到主画布左侧，因此部分 tile 的 `originX` 会是负数。

WebGPU 的 `setScissorRect` 参数是 unsigned long，不能传负值。必须在调用前把 viewport/scissor clamp 到 `0..presentationSize`。

### 4. PanoramaX 不能归一化 Y

旧 tiling dab 逻辑会先把 `x/y` 都 modulo 到画布内。Skysphere 只允许水平 wrap，Y 方向不能 modulo，否则靠近上下边界或越界输入会被折回另一侧，看起来像上下穿越。

修复后：

- `tileXY`: X/Y 都 modulo，保持普通 canvas 语义。
- `panoramaX`: 只 modulo X，Y 保持原值，不做上下 wrap。

### 5. 普通 Canvas 与 Skysphere offset 必须分支

普通 Canvas 的中心框应在 3x3 中间格，所以 offset 必须是 `-width, -height`。

Skysphere 的主画布在左右 seam 中间，所以 X offset 是 `-sidePreviewWidth`，Y offset 是 `0`。

把这两者混用会导致普通 3x3 中心框错位。

---

## 修复要点

- `src/components/Canvas/tilingPreview.ts`
  - 新增 `tileXY | panoramaX` layout。
  - `panoramaX` 只绘制左右 seam，不扩展上下。
- `src/components/Canvas/tilingDab.ts`
  - `panoramaX` 只 wrap X，Y 不 modulo。
- `src/components/Canvas/canvasUi/CanvasSurface.tsx`
  - `tileXY` 使用 `-width/-height`。
  - `panoramaX` 使用 `-sidePreviewWidth/0`。
  - Sphere preview 进入时请求 composite 后再绘制预览。
- `src/gpu/layers/displayViewport.ts`
  - clamp 负 viewport origin，避免 WebGPU scissor 越界崩溃。
- `src/gpu/layers/gpuCanvasRendererComposite.ts`
  - GPU display pass 支持 layout-aware cell offsets。

---

## 回归验证

本次增加/更新的关键测试：

- `src/components/Canvas/__tests__/tilingDab.test.ts`
  - 锁定 `panoramaX` 不做上下 wrap。
- `src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts`
  - 锁定 GPU preview layout wiring 与强制刷新。
- `src/gpu/layers/displayViewport.test.ts`
  - 锁定负 origin 会被 clamp，避免 `setScissorRect` 崩溃。
- `src/gpu/tilingPreviewLimits.test.ts`
  - 锁定 `panoramaX` 不套用 3x3 预算。

---

## 经验教训

1. **不要把 3x3 tiling 当成通用 preview 抽象**

   Skysphere 是 panorama seam preview，不是二维 tile preview。尺寸、offset、GPU budget、绘制副本都必须显式建模。

2. **GPU viewport/scissor 必须防御负 origin**

   只要 preview 或 transform 允许内容画到 presentation 左上角外侧，进入 WebGPU API 前都要 clamp。

3. **Wrap mode 要贯穿 CPU/GPU/UI 三条链路**

   仅改 preview 不够，dab 复制、GPU composite、UI frame、测试都要跟同一个 `wrap/layout` 概念对齐。

4. **Skysphere 只能水平无缝**

   Equirectangular 的上下边是极点，不是可重复边界。任何 Y modulo 都会制造错误穿越。

5. **调试顺序应先看坐标系**

   这类问题表面是透明、蓝屏、offset、崩溃，根因都在 display size / DOM offset / GPU presentation / wrap mode 的坐标定义不一致。
