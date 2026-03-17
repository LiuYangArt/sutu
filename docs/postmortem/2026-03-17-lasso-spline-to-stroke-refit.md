# Postmortem: Lasso Spline 转 Stroke Spline 重拟合漂移

**日期**: 2026-03-17  
**状态**: 已修复  
**范围**: Lasso spline 编辑态转 brush stroke spline

## 问题现象

当 lasso spline 进入编辑态后，点击“转为描边”会出现明显几何漂移：

1. 圆形 lasso 转成 stroke spline 后不再是原来的圆/椭圆
2. 多边形 lasso 转成 stroke spline 后角点数量和位置会变化
3. 混合 freehand/polygonal 的 lasso 在转描边后会丢失 corner 语义
4. 用户视觉上会感觉“明明已经调好的 spline，又被系统改了一遍”

这不是显示误差，而是数据模型真的被重新构建了。

## 根因

### 原始链路有两次语义降级

旧链路如下：

```text
lasso spline
  -> sampleSelectionPathFromSpline()
  -> SelectionPoint[]
  -> createStrokeCaptureFromSelectionSpline()
  -> LastStrokeCapture.points
  -> startSessionFromCapture()
  -> fitStrokeToCubicSpline()
  -> stroke spline
```

问题不在某个拟合参数，而在于**中间把已经存在的 spline path 降级成了离散点**。

一旦降级：

1. circle/polygon 这种显式结构信息丢失
2. anchor 的 `corner/smooth` 语义丢失
3. handle 方向与长度丢失
4. brush spline 会话只能基于 sampled points 再推断一次几何

所以第二次 `fit` 再“聪明”，也只能得到“接近原轮廓”的新 spline，而不是“原 spline 本身”。

### 设计层问题

`useLastStrokeSplineSession` 之前只有一个入口：

- `startSessionFromCapture(capture)`

这会强迫所有上游调用方都先把数据变成 capture points，即使上游已经持有更高语义级别的 `SplinePathModel`。

## 修复方案

### 方案原则

不要把已有 spline 再降级成点。

改成：

1. lasso 侧直接生成 `LastStrokeSplineSeed`
2. brush spline 会话新增 `startSessionFromSplineSeed(seed)`
3. seed 内直接携带现成的 `regularSplinePath`
4. preview/apply 仍然沿用 brush spline 既有采样与回放链路

新的转换链路：

```text
lasso spline
  -> LastStrokeSplineSeed
  -> startSessionFromSplineSeed()
  -> stroke spline session
```

这样保留了：

1. anchor 数量
2. anchor 位置
3. handle 几何
4. closed 状态
5. corner/smooth 语义

## 为什么这次修复是对的

关键点不是“避免重复计算”本身，而是**保留最高语义层的数据直到真正需要采样时再采样**。

这个场景里：

- 编辑态需要的是 spline
- 预览描边时才需要 sampled replay points

因此正确分层应当是：

1. 编辑模型保留 spline
2. 渲染/回放阶段按需从 spline 采样
3. 不能为了复用旧接口，提前把 spline 压扁成 points

## 验证

新增了两类回归：

1. `useLastStrokeSplineSession` 从 seed 启动时，直接使用传入 spline，不再重拟合
2. `useCanvasLassoSplineSession` 点击“转为描边”时，传递的是当前 spline seed，而不是旧 capture 通道

本次验证结果：

- `pnpm -s typecheck` 通过
- 定向单测通过
- `code-change-verification --profile standard` 通过

## 经验教训

### 1. 不要把高语义模型降级后再重建

如果上游已经有 `SplinePathModel`，就不要为了复用旧入口把它转成点再拟合回来。

一句话：**已有结构化几何时，继承模型；只有没有模型时，才从采样点拟合。**

### 2. 会话 API 要接受正确抽象层级的输入

`startSessionFromCapture()` 只适合“最后一笔采样点 -> spline 编辑”。

当系统里已经存在多个 spline 来源时，必须补充：

- `startSessionFromSplineSeed()`

否则调用方会被迫走错误的降级路径。

### 3. 采样点适合渲染，不适合保存编辑语义

采样点天然适合：

- replay
- preview
- apply

但不适合表达：

- polygon corner
- circle intent
- handle geometry
- edited anchor semantics

### 4. 看起来像“精度问题”的 bug，常常其实是“模型层级错了”

这次表面症状像拟合误差，真正根因是数据在错误层级之间来回转换。

先问“这里为什么要重建模型”，通常比先调 threshold 更有效。

## 后续建议

1. 以后新增几何编辑入口时，优先判断是否可以直接复用现有 `SplinePathModel`
2. 凡是存在 `sample -> refit` 的链路，都要重新审视是否在不必要地丢语义
3. `useCanvasLassoSplineSession.tsx` 和 `useLastStrokeSplineSession.ts` 已接近拆分阈值，后续继续做边界收口时应保留这条“seed 直通”能力
