# 最后一笔 Spline synthetic preview 稳定性复盘

**日期**: 2026-03-14  
**状态**: 已修复并补回归测试  
**问题类型**: preview 生命周期语义混淆 / synthetic replay 非确定性 / Hook 兼容性回归

## 问题描述

在“最后一笔长按转 spline”编辑态上线后，shared synthetic replay 链路暴露出三类问题：

1. 进入 spline 编辑态后，即使不操作，纹理笔刷也会出现“自己在动”的观感。
2. 某些版本切换或 HMR 过渡态里，可能出现 `hasPreviewStroke is not a function`，直接打断画布预览。
3. 调整 handle / transform / anchor 时，本应是按需重建 preview，但用户感知上接近“静止状态仍持续重绘”。

这类问题在浏览器端和桌面端都会出现，因为问题不在宿主，而在前端共享的 spline synthetic preview 路径。

## 直接结论

根因不是单点 bug，而是三层语义同时没收紧：

1. “preview 现在是否应显示”与“stroke runtime 当前是否 active”被混成了一个概念。
2. synthetic replay 复用正常手绘渲染链时，没有为随机动态链提供 deterministic replay 约束。
3. `useStrokeProcessor` 新增 preview helper 后，没有兼容旧调用方或 HMR 过渡态。

正确做法是：

1. 单独维护 preview 可见性语义，不再用 runtime active 状态代替。
2. synthetic replay 必须带稳定随机种子，确保同一条 spline 多次重建结果一致。
3. 新增 Hook 能力时，对过渡态保留兼容 fallback，并补自动化测试。

## 发生原因

### 1. preview 生命周期语义不清

之前的链路更关注“笔触是否还活着”，但 spline 编辑态需要的是“preview 是否应该继续显示”。  
对 preview-only stroke 来说，这两个概念并不等价：stroke 可以结束 prepare/finalize，但 preview 仍需保留在 scratch/overlay 上继续显示。

### 2. synthetic replay 没有 deterministic replay

spline 预览不是一次真实输入，而是对同一组点反复重放。  
一旦 shape/scatter/color/dual brush 等动态仍走 `Math.random()`，只要 preview 被 rebuild，用户就会看到纹理或散点分布变化，主观上像“静止时也一直在重绘”。

### 3. Hook 演进缺少兼容层

`useStrokeProcessor` 增加 `hasPreviewStroke` / `finishPreviewBrushStroke` 后，主调用方已更新，但测试桩、旧闭包、HMR 过渡态仍可能落在旧接口上。  
这会把本来只是增强的 preview helper，升级成直接导致运行时报错的 hard requirement。

## 修复策略

本次修复收敛为三条：

1. `useBrushRenderer` 增加 preview-only finish 能力，并暴露独立的 `hasPreviewStroke()` 语义。
2. synthetic replay 为每个重放点构造稳定 `randomSeed`，并把随机源透传到 CPU/GPU secondary dab 路径。
3. `useStrokeProcessor` 对缺失的 preview helper 做兼容 fallback，避免旧调用方/HMR 直接报错。

同时补了一条 compat 回归测试，确保缺失 preview helper 时，`renderSyntheticStrokePreview()` 仍能正常工作。

## 经验沉淀

1. preview 生命周期和 runtime active 生命周期必须分离，尤其是 preview-only commit / finalize 场景。
2. 任何“可重复重建”的渲染链，只要经过随机动态，都必须先考虑 deterministic replay。
3. 用户感知里的“纹理一直在动”，不等于一定存在持续 RAF；重复 rebuild 叠加随机抖动，也会被感知为持续重绘。
4. Hook 新增能力时，若存在 HMR、测试桩、旧闭包或多入口装配，默认要评估 compat 风险。
5. 这类问题优先补共享层自动化测试，而不是只依赖桌面端或浏览器端单边手测。

## 后续守则

1. 以后凡是 synthetic replay / preview rebuild 链路引入随机行为，都要先定义 seed 策略。
2. 新增 renderer/processor Hook 返回值时，默认评估是否需要兼容 fallback。
3. spline、curves、free transform 等“反复重建 preview”的会话型功能，验收时必须包含纹理笔刷稳定性手测。
