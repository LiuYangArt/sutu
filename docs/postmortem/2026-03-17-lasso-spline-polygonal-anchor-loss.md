# Postmortem: Lasso 转 Spline 时 Polygonal Anchor 丢失

## 日期
2026-03-17

## 问题描述
用户反馈某些 lasso 选区在长按转换为 spline 之后，形状会明显跑掉，而且一些本应强制保留为 polygonal corner 的顶点消失了。

表面看起来像是 spline 平滑过度，但实际现象更具体：

- 有些混合路径是正常的
- 有些路径在进入 spline 后会丢掉关键折点
- 刚按 `Alt` 切到 polygonal 模式时插入的那个点，尤其容易在 spline 中失去 corner 语义
- 长按触发转换时，当前还按着鼠标、尚未 `pointerup` 的 polygonal 点，有时根本没进 spline 输入路径

这说明问题不只是“拟合算法太平滑”，而是“进入 spline 之前，源路径的 polygonal 语义已经丢了”。

## 根因分析

### 根因 1：hold 转换没有补进 pending polygonal 点
lasso 长按进入 spline 时，旧逻辑直接使用 `selectionState.creationPoints` 作为输入。

但在 mixed lasso 里，当前这一下 polygonal 顶点可能仍处于“鼠标按着、尚未 pointerup”的过渡态：

- 点已经在交互语义上成立
- 但还没被正式写入 `creationPoints`

结果就是：

- 普通 commit 路径最终能拿到这个点
- hold 转 spline 路径却提前读取旧数组
- spline 拿到的源路径天然缺一个 polygonal 顶点

这也是为什么用户会看到“有些形状正常，有些不正常”：只有在长按触发时正好卡在 pending 状态的形状才会出错。

### 根因 2：同坐标去重吞掉了 polygonal 语义
当用户在 freehand lasso 中途按下 `Alt` 切到 polygonal 模式时，系统会立刻把当前位置锚成一个 polygonal 点。

典型路径会出现这种序列：

```text
freehand(112, 44)
polygonal(112, 44)
```

旧的 semantic spline 入口会先做同坐标去重，默认保留前一个点。这样虽然坐标没丢，但语义丢了：

- 保留下来的是 `freehand`
- 被吞掉的是 `polygonal`

后续 spline 拟合看到的就不再是“这里必须是 corner”，而只是普通 freehand 采样点。

## 修复方案

### 修复 1：统一构建 hold conversion path
新增 `src/components/Canvas/selectionLassoHoldPath.ts`，在 hold 转换前先构建真实输入路径：

- 基于 `creationPoints` 克隆当前路径
- 若存在 pending polygonal 点，则补入路径
- 如果最后一个点与 pending 点同坐标，则把末点语义提升为 `polygonal`

这样 hold timeout readiness 检查和真正的 hold conversion 都走同一套 path 组装逻辑，不会一处补点、一处漏点。

### 修复 2：同坐标去重时让 polygonal 语义优先
在 `lassoSplineAnchorSemantics.ts` 的闭合路径归一化里，重复点不再只按坐标合并，而是同时合并语义：

- `freehand + polygonal` 时，结果升级为 `polygonal`
- 闭合首尾同坐标时也执行同样策略

这样即使 `Alt` 切换时注入了同坐标点，也不会再把 corner 语义丢掉。

## 为什么这次容易误判成“平滑算法问题”
因为最终可见结果确实是 spline 形状不对，但真正的失真发生在更早的阶段：

1. lasso mixed path 在输入侧已经带有 freehand / polygonal 两种语义
2. hold conversion 或 normalize 阶段把 polygonal 语义丢掉
3. spline 拟合只能基于“错误的输入约束”生成结果
4. 用户看到的现象像“平滑把折点抹掉了”

所以这类问题要优先检查：

- spline 入口收到的源路径是否完整
- polygonal 点是否在进入拟合前仍保留为 polygonal
- preview / autofill / commit 是否共享同一条 contour 语义链路

不要一开始就只盯着曲线拟合参数。

## 回归测试

本次补了两类回归：

- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
  - 验证长按转换时会把 pending polygonal 点补进 conversion path
- `src/components/Canvas/splineStroke/lassoSplineAnchorSemantics.test.ts`
  - 验证 mixed lasso 中所有 polygonal source points 都会保留为 corner anchors
  - 验证 `Alt` 切换导致的同坐标 `freehand -> polygonal` 不会再丢 corner 语义

## 经验总结

### 1. 交互态数据和提交态数据不能混为一谈
`creationPoints` 只代表“已经落库的点”，不代表“当前交互中真实存在的全部约束”。凡是 hold、preview、即时转换这种提前读取路径的流程，都要考虑 pending 点。

### 2. 几何去重不能脱离语义去做
“坐标相同”不等于“可无损合并”。在 mixed lasso 里，点的 `type` 本身就是约束信息，去重时必须把语义一起合并。

### 3. 看到 spline 形状异常时，先查输入约束，再查拟合
如果异常表现为“某些折点完全消失”，优先怀疑：

- 点没进路径
- 点进了路径但语义被降级

只有在约束确认完整后，才值得继续调拟合和平滑参数。
