# 2026-03-13 最后一笔长按转 Spline 设计文档

## 1. 背景与目标

用户希望在保持当前笔刷手感不变的前提下，为“最后一笔”增加一个后处理能力：

1. 画笔过程中实时记录这笔的轨迹与压感。
2. 若该笔末端在不抬笔状态下停留 1 秒（允许防抖范围内抖动），自动进入可编辑 spline。
3. spline 需为可编辑三次贝塞尔，包含 anchor + in/out handle。
4. 支持闭合曲线。
5. 预览与最终应用都必须沿该笔当时的 brush tip 重建笔触，不是纯矢量描边。
6. 通过画布浮层确认/取消：
   - 确认：将当前结果落为像素。
   - 取消：整笔撤销。
7. 只处理最后一笔，不做跨笔累积。

目标边界：

- 普通绘画（不触发长按）行为、性能、手感不变化。
- 最终文档保存不新增矢量字段；spline 仅为会话期临时数据。

---

## 2. 需求冻结

### 2.1 Functional

1. 仅 `brush/eraser` 生效。
2. 记录单笔生命周期内的点：`x/y/pressure/tilt/rotation/time/source`。
3. 长按触发条件：
   - 同一笔仍处于接触状态。
   - 位移在“静止防抖容忍半径”内。
   - 连续满足 1000ms。
4. 长按触发后进入 `SplineEditing` 会话，显示 anchor + handle。
5. 允许闭合：自动检测 + 用户手动切换。
6. 编辑期间拖拽 anchor/handle，笔触预览实时更新。
7. 操作浮层：`Commit` / `Cancel`。
8. 抬笔且未触发转换时，清空缓存。

### 2.2 Non-Functional

1. 不破坏统一入口链路：`UnifiedSessionRouterV3 + Gate` 不变。
2. 不增加文件格式负担（PSD/ORA/项目文件均不持久化 spline）。
3. 不引入默认旁路 keydown 监听。
4. 性能目标：普通路径不新增可感知延迟；编辑预览更新绑定 RAF 节流。

### 2.3 非目标

1. 不做多笔联合编辑。
2. 不做矢量层、路径层或后续可再次编辑的对象模型。
3. 不引入新的导出格式语义。

---

## 3. 方案对比

### 方案 A：在当前 active stroke 上“原位改写”

思路：保持同一笔触会话，不切换状态，直接在当前 active stroke 的 scratch 上不断清空重建。

优点：

1. 理论上改动文件少。

缺点：

1. 与当前 pointer 会话、native tail grace、finish state 强耦合，边界复杂。
2. pointerup/teardown 与编辑态冲突概率高。

### 方案 B：长按触发后“接管会话”，进入独立 Spline 编辑会话（推荐）

思路：触发后立即结束输入会话，切到独立 `SplineEditingSession`，后续预览与提交由该会话负责。

优点：

1. 普通绘画链路影响最小，转换态边界清晰。
2. 编辑态和原始输入态解耦，稳定性高。

缺点：

1. 需要新增少量会话控制与渲染接口。

### 方案 C：新增“临时矢量层”承载编辑

思路：触发后把轨迹变为临时矢量对象，确认时再栅格化。

优点：

1. 数据模型语义清晰。

缺点：

1. 侵入文档模型与历史系统，超出当前需求。
2. 和“保存文件不保留矢量”的目标冲突。

**结论**：采用方案 B。

---

## 4. 总体架构

### 4.1 核心原则

1. 普通绘画路径保持原样，仅在命中长按触发后切换分支。
2. Spline 仅会话内存在，确认后落像素并销毁。
3. 编辑态输入遵循统一 Pointer Drag 规范（pointerId/capture/cancel/lostcapture）。

### 4.2 新增模块（建议落点）

1. `src/components/Canvas/splineStroke/types.ts`
   - `StrokeCapturePoint`
   - `SplineAnchor`
   - `SplineSessionState`
2. `src/components/Canvas/splineStroke/holdDetector.ts`
   - 基于 stationary jitter 半径的 1s 长按判定。
3. `src/components/Canvas/splineStroke/fitStrokeToCubicSpline.ts`
   - 轨迹降点 + 三次贝塞尔拟合 + handle 初始化。
4. `src/components/Canvas/splineStroke/splinePressureCurve.ts`
   - 压感平滑与按弧长插值。
5. `src/components/Canvas/splineStroke/sampleSplineStroke.ts`
   - 生成用于 brush tip stamping 的 synthetic samples。
6. `src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts`
   - 会话状态机、拖拽交互、预览更新、确认取消。
7. `src/components/Canvas/StrokeSplineOverlay.tsx`
   - anchor/handle SVG 与浮层按钮。

### 4.3 现有模块扩展点

1. `usePointerHandlers.ts`
   - 注入“最后一笔采样缓存 + 长按触发监测”。
   - 触发后切换到 spline 会话并阻断原绘制消费。
2. `useStrokeProcessor.ts`
   - 新增 `abortCurrentStroke()`：无提交、无 history 的安全中止。
   - 新增 `applySyntheticStroke(points, brushSnapshot)`：离线重播并提交像素。
3. `canvasUi/CanvasSurface.tsx`
   - 接入 `StrokeSplineOverlay`。

---

## 5. 状态机设计

```text
Idle
  └─(pointerdown brush/eraser)→ DrawingCapture

DrawingCapture
  ├─(持续 move 且位移>静止阈值)→ DrawingCapture
  ├─(位移<=静止阈值)→ HoldPending
  └─(pointerup before hold)→ Idle + clear capture

HoldPending
  ├─(位移超阈值)→ DrawingCapture
  ├─(持续 1000ms)→ ConvertToSpline
  └─(pointerup)→ Idle + clear capture

ConvertToSpline
  ├─ teardown ingress session
  ├─ abortCurrentStroke (discard preview/history capture)
  ├─ fit spline + build pressure curve
  └─ enter SplineEditing

SplineEditing
  ├─(drag anchor/handle)→ rebuild preview (RAF节流)
  ├─(toggle close/open)→ rebuild preview
  ├─(commit)→ Applying
  └─(cancel)→ Idle (整笔撤销)

Applying
  ├─ applySyntheticStroke(...) => raster commit + history
  └─ Idle (clear all temp)
```

关键点：`ConvertToSpline` 之后，原 pointer stroke 会话已经结束；编辑态不再依赖“这次按下未抬起”的输入上下文。

---

## 6. 数据结构设计

### 6.1 轨迹缓存

```ts
interface StrokeCapturePoint {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  rotation: number;
  timestampMs: number;
  source: 'wintab' | 'macnative' | 'pointerevent';
}

interface LastStrokeCapture {
  pointerId: number;
  layerId: string;
  brushSnapshot: BrushRenderConfig;
  points: StrokeCapturePoint[];
}
```

说明：`brushSnapshot` 在起笔时冻结，确保编辑/确认都严格复用“这笔当时的笔刷 tip 与参数”。

### 6.2 Spline 模型

```ts
interface SplineAnchor {
  id: string;
  x: number;
  y: number;
  handleIn: { x: number; y: number };
  handleOut: { x: number; y: number };
  kind: 'smooth' | 'corner';
}

interface SplinePathModel {
  anchors: SplineAnchor[];
  closed: boolean;
}
```

### 6.3 编辑会话

```ts
interface LastStrokeSplineSession {
  status: 'idle' | 'editing' | 'applying';
  capture: LastStrokeCapture | null;
  spline: SplinePathModel | null;
  pressureCurveLut: Float32Array | null;
  sampledPreviewPoints: StrokeCapturePoint[];
}
```

---

## 7. 算法设计

### 7.1 长按判定（防抖一致口径）

1. 仅基于已接受输入点（`finalizeQueuedPoint` 之后）参与判定。
2. 位移阈值沿用 stationary jitter 口径（physical px 映射到 canvas 口径时统一转换）。
3. 当末端连续 1000ms 位于容忍半径内，触发转换。
4. 一旦位移超阈值，重置计时。

### 7.2 轨迹降点与拟合

1. 对原始点做去重与最小距离过滤。
2. 使用 RDP 或等价算法降点得到 anchor 候选。
3. 用 Catmull-Rom to Cubic Bezier 生成 handle 初值。
4. 对 handle 做长度约束，避免局部自交。
5. 设定最大 anchor 数（例如 32），防止极端路径拖慢编辑。

### 7.3 闭合曲线

1. 自动闭合判定：`dist(first,last) <= closeThresholdPx`。
2. 同时提供 UI 切换 `closed/open`。
3. `closed=true` 时拟合和压感平滑采用环状边界条件（首尾连续）。

### 7.4 压感重建（平滑后曲线）

1. 先将原始点映射到弧长参数 `s in [0,1]`。
2. 对 pressure 做低通平滑（移动平均/高斯核）。
3. 采样 spline 时按 `s` 线性插值压力。
4. tilt/rotation 默认按邻域线性插值；无数据时回落到本笔均值。

### 7.5 沿 spline 生成笔触采样

1. 依据 brush spacing 与曲率自适应步长采样路径点。
2. 生成 synthetic samples：`x/y/pressure/tilt/rotation/time`。
3. 交给现有 `processBrushPoint` 管线，保持 tip stamping 一致。

---

## 8. 渲染与提交语义

### 8.1 预览

1. 编辑态每次改动只触发一个 RAF 重建任务（并发去重）。
2. 重建过程：
   - 清空当前 scratch 预览。
   - 使用冻结 brushSnapshot 重播 synthetic samples。
3. 不写 history，不提交 layer。

### 8.2 确认

1. 调用 `applySyntheticStroke(...)`：
   - `captureBeforeImage`（一次）
   - `beginStroke -> process synthetic points -> endStroke`
   - `saveStrokeToHistory`
2. 结果为普通像素笔画，不保留可编辑 spline。

### 8.3 取消

1. 调用 `abortCurrentStroke` + `discardCapturedStrokeHistory`。
2. 清空会话状态与缓存。
3. 画布无该笔内容（整笔撤销）。

---

## 9. UI/交互设计

### 9.1 Overlay 构成

1. Path 可视化（蓝线）。
2. Anchor 点（方形）与 handle 点（圆形）+ 连线。
3. 浮层操作条：
   - `Commit`
   - `Cancel`
   - `Closed` 开关（可选）。

### 9.2 交互规则

1. 拖 anchor：联动前后 handle（smooth）或仅移动点（corner）。
2. 拖 handle：只改对应方向曲率；按 `Alt` 可打断对称（后续可选）。
3. 双击 anchor：`smooth/corner` 切换（后续可选）。

### 9.3 i18n keys（新增建议）

1. `splineStroke.action.commit`
2. `splineStroke.action.cancel`
3. `splineStroke.action.closed`
4. `splineStroke.toast.applyFailed`

---

## 10. 兼容性与不变式

1. `wintab/macnative/pointerevent` 仍先过统一入口后才可进入绘制。
2. 非触发状态下，`pendingPointsRef/inputQueueRef` 行为不变。
3. 不恢复 `legacy/hybrid` 快捷键路径。
4. 不修改项目文件 schema。

---

## 11. 性能策略

1. 长按检测 O(1)：仅维护末端参考点与计时器。
2. 编辑重建 RAF 节流：同帧多次拖拽只重建一次。
3. anchor 数与采样点数上限保护：
   - anchor 上限（示例 32）
   - synthetic sample 上限（示例 6000）
4. 超限时优先降低预览采样密度，不改变确认精度策略。

---

## 12. 验证计划

### 12.1 自动化测试

1. `holdDetector`：
   - 半径内 1000ms 触发。
   - 超半径重置。
2. `fitStrokeToCubicSpline`：
   - 降点后控制点数量减少。
   - 闭合路径首尾连续。
3. `sampleSplineStroke`：
   - 采样点压力连续且在 [0,1]。
4. `usePointerHandlers` 集成：
   - 未触发长按时与现有路径行为一致。
   - 触发后进入编辑态并停止原绘制消费。
5. `confirm/cancel`：
   - confirm 产生 history entry。
   - cancel 不产生 history entry，且画布无该笔。

### 12.2 手动验收

1. 普通画线直接抬笔：效果与当前版本一致。
2. 画线后原地长按 1 秒：进入 spline 编辑态。
3. 拖动 handle：预览实时变化且 brush tip 纹理/形态一致。
4. 闭合涂鸦（近似圈）长按后自动闭合，手动可切开。
5. 点击取消：整笔消失。
6. 点击确认：落像素；保存/重开后不可再编辑。

---

## 13. 风险与应对

1. 风险：编辑态重建频繁导致卡顿。
   - 应对：RAF 去抖 + 采样上限 + anchor 上限。
2. 风险：长按误触发。
   - 应对：使用与静止防抖一致阈值，并要求最小笔画长度/点数。
3. 风险：会话切换导致 pointer 状态残留。
   - 应对：`ConvertToSpline` 阶段统一 teardown + reset。

---

## 14. 实施拆分（按最小可审阅增量）

1. 第 1 批：数据层
   - 轨迹缓存、长按检测、会话状态机骨架。
2. 第 2 批：几何层
   - cubic 拟合、闭合支持、压力曲线、采样器。
3. 第 3 批：渲染层
   - 编辑态重建预览与 `abort/applySyntheticStroke`。
4. 第 4 批：UI 层
   - overlay + 浮层按钮 + i18n。
5. 第 5 批：测试与回归
   - 单测 + 集成 + 手测脚本。

---

## 15. Implementation Plan（中文）

1. 在 `usePointerHandlers` 增加“最后一笔缓存 + 长按触发器”，并保证未触发时零行为变化。
2. 新增 spline 拟合与闭合算法模块，输出可编辑 anchor/handle。
3. 在 `useStrokeProcessor` 补 `abortCurrentStroke/applySyntheticStroke`，用于编辑态取消/确认。
4. 新增 `StrokeSplineOverlay` 与会话控制 hook，完成实时编辑预览与浮层交互。
5. 补齐测试与 trace 字段，验证普通路径不回归。

## 16. Task List（中文）

1. 定义 `LastStrokeCapture/SplinePathModel` 类型与状态机。
2. 实现 `holdDetector + fitStrokeToCubicSpline + sampleSplineStroke`。
3. 扩展 stroke processor 的中止与合成提交 API。
4. 接入 Canvas overlay 与 commit/cancel 浮层。
5. 完成自动化与手工验收清单。

## 17. Thought（中文）

这次设计的关键不是“把路径变成 spline”，而是把“绘制态”和“编辑态”彻底解耦。只要转换发生在独立会话，普通绘画链路就能维持现有手感与性能；同时确认后立即栅格化，避免把矢量复杂度带入存储与跨端契约，符合当前 GPU-first 与轻量目标。
