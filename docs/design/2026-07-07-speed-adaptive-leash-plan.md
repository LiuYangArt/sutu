# Speed-Adaptive Leash Radius（速度自适应 motion filter）实施计划

## 背景与目标

当前 `LeashSplineStrokeSmoother`（`src/engine/kritaParityInput/toolSmoothing/leashSpline.ts`）的 Stage B 使用固定半径的 leash（pull-string）模型：`leashRadiusCanvas = (1.5 + amount*38) * canvasUnitsPerScreenPx`，半径与笔速无关。结果是 motion filter 开高后，**慢速绘制锐角也会被固定磨圆**。参考目标 Procreate 的行为：慢速绘制保留锐角、快速绘制才变圆——即平滑强度随速度调制。

目标：让 leash 的**有效半径随实时笔速缩放**——低速时半径缩小趋近下限（近似直通、自然保留锐角），高速时才增大到用户设定的全半径。保留现有 dwell（驻留 pin 角点）机制不变。

**本次仅修改 TypeScript 侧（web 端）**，不改 Swift（iPad 端 `TailFrozenBezierStrokeSmoother.swift` 后续单独同步）。不修改 Rust。

## 修改文件清单

1. `src/engine/kritaParityInput/toolSmoothing/leashSpline.ts` —— 核心算法
2. `src/strokeLab/LeashSplineLab.tsx` —— 实验室 UI 增加调参滑杆（用于本机网页端验证）
3. `src/strokeLab/leashSpline.test.ts` —— 新增回归测试

不要改其它文件。不要创建新分支。

## 具体改动

### 1. `leashSpline.ts`

#### 1.1 `LeashSplineSmoothingSettings` 接口新增字段

```ts
export interface LeashSplineSmoothingSettings {
  // ...现有字段保持不变...
  /** Speed (canvas units/sec) below which the leash radius stays at its minimum. */
  speedRadiusLowCanvas: number;
  /** Speed (canvas units/sec) at/above which the leash radius reaches full value. */
  speedRadiusHighCanvas: number;
  /** Fraction of leashRadiusCanvas used as the minimum radius at low speed (0..1). */
  minRadiusFraction: number;
}
```

#### 1.2 `resolveLeashSplineSmoothingSettings` 填充默认值

在返回对象中新增（速度阈值以 screen px/s 定义，乘 `canvasUnitsPerScreenPx` 转 canvas 单位，与 `dwellSpeedThresholdCanvas` 同一做法）：

```ts
speedRadiusLowCanvas: 60 * canvasUnitsPerScreenPx,
speedRadiusHighCanvas: 700 * canvasUnitsPerScreenPx,
minRadiusFraction: 0.12,
```

同时允许调用方覆盖：给 `params` 增加可选项 `speedRadiusLowScreen?: number`、`speedRadiusHighScreen?: number`、`minRadiusFraction?: number`，存在时使用调用方值（low/high 仍乘 `canvasUnitsPerScreenPx`；minRadiusFraction 用 `clamp01`）。注意保证 `speedRadiusHighCanvas > speedRadiusLowCanvas`（若不满足，high 取 `low + 1`）。

#### 1.3 `stepStageB` 使用速度自适应有效半径

`stepStageB` 目前签名为 `(P, settings)`。改为 `(P, settings)` 内部读取 `this.smoothedRawSpeed`（类中已有该字段，在 `ingestSample` 中以 canvas units/sec 维护）。核心修改：

```ts
private stepStageB(P, settings): void {
  const amount = clamp01(settings.motionFilteringAmount);
  if (amount <= 0 || !this.leashPoint) { /* 现有直通逻辑不变 */ return; }
  const rFull = Math.max(0, settings.leashRadiusCanvas);
  // Speed-adaptive radius: slow strokes keep corners sharp (small radius),
  // fast strokes get full smoothing (full radius). Mirrors Procreate behavior.
  const low = settings.speedRadiusLowCanvas;
  const high = Math.max(settings.speedRadiusHighCanvas, low + 1e-6);
  const t01 = clamp01((this.smoothedRawSpeed - low) / (high - low));
  const speedT = t01 * t01 * (3 - 2 * t01); // smoothstep
  const minR = rFull * clamp01(settings.minRadiusFraction);
  const r = minR + (rFull - minR) * speedT;
  const dx = P.position.x - this.leashPoint.x;
  const dy = P.position.y - this.leashPoint.y;
  const d = Math.hypot(dx, dy);
  if (d > r && d > 1e-9) {
    const t = (d - r) / d;
    this.leashPoint = { x: this.leashPoint.x + dx * t, y: this.leashPoint.y + dy * t };
    this.leashPressure = mix(this.leashPressure, P.pressure, 0.5);
  }
}
```

注意：
- 首个样本时 `smoothedRawSpeed` 为 0（尚无 dt），此时 r=minR，行为接近直通，这是期望行为。
- dwell 机制（`ingestSample` 内）保持完全不变。
- `resolveLeashSplineSmoothingSettings` 中现有的 `controlSpacingScreen` 计算保持不变（控制点间距仍按全半径算，不随速度抖动，避免控制点密度不稳定）。

### 2. `LeashSplineLab.tsx`（网页端验证 UI）

该文件是 `/stroke-lab-leash` 路由的实验室页面，已有 motionFilteringAmount / expression 等 slider（第 41-49 行 useState，第 60-76 行 useMemo 构造 settings，通过 `resolveLeashSplineSmoothingSettings` 或手工构造——请阅读现有代码确认构造方式并保持一致）。

新增三个 state + slider：

- `speedRadiusLow`（默认 60，范围 0–300，单位 px/s，label: `Speed low (px/s)`）
- `speedRadiusHigh`（默认 700，范围 100–2000，label: `Speed high (px/s)`）
- `minRadiusFraction`（默认 0.12，范围 0–1，step 0.01，label: `Min radius fraction`）

把三个值传入 settings 构造处（若该文件手工拼 settings 对象，直接补上三个新字段，乘以与现有 `leashRadiusScreen→Canvas` 相同的换算因子；若走 `resolveLeashSplineSmoothingSettings`，用 1.2 节新增的可选 params）。Slider 的 markup 复用文件内现有 `stroke-lab__slider` 模式（见第 376 行附近的现有 slider 实现）。

Lab 页为调试工具，label 文案可硬编码英文，无需 i18n（strokeLab 目录现状即如此）。

### 3. 测试 `src/strokeLab/leashSpline.test.ts`

保留现有全部测试（尤其 `'preserves a sharp corner after a dwell pause'` 必须继续通过——dwell 逻辑未动）。

新增两个测试（参考现有 `lShapeSamples` 辅助函数的写法，构造 L 形轨迹样本；采样间隔与坐标模仿现有测试）：

1. **`'slow stroke preserves sharp corner without dwell pause'`**：构造慢速 L 形轨迹——点间距小（如每 8ms 移动 0.6px，速度 ≈75px/s 以下，落在 low 阈值附近以下），**不含静止驻留段**。motionFilteringAmount 设为 1.0（最大）。断言：输出轨迹在角点处的最大偏差（输出点到理想 L 折线的最大距离）小于某阈值（如 3px）。计算方式：对 finalize 后的全部 committedSamples，求每点到 L 形两条线段的最小距离，取最大值。
2. **`'fast stroke rounds the corner'`**：同一 L 形几何，但快速采样（如每 8ms 移动 12px，速度 1500px/s）。断言：角点附近偏差显著大于慢速情形（如最大偏差 > 慢速情形的 2 倍，且 > 4px），证明速度调制生效。

测试中构造 settings 时直接手工填写全部字段或调用 `resolveLeashSplineSmoothingSettings`，`canvasUnitsPerScreenPx` 用 1。

## 验收标准

1. `pnpm check:all` 全绿（类型 + lint + 全部测试，含既有 leashSpline / tailFrozenBezier / toolSmoothingSession / pipeline 测试）。
2. 新增两个测试通过。
3. 未修改本计划清单以外的文件；未创建分支；未改 Swift/Rust。
4. `LeashSplineLab.tsx` 三个新 slider 正常渲染并实时影响 settings（人工在 `pnpm dev` 下访问 `/stroke-lab-leash` 验证——此项由人工完成，codex 只需保证编译与接线正确）。

## 输出契约

完成后报告：`status`（success/fail）、`summary`（改动摘要）、`next_action`、失败时 `retry_command`。
