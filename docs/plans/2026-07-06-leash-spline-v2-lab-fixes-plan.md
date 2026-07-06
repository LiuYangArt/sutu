# Leash-Spline V2：慢笔抖动 / 锐角保留 / 控制点重复 修正方案（TS Lab）

**Date**: 2026-07-06
**Status**: 已实现并通过浏览器手感验证（2026-07-06，含晚间修订：Expression budget 改挂 controlSpacing、offset 可靠度加权 + EMA、dwell 钉角阈值 1.5px + snap、τ=0.1）
**Scope**: 仅修改 `src/strokeLab/leashSpline.ts` 与 `src/strokeLab/leashSpline.test.ts`，以及 `src/strokeLab/LeashSplineLab.tsx` 中的参数映射（一处）。**禁止修改其它任何文件。**
**前置文档**: `docs/plans/2026-07-06-ipad-leash-spline-stroke-stabilization-plan.md`（算法总规范）。本文档是对其 §3.2 的三项修正，未提及之处一律维持原实现不动。

---

## 0. 背景与现状（必读）

Leash-Spline 算法已有 TS 实现并可在浏览器验证：

- 核心算法：`src/strokeLab/leashSpline.ts`（`LeashSplineStrokeSmoother` 类）
- 单元测试：`src/strokeLab/leashSpline.test.ts`（现有 8 个测试，全绿，改完后必须仍然全绿）
- 浏览器测试页：`pnpm dev:frontend` 后打开 `http://localhost:1420/stroke-lab-leash`（`src/strokeLab/LeashSplineLab.tsx`）

真机手测发现三个问题：

| # | 症状 | 根因 |
| --- | --- | --- |
| 1 | `motionFilteringExpression` 开高时，慢笔画出的线比不开还抖 | Expression 取"发射控制点瞬间"的瞬时残差 `P − V`。慢速时该残差就是手抖噪声本身，符号每次随机，幅度可达满 leash 半径；等于每隔 controlSpacing 就注入一个大幅随机横向偏移 |
| 2 | `motionFilteringAmount` 开高时锐角被拉圆；**即使在拐角停顿很久**，继续画仍会把拐角切掉 | 算法没有时间维度：死区内 V 完全不动，停顿时 V 停在拐角后方 r 处；恢复移动后 V 被沿割线拖走，切掉拐角 |
| 3 | （代码审查发现）单个输入样本内 V 移动超过 2×controlSpacing 时（快速甩笔），`ingestSample` 里的 while 循环会在**同一个 V 位置连发多个重复控制点**，Catmull-Rom 遇重复点产生尖点 | 发射循环没有沿 V 的移动路径插值 |

三个修正互相独立，但都改 `ingestSample` 附近的代码，**按本文档 §1 → §2 → §3 顺序实现**。

## 1. 修正 3（先做，是另两项的地基）：控制点发射沿路径插值

### 1.1 现状代码（`ingestSample` 内）

```ts
const before = this.leashPoint ?? filtered.position;
this.stepStageB(filtered, settings);
const after = this.leashPoint!;
this.distanceSinceLastControl += distance(before, after);

while (this.distanceSinceLastControl >= settings.controlSpacingCanvas) {
  this.emitControlPoint(filtered, settings);
  this.distanceSinceLastControl -= settings.controlSpacingCanvas;
}
```

问题：`emitControlPoint` 内部使用 `this.leashPoint`（即 `after`），循环跑 N 次就发 N 个**位置完全相同**的控制点。

### 1.2 目标行为

V 从 `before` 移动到 `after` 是一条直线段。应沿该线段每前进 `controlSpacingCanvas` 距离，在**插值位置**发射一个控制点。

### 1.3 实现规范

新增私有方法，替换上面的 while 循环：

```ts
/** Walk V's movement segment and emit control points at every controlSpacing crossing. */
private advanceAndEmit(
  from: Vec2,
  to: Vec2,
  P: { position: Vec2; pressure: number },
  settings: LeashSplineSmoothingSettings
): void {
  const segLen = distance(from, to);
  if (segLen <= 1e-9) return;
  const spacing = settings.controlSpacingCanvas;
  let traveled = 0;
  while (this.distanceSinceLastControl + (segLen - traveled) >= spacing) {
    const need = spacing - this.distanceSinceLastControl;
    traveled += need;
    const t = traveled / segLen;
    const emitPos: Vec2 = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
    this.emitControlPointAt(emitPos, P, settings);   // 见 §1.4
    this.distanceSinceLastControl = 0;
  }
  this.distanceSinceLastControl += segLen - traveled;
}
```

调用处改为：

```ts
const before = this.leashPoint ?? filtered.position;
this.stepStageB(filtered, settings);
const after = { ...this.leashPoint! };
this.advanceAndEmit(before, after, filtered, settings);
```

### 1.4 `emitControlPointAt(emitPos, P, settings)`

把现有 `emitControlPoint` 改名并加 `emitPos: Vec2` 参数：内部原来所有用 `this.leashPoint`（`V`）的地方改用 `emitPos`（forward 方向 = `normalize(emitPos − lastControl)`，控制点位置 = `emitPos + expressionOffset`）。压力仍用 `this.leashPressure`。其余逻辑不变（Expression 部分在 §2 还会改）。

## 2. 修正 1：Expression 残差改为区间均值

### 2.1 目标行为

Expression 回注的横向残差，不再取发射瞬间的瞬时值，而是取**自上一个控制点发射以来所有样本残差的平均值**。手抖噪声正负交替、均值趋零；被死区削掉的有意起伏符号一致、均值保留。

### 2.2 实现规范

新增内部状态（`reset()` 中一并清零）：

```ts
private residualSum: Vec2 = { x: 0, y: 0 };
private residualCount = 0;
```

累计：在 `ingestSample` 中，`stepStageB` 完成、`advanceAndEmit` 调用**之前**，且仅当 `settings.motionFilteringAmount > 0` 时：

```ts
this.residualSum.x += filtered.position.x - this.leashPoint!.x;
this.residualSum.y += filtered.position.y - this.leashPoint!.y;
this.residualCount += 1;
```

消费：`emitControlPointAt` 内，Expression 分支把原来的 `residual = P − V` 换成：

```ts
const residual: Vec2 =
  this.residualCount > 0
    ? { x: this.residualSum.x / this.residualCount, y: this.residualSum.y / this.residualCount }
    : { x: 0, y: 0 };
```

之后的 lateral 投影保持原样。budget 与 offset 计算改为（**2026-07-06 晚间修订**：原 `budget = e·r·(1−0.5a)` 随 leash 半径线性放大，高 MF + 高 Expression 时预算超过控制点间距，形成波长≈controlSpacing 的大幅波浪）：

```ts
// budget 挂 controlSpacing 而非 leash 半径，偏移永远小于点距的一半量级
const budget = expression * (1 - 0.5 * amount) * 0.6 * settings.controlSpacingCanvas;
// 样本数可靠度加权：区间样本太少时均值不可信，少注入
const reliability = this.residualCount / (this.residualCount + 3);
const target = clampVectorLength(
  { x: lateral.x * reliability, y: lateral.y * reliability },
  Math.max(0, budget)
);
// 相邻控制点 offset 过 EMA，杀掉符号交替的高频分量
offset = {
  x: mix(this.prevExpressionOffset.x, target.x, 0.35),
  y: mix(this.prevExpressionOffset.y, target.y, 0.35),
};
```

需新增内部状态 `private prevExpressionOffset: Vec2 = { x: 0, y: 0 };`（`reset()` 清零），在 `emitControlPointAt` 末尾（清零 residualSum 之前）执行 `this.prevExpressionOffset = { ...offset };`——Expression 关闭时 offset 为零向量，EMA 状态自然衰减归零。

**每次发射控制点后**（在 `emitControlPointAt` 末尾）把 `residualSum` 与 `residualCount` 清零——注意 §1.3 的循环一次可能发射多个控制点，只有第一个拿到累计均值，后续的 residual 为零向量，这是**预期行为**（快速移动时本就不该回注噪声）。

## 3. 修正 2：Dwell catch-up（停顿收线，保留锐角）

### 3.1 目标行为

用户笔尖接近静止并持续一小段时间 = 有意在此锚定。此时让 V 随时间指数收敛到笔尖；收敛到位后强制发射一个控制点把该位置钉死。之后用户朝新方向画，转向以此锚点为支点，锐角保留。正常移动（包括慢速画线）不触发——**只有接近静止才算 dwell**，防止把慢速抖动重新放进来。

### 3.2 参数（加入 `LeashSplineSmoothingSettings`）

```ts
dwellSpeedThresholdCanvas: number;  // canvas px/s，低于此速度视为静止候选
dwellActivationSeconds: number;     // 静止持续多久后开始收线
dwellCatchUpTau: number;            // 收敛时间常数（秒）
```

`LeashSplineLab.tsx` 的 `settings` useMemo 中加映射（唯一允许改动 UI 文件的地方，不加新 slider）：

```ts
dwellSpeedThresholdCanvas: 12 * canvasUnitsPerScreenPx,  // 12 screen px/s
dwellActivationSeconds: 0.1,
dwellCatchUpTau: 0.1,
```

测试文件的 `baseSettings` 同步补这三个字段（默认值同上，`canvasUnitsPerScreenPx` 取 1）。

### 3.3 实现规范

新增内部状态（`reset()` 一并清零）：

```ts
private smoothedRawSpeed = 0;   // canvas px/s, EMA
private dwellSeconds = 0;
private dwellPinned = false;
```

在 `ingestSample` 开头已有的 raw velocity 更新处，同步维护速度 EMA（`dt` 同现有计算，clamp 下限 1e-4）：

```ts
const instantSpeed = Math.hypot(sample.position.x - prev.x, sample.position.y - prev.y) / dt;
this.smoothedRawSpeed = mix(this.smoothedRawSpeed, instantSpeed, 0.3);
```

dwell 状态机（在 `stepStageB` 与残差累计之后、`advanceAndEmit` 之前执行；仅当 `settings.motionFilteringAmount > 0`，第一个样本除外）：

```ts
if (this.smoothedRawSpeed < settings.dwellSpeedThresholdCanvas) {
  this.dwellSeconds += dt;
} else {
  this.dwellSeconds = 0;
  this.dwellPinned = false;
}

if (this.dwellSeconds >= settings.dwellActivationSeconds && !this.dwellPinned) {
  const catchUp = 1 - Math.exp(-dt / Math.max(settings.dwellCatchUpTau, 1e-3));
  const vBefore = { ...this.leashPoint! };
  this.leashPoint = {
    x: vBefore.x + (filtered.position.x - vBefore.x) * catchUp,
    y: vBefore.y + (filtered.position.y - vBefore.y) * catchUp,
  };
  this.leashPressure = mix(this.leashPressure, filtered.pressure, 0.3);
  this.advanceAndEmit(vBefore, this.leashPoint, filtered, settings); // 收线路径同样正常发射控制点

  if (distance(this.leashPoint, filtered.position) <= 1.5) {
    // 收敛到位（阈值 1.5px：activation 延迟 + 速度 EMA 降速吃掉 ~0.18s，
    // 0.5s 停顿下 V 只能收到 ~1.2px，0.5px 阈值永远达不到）：
    // 判定为有意停留，把 V 直接吸附到笔尖后强制发射锚点控制点（不满 controlSpacing 也发），钉死拐角
    this.leashPoint = { x: filtered.position.x, y: filtered.position.y };
    this.emitControlPointAt({ ...this.leashPoint }, filtered, settings);
    this.distanceSinceLastControl = 0;
    this.dwellPinned = true;
  }
}
```

注意事项：

1. `dwellPinned` 防止静止期间反复强制发射；速度回升后自动解锁。
2. 强制发射的锚点与上一个控制点距离可能非常近，Catmull-Rom 对近距离点是安全的（不是重复点），无需特殊处理；但若距离 < 0.01px 则跳过这次强制发射（防真重复）。
3. dwell 收线与正常 leash 拖动共用 `advanceAndEmit`，距离累计与控制点发射逻辑天然一致。
4. `motionFilteringAmount == 0` 时整个 dwell 分支不执行（旁路语义不变，现有测试 4 依赖这一点）。
5. **常见实现错误（首次实现踩过）**：① catch-up 必须等 `dwellSeconds >= dwellActivationSeconds` 才开始，写成 `dwellSeconds > 0` 会在曲率极值处笔速瞬降时频繁触发收线，把 Motion Filtering 局部关掉、抖动漏进控制点；② dwell 候选判定只能用 `smoothedRawSpeed`，不得加 `instantSpeed` 的 OR（瞬时速度噪声大，同样导致误触发）。

## 4. 新增单元测试（追加到 `leashSpline.test.ts`，与现有 8 个并存）

合成输入工具沿用现有 `sawtoothSamples` 的风格自行构造。

**测试 9 — Expression 慢速不放大抖动**：构造慢速对角输入：方向 `(1,1)/√2`，每步前进 0.4px（模拟慢笔），叠加交替 ±1.5px 垂直抖动，timestamp 步长 1/120s，共 240 点。settings：`motionFilteringAmount=0.4, leashRadiusCanvas=16, controlSpacingCanvas=7`。分别以 `motionFilteringExpression=1.0` 和 `=0` 跑完整笔画（append 逐点 + finalize），计算 committed dabs 相对理想直线的垂直 RMS。断言：`rms(expression=1) <= rms(expression=0) * 1.5 + 0.2`，且两者都 `< 原始输入垂直RMS * 0.3`。

**测试 10 — 停顿保留锐角**：构造 L 形输入（`motionFilteringAmount=0.8, leashRadiusCanvas=30, controlSpacingCanvas=13`，dwell 参数取 §3.2 默认）：
- 第一段：从 `(0,0)` 沿 +x 每步 3px 到 `(120,0)`，步长 1/120s；
- 停顿段：在 `(120,0)` 原地重复 60 个样本（0.5s），可叠加 ±0.2px 微噪声；
- 第二段：从 `(120,0)` 沿 +y 每步 3px 到 `(120,120)`。

跑完整笔画后断言：committed dabs 中到拐角 `(120,0)` 的最小距离 `<= 2.5px`（未实现 dwell 时该值约为 `r*(√2−1) ≈ 12px`，测试可有效区分）。再跑一版**无停顿段**的相同 L 形，断言其最小距离 `> 4px`（确认圆角行为仍然是 MF 的正常表现、dwell 才是差异来源）。

**测试 11 — 快速甩笔无重复控制点**：输入：直线方向每步前进 30px（远大于 controlSpacing），共 40 点，`motionFilteringAmount=0.3, controlSpacingCanvas=5, outputSpacingCanvas=2`。断言 committed dabs 相邻间距全部 `>= 0.5 * outputSpacingCanvas`（重复控制点会导致局部 dab 挤压，该断言失败）。

**回归要求**：现有 8 个测试一个都不许改断言（`baseSettings` 补新字段除外），改完必须 11 个全绿。

## 5. 实现步骤（按顺序）

1. `leashSpline.ts`：实现 §1（`advanceAndEmit` + `emitControlPointAt`）。跑现有 8 测试，必须全绿。
2. `leashSpline.ts`：实现 §2（残差均值）。跑现有 8 测试全绿。
3. `leashSpline.ts` + `LeashSplineLab.tsx` + 测试 `baseSettings`：实现 §3（dwell）。跑现有 8 测试全绿。
4. `leashSpline.test.ts`：加测试 9/10/11，`pnpm exec vitest run src/strokeLab` 11 个全绿。
5. `pnpm exec tsc --noEmit -p tsconfig.json` 无新增错误；`pnpm exec eslint src/strokeLab src/web-entry` 无新增 error（允许既有 warning）。
6. 浏览器手测：`pnpm dev:frontend` → `http://localhost:1420/stroke-lab-leash`：
   - Motion Filtering 6% + Expression 89%，慢速画直线：不得出现比 Expression=0 明显更抖的波浪；
   - Motion Filtering 64%，画 V 形并在拐角停顿 ≥0.5s：拐角保持尖锐，线条经过停顿点；不停顿的 V 形仍然是圆角（预期）；
   - 快速甩线：无尖点、无停滞团块；
   - 两个 amount 均为 0：手感与原始输入一致（旁路不变）。

## 6. 禁止事项

1. 禁止修改 §0 Scope 之外的任何文件（尤其 `src/components/**`、`src/gpu/**`、`src-tauri/**`、`apps/ipad-native/**`、原 iPad 计划文档正文）。
2. 禁止改动已提交控制点/已返回 committed dab 的 append-only 语义（原方案根基）。
3. 禁止为修锐角引入"速度自适应 leash 半径"（慢速缩小 r）——会把慢速抖动重新引入，与 Motion Filtering 目标冲突。
4. 禁止改现有 8 个测试的断言。
5. 除 §3.2 列出的三个新参数外，禁止在算法内部添加任何隐藏系数；所有可调数值必须走 settings。
