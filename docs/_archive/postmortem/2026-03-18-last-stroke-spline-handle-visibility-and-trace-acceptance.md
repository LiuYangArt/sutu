# 最后一笔 Spline 中间点 handle 丢失假象与验收失真复盘

**日期**: 2026-03-18  
**状态**: 已修复并补充自动回归  
**问题类型**: 几何数据与 UI 可见性脱节 / 验收链路不完整  
**关联文档**: `docs/plans/2026-03-17-last-stroke-spline-speed-invariant-plan.md`

## 现象

本轮 open stroke speed-invariant 拟合落地后，用户持续反馈两个强烈问题：

1. 一些复杂长弯曲线依然出现“中间没有 handle 的点”。
2. 结果看起来像是“算法还在乱撒点、局部很扭曲”。

用户给出的要求很明确：

1. open stroke 只有首尾两个点允许没有 handle。
2. 中间点必须是可编辑的 smooth 点。
3. 复杂形状不能靠针对单个字母形态特判，必须是通用规则。

## 直接结论

这次问题并不全是拟合算法本身失效，而是**数据层和展示层同时在制造误判**：

1. 算法层确实存在复杂曲线 seed / refine / prune 不稳定的问题，导致中间点数量和位置不理想。
2. 但另一个更隐蔽的问题是：**部分中间点其实已经有非零 handle，只是 overlay 因为 `role !== 'turn'` 没把 handle 画出来。**

结果就是：

1. 用户从截图上看到“中间无 handle 点”，自然判断算法仍然违反要求。
2. 我们如果只看 artifact 里的 `anchors / maxDistance / rms`，会误以为结构已经正确。

## 根因

### 1. 验收只盯几何结果，没有验证 UI 可见性

之前的验收重点放在：

1. anchor 数量是否下降。
2. `maxFitErrorPx / meanFitErrorPx` 是否下降。
3. trace 中复杂笔触是否不再塌成 `2 anchors`。

这些都重要，但**不等于用户真正看到的编辑结果**。  
对于最后一笔 spline，这个功能的最终输出其实是“可编辑的控制点 UI”，而不只是内部数据结构。

### 2. `support` 点与 overlay 的显示规则不一致

新 open-stroke 流程里，复杂曲线为了避免过分简化，会引入 `support` interior anchor。  
这些点在 `fitStrokeToCubicSplineAnchors.ts` 中已经生成了非零 handle，但 `StrokeSplineOverlay.tsx` 之前只在：

1. 非 open endpoint
2. `role === 'turn'`
3. `kind === 'smooth'`

时才显示 handle。

于是 `support` 虽然在数据层是“有 handle 的 smooth 点”，到了 UI 上却被画成“没有 handle 的中间点”。

### 3. 自动回归缺少“trace -> 结构 -> UI语义”闭环

我们虽然已经引入 `latest.json` trace 做回放，但之前更偏向检查：

1. anchor 数量。
2. 拟合误差。
3. 是否命中某些 archetype。

缺少一条更直接的验收语义：

1. open stroke 中间点不允许在 UI 上表现为“无 handle 点”。
2. 只有首尾 endpoint 可以与 handle 重合。

## 修复策略

### 1. 算法层继续走通用规则，不回退到形状特判

本轮保留并完善了通用 open-stroke 规则：

1. dominant-wave seeding 用主弯组而不是按采样密度均匀撒点。
2. 复杂多弯曲线按最大误差 segment 补点，不做均匀补点。
3. handle 长度引入原始曲线局部转折密度，转折越大 handle 越短。

目标是让复杂曲线既不塌缩，也不因为长 handle 过度漂移。

### 2. UI 层修正 handle 可见性规则

`StrokeSplineOverlay.tsx` 调整为：

1. 只要不是 open endpoint。
2. 且 `anchor.kind === 'smooth'`。

就显示 handle，不再额外要求 `role === 'turn'`。

这让“数据里已有 handle 的 support 点”能够被真实显示出来，避免把展示缺陷误判成算法缺陷。

### 3. 回归测试补到双链路

本轮回归不再只检查 spline artifact，也补上：

1. trace 本地回放测试，确保复杂笔触不再塌成极少点。
2. overlay 测试，确保 open stroke 的 interior smooth 点会显示 handle。

## 经验沉淀

1. 对交互型几何工具来说，**数据结构正确** 和 **UI 可见性正确** 同等重要，任何一层失真都会让用户觉得功能没修好。
2. “只有首尾没有 handle” 这种需求，本质上是用户看到的编辑语义，不是单纯的内部角色字段约束。
3. trace 回归不能只看数量指标，必须把“用户最终看到什么”也纳入自动化验证。
4. 当用户反复强调同一条视觉规则时，优先检查是否存在展示层 gating，而不是默认继续怀疑拟合数学本身。

## 后续守则

1. 之后所有 open stroke spline 改动，验收必须同时检查：
   - anchor/handle 数据结构
   - overlay 显示结果
2. 如果新增 `support / turn / endpoint` 等角色分化，必须同步确认 UI 是否错误地把某类 interior 点隐藏。
3. 手动与自动验收都应固定包含 `latest.json` 中的复杂多弯样例，而不是只看简单单弯弧线。
