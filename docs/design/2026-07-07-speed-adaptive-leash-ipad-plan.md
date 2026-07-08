# iPad 侧同步：速度自适应 leash + 默认值调整

## 背景

TS 侧（`src/engine/kritaParityInput/toolSmoothing/leashSpline.ts`）刚完成"速度自适应 leash 半径"改造（本仓库工作区已有该改动，可直接参照）：Stage B 的 leash 半径不再固定，而是随 `smoothedRawSpeed` 用 smoothstep 在 `minRadiusFraction*rFull`（低速）与 `rFull`（高速）之间插值，从而慢速绘制保留锐角、快速绘制才圆滑。iPad 端 Swift 实现（`apps/ipad-native/SutuPad/Canvas/TailFrozenBezierStrokeSmoother.swift` 中的 `LeashSplineStrokeSmoother`）是 TS 的逐行移植，现需同步。

**只改 Swift（apps/ipad-native），不改 TS/Rust。**

## 修改文件清单

1. `apps/ipad-native/SutuPad/Canvas/TailFrozenBezierStrokeSmoother.swift`
2. `apps/ipad-native/SutuPad/Canvas/CanvasController.swift`
3. `apps/ipad-native/SutuPad/Model/BrushSettings.swift`
4. `apps/ipad-native/SutuPadTests/TailFrozenBezierStrokeSmootherTests.swift`

不要改其它文件，不要创建分支。

## 具体改动

### 1. `TailFrozenBezierStrokeSmoother.swift`

#### 1.1 `LeashSplineSmoothingSettings` 新增三个字段（与 TS 完全同名语义）

```swift
struct LeashSplineSmoothingSettings: Equatable {
    // ...现有字段...
    /// Speed (canvas units/sec) below which the leash radius stays at its minimum.
    var speedRadiusLowCanvas: Float
    /// Speed (canvas units/sec) at/above which the leash radius reaches full value.
    var speedRadiusHighCanvas: Float
    /// Fraction of leashRadiusCanvas used as the minimum radius at low speed (0..1).
    var minRadiusFraction: Float
}
```

`fallback` 静态值补充：`speedRadiusLowCanvas: 60, speedRadiusHighCanvas: 700, minRadiusFraction: 0.12`。字段插入位置放在 `leashRadiusCanvas` 之后，保持与 TS 接口顺序一致。注意 `fallback` 是 memberwise init，新字段要按声明顺序传参。

#### 1.2 `stepStageB` 速度自适应半径（严格对齐 TS 实现）

TS 参照（工作区 `leashSpline.ts` 的 `stepStageB`）：

```swift
private func stepStageB(_ sample: SmootherInputSample, settings: LeashSplineSmoothingSettings) {
    let amount = clamp01(settings.motionFilteringAmount)
    guard amount > 0, let currentLeashPoint = leashPoint else {
        leashPoint = sample.position
        leashPressure = sample.pressure
        return
    }

    let fullRadius = max(0, settings.leashRadiusCanvas)
    // Speed-adaptive radius: slow strokes keep corners sharp, fast strokes get full smoothing.
    let low = settings.speedRadiusLowCanvas
    let high = max(settings.speedRadiusHighCanvas, low + 0.000001)
    let t01 = clamp01((smoothedRawSpeed - low) / (high - low))
    let speedT = t01 * t01 * (3 - 2 * t01)
    let minRadius = fullRadius * clamp01(settings.minRadiusFraction)
    let radius = minRadius + (fullRadius - minRadius) * speedT

    let delta = sample.position - currentLeashPoint
    let sampleDistance = simd_length(delta)
    if sampleDistance > radius, sampleDistance > 0.000000001 {
        let t = (sampleDistance - radius) / sampleDistance
        leashPoint = currentLeashPoint + delta * t
        leashPressure = mix(leashPressure, sample.pressure, 0.5)
    }
}
```

`smoothedRawSpeed` 已是类成员（在 `ingestSample` 中维护），单位为 canvas units/sec，直接使用。dwell 逻辑保持不变。

### 2. `CanvasController.swift` — `smoothingSettings(viewSize:)` 补齐新字段

在构造 `LeashSplineSmoothingSettings` 处新增（与 `dwellSpeedThresholdCanvas` 相同的换算方式）：

```swift
speedRadiusLowCanvas: 60 * canvasUnitsPerScreenPoint,
speedRadiusHighCanvas: 700 * canvasUnitsPerScreenPoint,
minRadiusFraction: 0.12,
```

注意 memberwise init 参数顺序需与 struct 字段声明顺序一致。

### 3. `BrushSettings.swift` — 默认值调整

```swift
var strokeStabilizationAmount: Float = 0          // 不变
var strokeMotionFilteringAmount: Float = 0.02     // 原 0.01 → 2%
var strokeMotionFilteringExpression: Float = 0.01 // 原 0.003 → 1%
```

（`strokeSmoothingEnabled` 整体开关已存在，无需改动。）

### 4. 测试 `TailFrozenBezierStrokeSmootherTests.swift`

先阅读现有测试，了解其 settings 构造 helper（若有 baseSettings 类似函数，补齐三个新字段：60/700/0.12）。保持现有测试全部通过（尤其 dwell 保角测试）。

新增两个测试，镜像 TS 侧 `src/strokeLab/leashSpline.test.ts` 中的新测试（可参照其实现）：

1. `testSlowStrokePreservesSharpCornerWithoutDwellPause`：L 形轨迹（(0,0)→(120,0)→(120,120)），每步 0.6px、dt=0.008s（慢速 75px/s），`motionFilteringAmount=1`、`leashRadiusCanvas=20`、`controlSpacingCanvas=9`、其余 baseSettings。断言 finalize 后所有输出点到 L 折线的最大距离 < 3。
2. `testFastStrokeRoundsTheCorner`：同几何，每步 12px（1500px/s）。断言最大偏差 > 慢速情形的 2 倍且 > 4。

辅助函数（点到线段距离、maxDistanceToLShape、adaptiveLShapeSamples）参照 TS 测试翻译成 Swift。

## 验证

- 编译：`xcodebuild build -project apps/ipad-native/SutuPad.xcodeproj -scheme SutuPad -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO`（若 scheme/项目名不同，先 `xcodebuild -list` 确认；也可用 `-destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)'`，以本机可用模拟器为准）。
- 测试：`xcodebuild test -project apps/ipad-native/SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=<可用iPad模拟器>' -only-testing:SutuPadTests/TailFrozenBezierStrokeSmootherTests`。若本机无可用模拟器导致 test 无法跑，至少保证 build 通过，并在结果中明确说明测试未运行的原因。

## 验收标准

1. Swift 三个新字段与 TS 语义一致，`stepStageB` 逻辑与 TS 逐行对应。
2. 默认值：motion filter 0.02、expression 0.01、stabilization 0。
3. 新旧测试全部通过（或 build 通过 + 明确说明模拟器不可用）。
4. 未改清单外文件、未建分支。

## 输出契约

完成后报告：`status`、`summary`、`next_action`、失败时 `retry_command`。
