# iPad Leash-Spline Stroke Stabilization Plan（替代 fit-curve 方案）

**Date**: 2026-07-06
**Status**: 待实现（本文档为可直接执行的 handoff 方案）
**Scope**: `apps/ipad-native` Apple Pencil 笔迹防抖，目标对齐 Procreate Motion Filtering 的手感：无可感知延迟、无锯齿抖动、笔尖始终跟手。
**前置文档**: `docs/plans/2026-05-28-ipad-motion-filtering-stroke-plan.md`（背景与 Procreate 语义，仍有效）。本文档**取代**其中 "Revised Direction" 一节的 fit-curve 技术路线。
**修订（2026-07-06）**: TS lab 验证（`src/strokeLab/leashSpline.ts`，浏览器 `/stroke-lab-leash`）发现三处需修正：Expression 瞬时残差改区间均值、增加 dwell catch-up 保留锐角、控制点发射沿路径插值防重复。修正规范见 `docs/plans/2026-07-06-leash-spline-v2-lab-fixes-plan.md`，iPad 实现（§3.2）必须一并包含这三项。

---

## 0. 为什么放弃 fit-curve tail refit（必读）

当前实现 `SutuPad/Canvas/TailFrozenBezierStrokeSmoother.swift` 在真机上尾部抖动严重。根因是**结构性**的，不是参数问题：

- fit-curve 是最小二乘拟合 + 弦长重参数化，属于**非因果**算法：每来一个新采样，整个尾窗的参数化都变，所有尾部控制点一起跳变，尾巴每帧"游动"。
- `tailStability` 混合旧控制点只是掩盖，会引入拖影感，且分段数变化时无法对齐旧段，仍然跳。

新方案的核心原则：**已输出的几何永远由因果过程产生，生成后绝不修改；每帧唯一变动的是一段形状完全由两个锚点决定（零拟合自由度）的桥接尾巴**。因此不可能出现 refit 游动。

## 1. 算法总览

用户可见参数与 Procreate `Pressure & Smoothing` 完全一致，共三个 slider：

| 参数 | Procreate 语义 | 本方案实现 | 默认值 |
| --- | --- | --- | --- |
| `Stabilization` | 移动平均、速度相关 | Stage A：One Euro Filter | `0.0` |
| `Motion Filtering` | 删除抖动极值而非平均压扁 | Stage B：Leash 死区滤波 | `0.01` |
| `Motion Filtering Expression` | 仅在 Motion Filtering 开启时生效，回注表现力 | Stage B 发射控制点时回注有界原始残差 | `0.003` |

默认值取 Procreate 官方默认（见前置文档 `## Procreate Baseline`），UI 显示为 `0...100%`。

流水线全部运行在 canvas 坐标系（`CanvasController.map` 之后）：

```text
raw Pencil samples (real only, coalesced)
  │
  ▼ Stage A: Stabilization —— One Euro Filter（速度自适应低通，amount=0 时完全旁路）
  │
  ▼ Stage B: Motion Filtering —— Leash（拉线/死区）滤波器 + Expression 残差回注
  │    维护虚拟笔点 V。笔尖离 V 超过半径 r 才拖动 V。
  │    小幅往复抖动落在死区内被直接删除（对应 Procreate "deletes wobble extremities"）。
  │    V 每前进 controlSpacing 距离，发射一个控制点 C[i]（发射后永不修改）。
  │    Expression > 0 时，发射瞬间把有界的原始横向残差加到控制点上（见 §3.3）。
  │
  ▼ Stage C: 样条化 + 桥接
  │    committed：控制点序列用 Catmull-Rom 插值成 dab，段一旦满足提交条件即冻结、append-only。
  │    tail：从最后一个已提交锚点，经未提交控制点、当前 V，到当前原始笔尖 T 的一条
  │          Catmull-Rom 折线尾巴，每帧整段替换重画。终点恒等于 T（跟手保证）。
  │
  ▼ 输出契约（与现有渲染接口一致）
     committedSamples → renderer.drawActiveStrokeCommitted(...)   // 增量追加
     tailSamples      → renderer.replaceActiveStrokeTail(...)     // 整段替换
```

延迟分析：权威路径（committed）滞后笔尖约 `r + 2*controlSpacing`，但用户看到的线（tail）终点始终钉在笔尖，因此**感知延迟为零**。抬笔时 flush，尾巴落地成正式路径，线的终点就是抬笔点。

## 2. 数据结构与文件

### 2.1 新文件 `SutuPad/Canvas/LeashSplineStrokeSmoother.swift`

```swift
struct SmootherInputSample: Equatable {
    var position: SIMD2<Float>   // canvas 坐标
    var pressure: Float          // 0...1，已 clamp
    var timestamp: Double        // 秒，来自 PencilSample.timestamp（One Euro 需要）
}

struct LeashSplineSmoothingSettings: Equatable {
    var stabilizationAmount: Float       // 0...1，默认 0.0
    var motionFilteringAmount: Float     // 0...1，默认 0.01
    var motionFilteringExpression: Float // 0...1，默认 0.003，仅 motionFilteringAmount > 0 时生效
    var leashRadiusCanvas: Float         // 由 amount 映射 + displayScale 换算，见 §4
    var controlSpacingCanvas: Float      // 控制点发射间距，见 §4
    var outputSpacingCanvas: Float       // dab 重采样间距，沿用 max(0.5, brushSize * 0.06)
}

struct LeashSplineStrokeUpdate: Equatable {
    var committedSamples: [StrokeSmoothingSample]  // 复用现有类型（position + pressure）
    var tailSamples: [StrokeSmoothingSample]
}

final class LeashSplineStrokeSmoother {
    func reset()
    func append(_ samples: [SmootherInputSample], settings: LeashSplineSmoothingSettings) -> LeashSplineStrokeUpdate
    func finalize(settings: LeashSplineSmoothingSettings) -> LeashSplineStrokeUpdate
}
```

内部状态：

```swift
private var oneEuroX/oneEuroY: OneEuroFilterState   // Stage A
private var leashPoint: SIMD2<Float>?               // V
private var leashPressure: Float                    // V 处的滤波压力（EMA）
private var controls: [ControlPoint]                // 已发射控制点（append-only，含 pressure）
private var committedSegmentEnd: Int                // controls 中已提交段的末控制点下标
private var committedArcResidual: Float             // 跨 update 的 dab 等距重采样余量
private var latestRawSample: SmootherInputSample?   // T
private var recentRawVelocity: SIMD2<Float>         // 末端切线用，指数平滑
```

### 2.2 修改的既有文件

| 文件 | 改动 |
| --- | --- |
| `SutuPad/Canvas/CanvasController.swift` | 用 `LeashSplineStrokeSmoother` 替换 `strokeSmoother`；`map()` 输出需携带 `timestamp`（给 `BrushSample` 加 `timestamp: Double` 字段，或在 controller 内并行传递）；`smoothingSettings()` 改为构造 `LeashSplineSmoothingSettings` |
| `SutuPad/Model/BrushSettings.swift` | 删除 `strokeMutableRadiusScreen` / `strokeFitErrorScreen` / `strokeTailStability` / `strokeBaseSmoothingEnabled`；新增 `stabilizationAmount: Float = 0.0`、`motionFilteringAmount: Float = 0.01`、`motionFilteringExpression: Float = 0.003`；保留 `strokeSmoothingEnabled = true` |
| `SutuPad/UI/BrushControlPanel.swift` | 把旧的三个 slider 换成与 Procreate 一致的三个：`Stabilization`、`Motion Filtering`、`Motion Filtering Expression`（均 0–100%，绑定新字段；Expression slider 在 motionFilteringAmount == 0 时置灰禁用） |
| `SutuPad/Canvas/TailFrozenBezierStrokeSmoother.swift` | **删除**（新实现验收通过后），同时删 `SutuPadTests/TailFrozenBezierStrokeSmootherTests.swift` |

渲染层 `MetalRenderer.drawActiveStrokeCommitted` / `replaceActiveStrokeTail` / `endStroke` **不改**。

## 3. 各阶段精确定义

### 3.1 Stage A — One Euro Filter（Stabilization）

标准 One Euro（Casiez 2012），对 x、y 各一个实例。`stabilizationAmount == 0` 时直接返回原样本（完全旁路，不引入任何延迟）。

```text
alpha(cutoff, dt) = 1 / (1 + tau/dt),  tau = 1 / (2*pi*cutoff)

per sample (dt = timestamp - prevTimestamp, clamp 到 [1/1000, 1/30]):
  dx      = (x - prevX) / dt
  edx     = lowpass(dx, prevEdx, alpha(dCutoff, dt))        // dCutoff = 1.0 Hz
  cutoff  = minCutoff + beta * |edx|
  xHat    = lowpass(x, prevXHat, alpha(cutoff, dt))
```

参数映射（`s = stabilizationAmount`）：

```text
minCutoff = mix(1.8, 0.25, s)    // Hz，s 越大越平滑
beta      = mix(0.05, 0.004, s)  // s 越大，速度补偿越弱（更稳但快速时稍滞后）
```

压力用同一 `alpha(minCutoff, dt)` 做简单低通即可，不需要速度项。

### 3.2 Stage B — Leash 滤波（Motion Filtering）

设当前虚拟笔点 `V`，Stage A 输出点 `P`，半径 `r = leashRadiusCanvas`：

```text
if V == nil:  V = P（笔画第一个样本，tipFollow 语义：从首触点起笔）
d = |P - V|
if d > r:
    V = V + (P - V) * (d - r) / d      // 把 V 沿连线拖到距 P 恰好 r 处
    leashPressure = mix(leashPressure, P.pressure, 0.5)
// d <= r 时 V 与 leashPressure 都不动 —— 死区，抖动极值被删除
```

`motionFilteringAmount == 0` 时旁路（V 恒等于 P）。

**控制点发射**：V 自上一个控制点 `C[last]` 起累计移动距离 ≥ `controlSpacingCanvas` 时，发射新控制点 `C.append(ControlPoint(position: V + expressionOffset, pressure: leashPressure))`。发射后的控制点**永不修改**——这是本方案时序稳定性的来源。

笔画开始时，把第一个样本直接作为 `C[0]`。

**Expression 残差回注**（`e = motionFilteringExpression`，仅 `motionFilteringAmount > 0` 且 `e > 0` 时执行）：

Motion Filtering 会把线拉得过直，Expression 在**发射控制点的瞬间**把一部分被死区删掉的原始横向起伏加回去：

```text
forward   = normalize(V - C[last].position)            // 前进方向
residual  = P - V                                       // Stage A 输出点相对 V 的残差（|residual| ≤ r）
lateral   = residual - forward * dot(residual, forward) // 只取垂直于前进方向的分量
budget    = e * r * (1 - 0.5 * motionFilteringAmount)   // MF 越强，回注预算越小（前置文档要求）
expressionOffset = lateral 按长度 clamp 到 budget
```

约束：offset 只加在**发射瞬间的控制点**上，之后同样永不修改，因此不破坏时序稳定性；tail 的终点是原始笔尖 T，天然不受 Expression 影响。`forward` 长度接近零（起笔）时 offset 取零。

### 3.3 Stage C — 样条化与提交

**Catmull-Rom（centripetal 不必须，uniform 即可，控制点近似等距）**：

段 `S_i` 定义在 `C[i] → C[i+1]`，需要 `C[i-1]` 与 `C[i+2]` 做切线。端点缺邻点时用复制端点（`C[-1] := C[0]`，`C[n+1] := C[n]`）。

**提交规则**：段 `S_i` 在 `C[i+2]` 存在时即可提交（其形状此后不再依赖任何未来点）。每次 `append()`：

1. 找出新满足条件的段 `S_committedSegmentEnd ... S_k`。
2. 对这些段按弧长以 `outputSpacingCanvas` 等距重采样成 dab（跨段、跨 update 连续，用 `committedArcResidual` 记录余量，避免接缝处 dab 间距突变）。dab 的 pressure 沿控制点 pressure 做 Catmull-Rom 同参数插值（或线性，视觉差异可忽略）。
3. 这些 dab 作为 `committedSamples` 返回（仅增量，不含历史）。

**tail 构造**（每帧整段重建，替换式渲染）：

```text
anchor    = C[committedSegmentEnd + 1]           // 已提交样条的末端点
tailCtrls = [C[committedSegmentEnd], anchor,      // 前一个点仅用于起点切线连续
             ...未提交控制点...,
             V (若与前一点距离 > 0.25px),
             T = latestRawSample.position]
```

对 `tailCtrls` 做 Catmull-Rom 插值（首元素只作切线用，不采样其段），末端切线不用复制端点法，而是用 `recentRawVelocity` 的方向（幅度取末段弦长），使最后一段**弯向笔尖**而不是直线追随：

```text
recentRawVelocity = mix(recentRawVelocity, (T - prevT) / dt, 0.4)   // 每个 raw 样本更新
末段 Hermite 端切线 m_end = normalize(recentRawVelocity) * |T - 前一控制点|
```

（实现提示：Catmull-Rom 每段等价于 Hermite，`m_i = (C[i+1] - C[i-1]) / 2`；末段把 `m_end` 换成上式即可。速度接近零时退化为复制端点切线。）

tail 同样按 `outputSpacingCanvas` 重采样成 dab，pressure 末端取 `latestRawSample.pressure`。**tail 最后一个 dab 的 position 必须精确等于 T**（不满足间距也要强制追加）。

**finalize()（抬笔）**：把 `r` 视为 0，V 拖到最后一个 raw 点并发射为控制点，剩余全部段视为可提交，输出最后一批 `committedSamples`，`tailSamples` 返回空数组。然后 `reset()`。

**预测样本**：本方案不使用 predicted samples（现有 smoothing 分支本来也没用）。tail 桥接已提供跟手性；如后续仍嫌不足，可把预测点附加在 tail 末端，仅 preview，属后续优化，不在本次范围。

## 4. 参数映射（单位换算在 CanvasController 完成）

沿用现有 `smoothingSettings()` 的换算方式：`canvasUnitsPerScreenPoint = 1 / displayScale`。

```text
leashRadiusScreen   = 1.5 + motionFilteringAmount * 38          // pt，amount=0.2 → ~9pt
leashRadiusCanvas   = leashRadiusScreen * canvasUnitsPerScreenPoint
controlSpacingScreen= max(3.0, leashRadiusScreen * 0.45)        // pt
controlSpacingCanvas= controlSpacingScreen * canvasUnitsPerScreenPoint
outputSpacingCanvas = max(0.5, brushSettings.size * 0.06)       // 与现状一致
```

以上系数是初始值，允许真机调参，但**调参只能改这一处映射函数**，不得在算法内部加隐藏系数。

## 5. 实现步骤（按顺序执行）

1. **纯几何实现 + 单元测试**：新建 `LeashSplineStrokeSmoother.swift` 与 `SutuPadTests/LeashSplineStrokeSmootherTests.swift`，通过 §6 全部测试。此阶段不改任何渲染/UI 代码。
2. **接线**：改 `BrushSettings`、`CanvasController`（含 timestamp 透传）、`BrushControlPanel`。`draw()` 中的调用形态与现状相同：`committedSamples` 走 `drawActiveStrokeCommitted`，`tailSamples` 走 `replaceActiveStrokeTail`；`endStroke()` 中 `finalize` 后清空 tail，再 `renderer.endStroke`。
3. **删除旧实现**：删 `TailFrozenBezierStrokeSmoother.swift` 及其测试，确保无残留引用。
4. **模拟器构建 + 测试**：
   ```bash
   cd apps/ipad-native
   xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator \
     -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' \
     CODE_SIGNING_ALLOWED=NO test
   ```
5. **真机验证（必须）**：使用 `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh` 部署，按 §7 清单手测。禁止只跑模拟器就判定手感。

## 6. 单元测试验收（写进测试文件，全部必须通过）

合成输入构造函数（测试内工具）：

```text
对角锯齿：沿方向 (1,1)/√2 每步前进 2px，叠加交替 ±1.5px 的垂直偏移，
timestamp 步长 1/120s，pressure 恒 0.5，共 200 点。
```

1. **终点不变性**：任意 update 后，`tailSamples.last.position == 最新 raw 样本 position`（容差 0.5px；leash/stabilization 任意组合下均成立）。
2. **提交段不可变**：连续喂入全部样本，逐次记录累计 committedSamples；任何后续 update 不得修改、重发或撤回之前返回过的 committed dab（累计序列只增不改，逐字节比较位置与压力）。
3. **抖动衰减**：对角锯齿输入（motionFilteringAmount=0.4），committed dab 相对理想直线的垂直 RMS < 原始输入垂直 RMS 的 30%，且沿主方向弧长单调前进。
4. **旁路正确性**：stabilization=0 且 motionFiltering=0 时，committed+tail 折线对原始折线的最大偏差 < outputSpacing（即近似原始路径，无隐藏平滑）。
5. **finalize 收口**：抬笔后 committed 全序列末点 == 最后一个 raw 样本（容差 0.5px），且 tailSamples 为空。
6. **dab 等距**：committed dab 相邻间距在 [0.5×, 1.5×] outputSpacing 内（除笔画首尾）。
7. **微小笔画**：仅 1 个样本 → finalize 后至少输出 1 个 dab（点按画点）；样本全部落在死区内（原地小抖动）→ finalize 后输出为一个点簇而非乱线。
8. **Expression 有界性**：对角锯齿输入（motionFiltering=0.4, expression=1.0），每个控制点相对 expression=0 基线的偏移 ≤ `e * r`；终点不变性（测试 1）仍然成立；motionFiltering=0 时 expression 任意值均无效果（输出与 expression=0 逐字节一致）。

## 7. 真机手测清单（部署后逐项确认）

1. 慢速画对角线：无阶梯锯齿、无波浪；笔尖处线条紧贴 Pencil。
2. 快速甩线：无可感知延迟，线尾不发直、能弯进笔尖方向。
3. 慢速小圆：圆滑，无多边形感，无尾部"呼吸/游动"（对比旧版核心症状）。
4. 抬笔：线条终点即抬笔点，无回弹、无跳变。
5. motionFilteringAmount 拉到 1.0：线条明显变稳但笔尖仍跟手（committed 滞后变大属预期）。
6. 两个 slider 均为 0：手感与关闭 smoothing 基本一致。
7. motionFiltering=0.5 时对比 expression=0 与 expression=1.0：后者线条保留少量自然起伏但不回到锯齿状；expression 在 motionFiltering=0 时无任何效果。

## 8. 明确禁止事项

1. 禁止在任何路径上重新拟合/修改已发射的控制点或已提交的 dab（本方案的根基）。
2. 禁止把 stabilization 折叠进 motion filtering（两个独立 stage，语义见前置文档）。
3. 禁止提交 predicted samples 进历史。
4. 禁止绘画中 GPU→CPU readback。
5. 禁止保留旧 fit-curve 实现作为并行分支或运行时开关。
6. tail 每帧计算量必须有界：控制点未提交数量上限为 `ceil(r / controlSpacing) + 4`，超出即说明提交规则实现有 bug，应 assert 而不是放大 tail。

## 9. 后续（不在本次范围）

- `tipFollowEnabled == false` 的起笔锚点聚类。
- 预测样本附加到 tail 末端的 preview。
- 桌面端（WebGPU）复用同一算法的 TS 移植。
