# Free Transform 选区内容丢失 Postmortem

**日期**: 2026-07-14
**状态**: 已提交临时正确性修复，GPU 性能路径待修复
**相关提交**: `bf083033 Fix free transform selection preview sync`

## 概述

用户在有选区时进入 Free Transform，选区内内容会从画布预览中消失；应用 Free Transform 后内容也确实丢失。

本轮修复先保证正确性：当 Free Transform 操作的是选区内容时，暂时禁用 GPU transform preview/commit，改走 CPU preview/commit；同时在打开 Free Transform 前先落地 floating selection，并同步 pending GPU tiles 到 CPU，避免读取旧 CPU layer snapshot。

这不是最终性能方案。后续需要修 GPU compositor 后恢复 GPU path。

## 症状

- 选区蚂蚁线和 Free Transform 控制框仍显示。
- 选区内像素进入 Free Transform 后变透明或被背景/base 覆盖。
- 控制台最初出现 `free-transform-open-pending-gpu-cpu-sync`，修复同步顺序后不再报错，但内容仍消失。
- 用户日志显示 GPU preview 返回 success，但画面缺少 transformed floating source。

## 时间线

1. 初始判断为 CPU layer snapshot 落后于 GPU layer，导致 split selection 时读取旧图层。
2. 第一轮修复：打开 Free Transform 前同步 pending GPU tiles 到 CPU。
3. 用户复测仍丢内容，并提供 fallback 日志。
4. 第二轮修复：先 anchor floating selection，再同步 GPU tiles，再打开 transform。
5. 用户复测无 fallback，但内容仍丢。
6. 增加 GPU transform diag，确认 selection split/sourceCanvas/baseLayerCanvas 都有有效 alpha。
7. 当前提交：选区 Free Transform 暂时强制 CPU path，保证不丢内容。

## 关键证据

用户提供的 diag 数据：

- `selection.alphaPixels = 236651`
- `floating.alphaPixels = 160382`
- `sourceCanvas.alphaPixels = 160382`
- `baseLayerCanvas.alphaPixels = 3577855`
- `renderGpuTransformPreview:success`
- GPU payload 中 `useSelectionMask = false`
- GPU payload 中 `sourceTextureOrigin = [1213, 71]`
- GPU payload 中 `sourceBounds = { left: 1213, top: 71, right: 1751, bottom: 646 }`

结论：内容不是在 selection split 或 canvas source 上传前丢失；问题发生在 GPU transform composite 阶段。

## 当前高置信根因假设

`tileTransformComposite.wgsl` 的 `sample_transformed_source()` 始终计算：

```wgsl
let selection_alpha = select(
  sample_selection_alpha(canvas_xy),
  sample_selection_alpha(src_xy),
  sample_selection_mask_at_source
);
let src_alpha = sampled.a * selection_alpha;
```

即使 transform payload 的 `useSelectionMask = false`，上层也只是把 `whiteMaskView` 传给 `selection_tex`，shader 仍然会按文档坐标采样 selection texture。

如果 `whiteMaskView` 不是完整文档尺寸，或采样坐标超出 white mask 尺寸，`sample_selection_alpha()` 会返回 `0.0`，最终：

```wgsl
src_alpha = sampled.a * 0.0
```

于是 sourceCanvas 明明有像素，最终仍不绘制，表现为选区内容消失。

该假设需要后续用 shader/renderer 测试验证。

## 已提交的临时修复

相关文件：

- `src/components/Canvas/canvasRuntime/useCanvasFreeTransformRuntime.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/components/Canvas/freeTransform/useFreeTransformPreviewController.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuTransformPipeline.ts`
- `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
- `src/components/Canvas/canvasRuntime/useCanvasFreeTransformRuntime.test.tsx`

行为变化：

1. 打开 Free Transform 前，如果有 floating selection，先通过 `onBeforeCanvasMutation('free-transform-open')` 落地。
2. 如果目标 layer 有 pending GPU->CPU tiles，先调用 `syncGpuLayerToCpu()`。
3. 如果同步后仍 pending，则拒绝打开，避免破坏内容。
4. 当 `target.selectionBefore?.hasSelection` 时，`canUseGpuProjectivePath()` 返回 false，走 CPU transform path。
5. 保留 GPU transform diag，便于后续恢复 GPU path。

## 为什么临时 CPU path 是可接受但不理想

可接受：

- 先恢复用户数据安全，避免 transform 操作真实丢内容。
- Free Transform 是显式编辑操作，不在笔刷主链路上；短期性能风险低于数据丢失风险。

不理想：

- 大选区/高分辨率文档下 CPU projective/warp preview 会拖慢交互。
- 违背 GPU-first 方向。
- 后续仍应恢复选区 transform 的 GPU preview/commit。

## 后续正确修复方向

1. 在 GPU transform shader/uniform 中明确区分 `useSelectionMask`。
2. 当 `useSelectionMask = false` 时，shader 中 selection alpha 应直接为 `1.0`，不要采样 `selection_tex`。
3. 补回 GPU selected-content transform path。
4. 删除临时 gate：`if (target.selectionBefore?.hasSelection) return fail('selection-gpu-transform-disabled')`。
5. 增加 renderer/shader 回归测试，覆盖：
   - `useSelectionMask=false`
   - `sourceTextureOrigin != [0,0]`
   - source canvas 是局部 floating canvas
   - destination alpha 非 0
   - base layer hole 与 source-over 组合正确

## 防再犯经验

- 选区 transform 的正确性测试不能只测 source/base canvas 构造，必须测最终 compositor 输出。
- GPU shader 的 fallback texture 不能替代明确的 `useSelectionMask` 分支；否则尺寸/坐标空间不一致会静默吞掉 source alpha。
- GPU-first 链路中，任何读取 CPU layer snapshot 的操作前，都要检查 pending GPU->CPU sync。
- debug 超过一轮后，应先加可机器读取的 alpha/bounds/dirtyRect/sourceOrigin 日志，再继续改代码。
- 对“内容消失”类 bug，至少记录四段 alpha：selection mask、before layer、floating source、final payload source/base。

## 后续入口

- Handoff 文档: `%TEMP%/sutu-free-transform-gpu-path-handoff.md`
- 当前临时修复提交: `bf083033`
- 诊断开关:

```js
window.__gpuTransformDiagSet(true)
window.__gpuTransformDiagReset()
window.__gpuTransformDiagEvents()
```