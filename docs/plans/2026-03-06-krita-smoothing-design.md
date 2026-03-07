# Krita Smoothing 分析与 Sutu 接入方案

## 1. 直接结论

- 你前面的判断是对的：`wacom-device-kit-web` 无法从根本上解决 Apple Web 的折线感，因为它本质上仍然建立在 Pointer Events 之上，不能额外解锁 Safari/macOS Web 更高频的原始笔点。
- 对 `sutu` 来说，下一步最值得做的不是“换 Web 输入 SDK”，而是**补上 Krita 那一层 tool-level stroke smoothing**。
- 从源码看，`sutu` 当前已经对齐了 Krita 的一部分“输入 → 采样 → dab”主链：
  - pressure curve / speed smoothing / paint info 构建
  - 基于距离与时间的 segment sampler
  - segment 内线性 mix
- 但 `sutu` 还**没有**对齐 Krita 在 `KisToolFreehandHelper::paint()` 这一层做的“笔迹几何 smoothing”。这正是 Apple Web 端仍然容易看出棱角的主要原因。

一句话概括：

> `sutu` 现在已经像 Krita 一样会“在已有点之间补点”，但还没有像 Krita 一样“先把路径本身变圆滑，再拿圆滑后的路径去出笔迹”。

---

## 2. 分析范围与关键源码入口

### 2.1 Krita 关键文件

- smoothing 参数定义：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_smoothing_options.h:16`
- smoothing 参数持久化：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_smoothing_options.cpp:11`
- 自由笔工具主逻辑：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:57`
- 自由笔工具接口：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.h:31`
- 采样点构建器：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_painting_information_builder.cpp:121`
- 速度平滑器：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_speed_smoother.cpp:107`
- 稳定器时间采样器：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_stabilized_events_sampler.cpp:37`
- 稳定器 delayed paint helper：`/Users/apple/CodeProjects/krita/libs/ui/tool/KisStabilizerDelayedPaintHelper.cpp:22`
- UI 参数文案与范围：`/Users/apple/CodeProjects/krita/plugins/tools/basictools/kis_tool_brush.cc:210`

### 2.2 Sutu 当前对应文件

- PointerEvent 输入入口：`/Users/apple/CodeProjects/sutu/src/components/Canvas/usePointerHandlers.ts:1026`
- Chromium raw input 分支：`/Users/apple/CodeProjects/sutu/src/components/Canvas/useRawPointerInput.ts:6`
- Pointer sample 归一化：`/Users/apple/CodeProjects/sutu/src/components/Canvas/inputUtils.ts:281`
- Krita parity 的 PaintInfoBuilder：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/paintInfoBuilder.ts:29`
- Krita parity 的 SpeedSmoother：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/speedSmoother.ts:1`
- Krita parity 的 SegmentSampler：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/segmentSampler.ts:27`
- Krita parity 的 PressurePipeline：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/pipeline/kritaPressurePipeline.ts:19`
- 当前 `rawSample -> dabs` 入口：`/Users/apple/CodeProjects/sutu/src/components/Canvas/useBrushRenderer.ts:1272`

---

## 3. Krita 的 smoothing 模式全景

Krita 在自由笔工具里把 smoothing 明确拆成 5 种模式，定义在 `KisSmoothingOptions::SmoothingType`：

- `NO_SMOOTHING`
- `SIMPLE_SMOOTHING`
- `WEIGHTED_SMOOTHING`
- `STABILIZER`
- `PIXEL_PERFECT`

源码位置：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_smoothing_options.h:20`

它们不是同一层次的“小参数差异”，而是**不同的笔迹处理策略**：

1. **None**：完全不平滑，直接上一点连下一点。
2. **Basic**：不改原始点本身，但把点与点之间的几何连接从直线改成 Bezier 段。
3. **Weighted**：先对路径点做高斯加权平滑，再按 Basic 的方式画 Bezier 段。
4. **Stabilizer**：把输入事件放进时间采样器和固定长度队列中，输出一个“落后于手势”的稳定点，再连线。
5. **Pixel Perfect**：为像素画特殊处理，避免对角拐点处出现多余像素。

这也解释了为什么 Krita 的 smoothing 不是单一滑块：

- **Basic / Weighted** 更像“几何平滑”
- **Stabilizer** 更像“延迟换稳定”
- **Pixel Perfect** 更像“像素规则修正”

---

## 4. Krita 的笔迹 smoothing 分阶段拆解

下面的“阶段”不是我主观划分，而是按 Krita 源码里的实际职责分层整理出来的。

### 4.1 阶段 A：输入事件先被包装成 `KisPaintInformation`

入口在 `KisPaintingInformationBuilder::createPaintingInformation()`：

- 文档坐标先被换算成 image 坐标。
- 计算 pressure curve。
- 计算 tilt / rotation / tangentialPressure / perspective。
- 用 `KisSpeedSmoother` 估算绘制速度。
- 最终得到统一的 `KisPaintInformation`。

关键源码：

- `createPaintingInformation()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_painting_information_builder.cpp:121`
- `KisSpeedSmoother::getNextSpeedImpl()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_speed_smoother.cpp:107`

这里要注意一个关键点：

- Krita 的 speed smoother **不是简单拿相邻点的 dt 直接算速度**。
- 它会维护 `distance buffer` 与 `filteredMean(timeDiff)`，再在最近一小段历史里累计距离与平均时间，直到达到最小追踪距离为止。

这使得 speed 这个 sensor 更稳定，也为后面的 smoothing distance 自适应提供基础。

### 4.2 阶段 B：根据速度与缩放，计算“有效平滑半径/采样规模”

入口在 `Private::effectiveSmoothnessDistance()`：

- 如果速度快，取更接近 `smoothnessDistanceMin`
- 如果速度慢，取更接近 `smoothnessDistanceMax`
- 是否受 zoom 影响，取决于 `useScalableDistance`
- 对 Stabilizer 来说，这个值不再代表几何距离，而近似代表“sample count”

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:445`

这一步非常重要，因为 Krita 不是拿一个固定 smoothing radius 去处理所有笔画，而是：

- 快速大笔挥动：缩小平滑距离，降低跟手延迟
- 慢速精修：放大平滑距离，追求更稳的路径

### 4.3 阶段 C：根据 smoothing mode 进入不同分支

真正的 dispatch 发生在 `KisToolFreehandHelper::paint()`：

- Weighted：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:499`
- Simple / Weighted 共用 Bezier 输出：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:592`
- None：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:623`
- Pixel Perfect：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:627`
- Stabilizer 入队：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:665`

也就是说，**Krita 的 smoothing 主要不在 input builder，也不在 brush engine 内部，而在 freehand tool helper 的中间层。**

这与 `sutu` 当前情况高度对应：

- 你们已经有 input builder / speed smoother / segment sampler
- 但 `usePointerHandlers` 或 `useBrushRenderer` 之间还缺一个 “tool-level smoothing helper”

### 4.4 阶段 D：输出 primitive，不同模式走不同 primitive

Krita 最终不是直接“渲染一个路径对象”，而是把处理后的结果转成绘制 primitive：

- `paintAt()`
- `paintLine()`
- `paintBezierCurve()`

关键源码：

- `paintLine()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:994`
- `paintBezierCurve()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:1004`

这也是 Krita smoothing 可以独立于具体 paintop 生效的原因：

- 它先把轨迹改好
- 再把改好的轨迹交给底层 brush primitive

### 4.5 阶段 E：收尾 / stroke end 不是简单“停掉就完事”

Krita 对收尾也有专门逻辑：

- 普通 smoothing：`finishStroke()` 会补最后一个 Bezier 段
- Stabilizer：`stabilizerEnd()` 会先 drain pending events，再根据 `finishStabilizedCurve` 决定是否补 finish line
- 如果启用了 delayed paint helper，还要把延迟队列里的 segment 全部吐完

关键源码：

- `finishStroke()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:929`
- `stabilizerEnd()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:892`

这一步对视觉手感非常关键，因为“棱角感”很多时候不是 move 阶段的问题，而是：

- 起笔第一段太硬
- 收尾最后一段突然断掉
- stabilizer 在 mouse/pointerup 时没有平滑收束

---

## 5. 每种 smoothing 模式到底怎么工作

## 5.1 None：直接连线

这是最简单的模式：

- 当前点 `info`
- 上一个点 `previousPaintInformation`
- 直接 `paintLine(previous, info)`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:623`

特点：

- 延迟最低
- 最容易出现折线感
- 适合非常原始、完全不干预的手感

## 5.2 Basic：不改点，改“点与点之间怎么连”

Basic 模式没有像 Weighted 那样先动历史点坐标，而是：

- 维护 `olderPaintInformation`
- 维护 `previousPaintInformation`
- 用前后时间差推导切线 `previousTangent / newTangent`
- 两条切线交会/裁剪后生成控制点
- 输出一段 Bezier 曲线

关键源码：

- Bezier 段构建：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:355`
- Basic / Weighted 共用输出：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:592`

它解决的不是“噪声”，而是“线段连接方式太硬”。

所以如果 Apple Web 端的问题是：

- 输入点不够密
- 邻点仍然能反映大致轨迹
- 但直接连出来有折角

那么 **Basic smoothing 就已经能带来明显改善**。

## 5.3 Weighted：先做高斯平滑，再走 Basic 的 Bezier 输出

Weighted 是 Krita 更接近“传统画线 smoothing”的模式。

它做了两步：

### 第一步：累计历史与距离

- 把新点 append 进 `history`
- 计算它与上一个历史点之间的距离
- append 到 `distanceHistory`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:503`

### 第二步：按高斯权重回看历史

- `sigma = effectiveSmoothnessDistance / 3`
- 从最新点往回累加距离
- 用 `exp(-(distanceSum^2)/(2*sigma^2))` 算权重
- 对 `x / y` 做加权平均
- 如果启用 `smoothPressure`，对 pressure 也做同样的加权平均

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:522`

### 第三步：尾部攻击性（Stroke Ending / tail aggressiveness）

Weighted 还不是简单的高斯平滑。它额外看 pressure gradient：

- 如果 pressure 在往上走
- 会按 `tailAggressiveness` 对 distance 做放大
- 本质上是让尾部响应更“积极”或更“利落”

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:541`

### 第四步：把平滑后的点写回最后一个 history 点

如果平滑结果有效：

- `info.setPos(QPointF(x, y))`
- 可选 `info.setPressure(pressure)`
- `history.last() = info`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:582`

然后它再像 Basic 一样走 Bezier 输出。

所以 Weighted 的本质是：

> **先把 noisy/raw 点云变成更稳定的中心线，再把中心线用 Bezier 连接输出。**

这也是最适合 Apple Web PointerEvent 折线问题的 Krita 模式。

## 5.4 Stabilizer：时间采样 + 固定队列均值 + 可选延迟绘制

Stabilizer 是 Krita 最“重”的 smoothing 模式，也是体验上最不像 raw input 的模式。

它的思路不是“让每次 pointermove 更圆”，而是：

- 先故意攒一小段历史
- 再按固定节拍采样
- 再对一个固定长度队列做均值
- 最后把输出点画出来

### 5.4.1 起笔时先初始化 sample deque

`stabilizerStart()` 做的事：

- 取 `effectiveSmoothnessDistance(speed)`
- 四舍五入成 `sampleSize`
- 至少为 3
- 用 first point 把 `stabilizerDeque` 填满
- 启动 poll timer
- 可选启动 delayed paint helper
- 把第一点放入 `stabilizedSampler`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:754`

### 5.4.2 move 阶段先入 `stabilizedSampler`

在 `paint()` 里，Stabilizer 模式不会立即画：

- 只把 `info` 放进 `stabilizedSampler`
- 如果 delayed paint helper 正在运行，则顺便尝试 `paintSome()`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:665`

### 5.4.3 `KisStabilizedEventsSampler` 负责“按时间切片拿样本”

这个类的职责非常清晰：

- 原始输入先进 `realEvents`
- `range()` 根据 `lastPaintTime.restart()` 算本轮 elapsed
- 再除以 `sampleTime` 得到本轮要产出多少个 sample slot
- iterator 根据 `alpha = realEvents.size() / elapsed` 从 `realEvents` 中映射出离散采样点

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_stabilized_events_sampler.cpp:75`

它不是几何平滑器，而是一个**时间均匀采样器**。

### 5.4.4 `getStabilizedPaintInfo()` 对 deque 做统一平均

采样点出来之后，Krita 再拿一个固定长度的 `stabilizerDeque` 做 averaging：

- 默认先复制 lastPaintInfo 生成 result
- 然后遍历 deque 剩余元素
- 每次按 `k = (i - 1) / i` 做 uniform averaging
- 如果 `stabilizeSensors=true`，混合位置 + 传感器
- 否则只混合位置

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:782`

这意味着 Stabilizer 的“稳”来自两层：

- 时间上的匀速采样
- 空间上的固定窗口平均

### 5.4.5 Delay Distance：进入半径前不允许真正画线

`stabilizerPollAndPaint()` 里有一层重要 gate：

- 如果启用 `useDelayDistance`
- 取 `R = delayDistance / effectiveZoom`
- 计算当前 sampledInfo 与上一个已绘制点的距离
- 若距离没有大于 R：
  - airbrush 模式下把位置钉在 previousPaintInformation
  - 否则 `canPaint = false`

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:842`

这一步的用户感受就是：

- 笔尖前面有一个“拉绳”
- 手先动，墨迹稍后追上
- 但因此换来更稳的线

### 5.4.6 Delayed Paint Helper：把“稳定点”再按固定节拍放出来

如果设置里打开 delayed paint：

- `KisStabilizerDelayedPaintHelper::start()` 启一个固定 20ms timer
- `update()` 把新平滑点带时间戳塞进队列
- `paintSome()` 每次只吐出“当前时间以前”的 segment
- `end()` 收尾时把剩余 segment 全吐完

关键源码：

- `start()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/KisStabilizerDelayedPaintHelper.cpp:22`
- `update()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/KisStabilizerDelayedPaintHelper.cpp:34`
- `paintSome()`：`/Users/apple/CodeProjects/krita/libs/ui/tool/KisStabilizerDelayedPaintHelper.cpp:45`

这是 Krita stabilizer 手感“又稳又慢半拍”的核心来源之一。

### 5.4.7 end 阶段的 finish line

如果启用 `finishStabilizedCurve`：

- 先 poll 一遍已有 pending event
- 再 `addFinishingEvent(stabilizerDeque.size())`
- 再 poll 一遍，把尾巴补齐

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:897`

对应的 sampler 行为在：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_stabilized_events_sampler.cpp:56`

这能显著减少“停笔后尾巴断裂”的观感。

## 5.5 Pixel Perfect：不是平滑曲线，而是拐角像素规整

Pixel Perfect 的逻辑完全不同：

- 维护 `lastDrawnPixel`
- 维护 `waitingPixel`
- 如果当前点离上一个已绘点太远，先把 waitingPixel 补出去
- 如果仍在同轴方向上，就继续画 waitingPixel
- 如果转角了，就只更新 waitingPixel，不立即画，借此跳过那个角点

关键源码：`/Users/apple/CodeProjects/krita/libs/ui/tool/kis_tool_freehand_helper.cpp:627`

它针对的是像素风笔刷的“拐角鼓包”，并不适合直接拿来解决普通圆笔在 Apple Web 上的折线问题。

---

## 6. Krita 的“每个阶段”流程图

## 6.1 总流程

```mermaid
flowchart TD
    A[Pointer Event / Tablet Event] --> B[PaintingInformationBuilder]
    B --> B1[pressure curve]
    B --> B2[speed smoother]
    B --> B3[tilt / rotation / perspective]
    B --> C[KisPaintInformation]
    C --> D{Smoothing Type}

    D -->|None| E1[paintLine prev -> current]
    D -->|Basic| E2[compute tangents]
    D -->|Weighted| E3[history + distanceHistory]
    D -->|Stabilizer| E4[stabilizedSampler + deque + timer]
    D -->|Pixel Perfect| E5[lastDrawnPixel / waitingPixel]

    E2 --> F2[paintBezierSegment]
    E3 --> G3[gaussian weighted position / pressure]
    G3 --> F2
    E4 --> G4[uniform averaging stabilized point]
    G4 --> H4[paintLine previous -> stabilized]
    E5 --> H5[skip corner pixel / emit waiting pixel]

    E1 --> Z[Brush Primitive Jobs]
    F2 --> Z
    H4 --> Z
    H5 --> Z

    Z --> Y[Stroke End / Tail Flush]
```

## 6.2 Basic / Weighted 的 move 阶段

```mermaid
flowchart LR
    A[New PaintInfo] --> B{Weighted?}
    B -->|No| C[Use original point]
    B -->|Yes| D[Append history + distanceHistory]
    D --> E[Compute sigma from effectiveSmoothnessDistance / 3]
    E --> F[Gaussian-weight average x/y]
    F --> G{Smooth Pressure?}
    G -->|Yes| H[Gaussian-weight average pressure]
    G -->|No| I[Keep raw pressure]
    H --> J[Write smoothed point back]
    I --> J
    C --> K[Compute tangents]
    J --> K
    K --> L{Tangents valid?}
    L -->|No| M[paintLine]
    L -->|Yes| N[paintBezierSegment]
```

## 6.3 Stabilizer 的完整阶段

```mermaid
flowchart TD
    A[Stroke Down] --> B[stabilizerStart]
    B --> B1[effectiveSmoothnessDistance -> sampleSize]
    B --> B2[fill deque with first point]
    B --> B3[start poll timer]
    B --> B4[optional delayed paint helper]

    C[Pointer Move] --> D[addEvent to stabilizedSampler]
    D --> E[poll timer fires]
    E --> F[sampler.range by elapsed / sampleTime]
    F --> G[for each sampled info]
    G --> H{useDelayDistance?}
    H -->|No| I[getStabilizedPaintInfo]
    H -->|Yes| J{distance > R?}
    J -->|No| K[block paint / keep previous]
    J -->|Yes| I
    I --> L{delayed paint enabled?}
    L -->|No| M[paintLine prev -> stabilized]
    L -->|Yes| N[enqueue delayed segments]
    N --> O[paintSome by fixed timer]

    P[Pointer Up] --> Q[stabilizerEnd]
    Q --> R{finishStabilizedCurve?}
    R -->|Yes| S[poll pending events]
    S --> T[addFinishingEvent]
    T --> U[poll again]
    R -->|No| V[stop timers]
    U --> V
```

## 6.4 阶段-状态视角（更适合 Sutu 接入）

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Seeded: pointerdown
    Seeded --> Active: first movable sample
    Active --> Active: pointermove
    Active --> TailFlush: pointerup / cancel
    TailFlush --> Idle: finalize emitted

    state Seeded {
        [*] --> InitBuilder
        InitBuilder --> InitModeState
        InitModeState --> WaitForEnoughContext
    }

    state Active {
        [*] --> BuildPaintInfo
        BuildPaintInfo --> ModeDispatch
        ModeDispatch --> BasicWeightedPath
        ModeDispatch --> StabilizerPath
        ModeDispatch --> PixelPath
        BasicWeightedPath --> EmitSegments
        StabilizerPath --> EmitSegments
        PixelPath --> EmitSegments
    }

    state TailFlush {
        [*] --> FlushModeTail
        FlushModeTail --> EmitTerminal
        EmitTerminal --> [*]
    }
```

---

## 7. 对照 Sutu：哪些已经像 Krita，哪些还没有

## 7.1 已对齐的部分

### 已有 1：PaintInfoBuilder / speed smoother

`sutu` 已经有对应 Krita 的输入构建器：

- `PaintInfoBuilder`：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/paintInfoBuilder.ts:29`
- `KritaSpeedSmoother`：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/speedSmoother.ts:1`

对应关系：

- Krita `KisPaintingInformationBuilder`
- Krita `KisSpeedSmoother`

### 已有 2：按距离 / 时间的 dab 采样

`sutu` 已经有：

- `KritaSegmentSampler`：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/core/segmentSampler.ts:27`
- `KritaPressurePipeline`：`/Users/apple/CodeProjects/sutu/src/engine/kritaParityInput/pipeline/kritaPressurePipeline.ts:19`

这部分已经很好地对齐了 Krita “segment 内按 spacing / timed interval 产出 dab”的主链。

### 已有 3：PointerEvent 侧 coalesced 输入

`sutu` 的 Apple Web / PointerEvent 路径已经会吃：

- `getCoalescedEvents()`：`/Users/apple/CodeProjects/sutu/src/components/Canvas/usePointerHandlers.ts:1026`

所以问题不在“完全没做事件加密”，而在“加密的是直线段，不是圆滑轨迹”。

## 7.2 缺失的部分

### 缺 1：tool-level 几何 smoothing helper

Krita 的 Weighted / Basic / Stabilizer 都挂在：

- `KisToolFreehandHelper::paint()`

而 `sutu` 当前 `useBrushRenderer` 基本是：

- 接收 rawSample
- 直接 `primaryPipeline.processSample(rawSample)`
- 立刻把 `paint_infos` 转成 dabs

关键位置：`/Users/apple/CodeProjects/sutu/src/components/Canvas/useBrushRenderer.ts:1285`

这意味着 `sutu` 目前缺的是：

- **在 rawSample 进入 dab sampler 之前，先做 Krita 风格的路径平滑层**

### 缺 2：Weighted 的 history + gaussian smoothing

现在 `sutu` 没有一层与 Krita `history + distanceHistory + sigma` 对应的路径平滑器。

### 缺 3：Basic 的 Bezier segment 输出层

现在 `sutu` 更像“把线段补成更密的 dabs”，而不是“先把点序列提升成 Bezier 曲线，再按曲线出 dabs”。

### 缺 4：Stabilizer 的 queue/timer/delay distance 机制

当前 `sutu` 没有对应 Krita 这三件套：

- `stabilizedSampler`
- `stabilizerDeque`
- `delayedPaintHelper`

### 缺 5：stroke end tail flush 的模式化收尾

`sutu` 当前有 pipeline finalize，但还没有“按 smoothing mode 做专门尾部收束”的 helper 层。

---

## 8. 面向 Sutu 的 Krita Smoothing 方案

## 8.1 设计目标

本方案的目标不是把 Krita 的整套自由笔 helper 原样搬进来，而是：

1. 复用你们已经完成的 Krita parity 输入主链。
2. 在它前面补一个 **tool-level smoothing session**。
3. 第一阶段优先解决 Apple Web PointerEvent 折线感。
4. 不影响 WinTab / MacNative 主链，不改 GPU-first 渲染架构。

## 8.2 推荐接入层级

推荐把新层放在：

- `usePointerHandlers` 已产出 `QueuedPoint`
- `useBrushRenderer.processBrushPoint(...)` 之前

或者更准确地说：

- `raw input sample -> ToolSmoothingSession -> smoothed sample stream -> KritaPressurePipeline -> dabs`

而不是：

- `raw input -> KritaPressurePipeline -> 事后再试图平滑 dabs`

原因：

- Krita smoothing 平滑的是“路径”和“部分传感器”，不是最终 dab 结果。
- 事后平滑 dabs 会破坏 spacing / opacity / buildup 语义。

## 8.3 推荐模块拆分

建议新增一个共享前端模块，例如：

- `src/engine/kritaParityInput/toolSmoothing/`

建议最小拆分：

- `types.ts`
- `ToolSmoothingSession.ts`
- `basicSmoothing.ts`
- `weightedSmoothing.ts`
- `stabilizerSmoothing.ts`
- `pixelPerfectSmoothing.ts`（后置，可选）

## 8.4 建议的数据结构

```ts
type ToolSmoothingMode = 'none' | 'basic' | 'weighted' | 'stabilizer' | 'pixel_perfect';

interface ToolSmoothingConfig {
  mode: ToolSmoothingMode;
  smoothnessDistanceMin: number;
  smoothnessDistanceMax: number;
  tailAggressiveness: number;
  smoothPressure: boolean;
  useScalableDistance: boolean;
  delayDistance: number;
  useDelayDistance: boolean;
  finishStabilizedCurve: boolean;
  stabilizeSensors: boolean;
}

interface SmoothedSample {
  x_px: number;
  y_px: number;
  pressure_01: number;
  tilt_x_deg: number;
  tilt_y_deg: number;
  rotation_deg: number;
  host_time_us: number;
  device_time_us: number;
  phase: 'down' | 'move' | 'up';
  source: 'wintab' | 'macnative' | 'pointerevent';
}
```

## 8.5 第一阶段建议：先接 `basic`

这是当前最推荐的切入顺序。结合你的实测反馈，Krita 的 Basic 模式已经足够明显地改善折角，而且引入成本最低、验证最直接。

### 原因

- Apple Web 当前最明显的问题是折线感，Basic 模式正好针对“折角连接方式太硬”这个问题。
- 你已经实测确认 Krita 的 Basic 模式效果满意，这意味着我们可以优先复刻最小闭环，而不是一开始就上更重的 Weighted / Stabilizer。
- Basic 只需要补“切线 + Bezier segment 重建 + 曲线采样”这一层，不需要引入 history 高斯权重、timer 或延迟队列。
- 更容易与现有 `useBrushRenderer` 的无阻塞 GPU 渲染兼容，也更适合作为 Apple Web PointerEvent 的第一阶段方案。

### 第一阶段具体策略

- `none`：保留当前行为
- `basic`：优先实现，作为第一阶段默认目标
- `weighted`：延后到第二阶段，在 Basic 稳定后再补 history 高斯平滑
- `stabilizer`：暂不实现
- `pixel_perfect`：暂不实现

### 建议作用范围

优先只对以下条件启用：

- `source === 'pointerevent'`
- `platform === apple web`
- `tool === brush | eraser`

WinTab / MacNative 先完全不动，避免混入新的体验变量。

## 8.6 第二阶段再接 Stabilizer

等第一阶段验证完成后，再考虑接 Krita stabilizer。

因为它不是简单算法搬运，而是要补三层机制：

- 时间采样器
- 固定队列平均
- delayed paint / finish line

对 `sutu` 来说，Stabilizer 最大风险不是算法，而是：

- 会不会跟当前实时 GPU 预览节奏打架
- 会不会让用户觉得“笔尖和墨迹分离得太明显”

## 8.7 Pixel Perfect 不建议作为本轮目标

理由很明确：

- 你的问题是 Apple Web 圆笔/常规笔刷有棱角
- Pixel Perfect 主要解决像素笔的角点冗余
- 它不是这次问题的主线

---

## 9. Sutu 版本的“按阶段处理”建议

## 9.1 Down 阶段

建议行为：

1. 创建 `ToolSmoothingSession`
2. 初始化 `PaintInfoBuilder` / speed state
3. 记录首个 raw sample
4. `basic` 模式下不急于立刻大规模出点，只产出必要 seed
5. 若未来扩展到 weighted / stabilizer，再在这里补 history 或 deque / timer state

关键目标：

- 避免起笔第一段太硬
- 但也不要为了平滑把第一笔压得过慢

## 9.2 Move 阶段

建议行为：

1. raw sample 先进 smoothing session
2. session 内先更新速度估计
3. 根据当前 speed + zoom 计算 effective smoothness distance
4. 按 mode 分支：
   - `none`：直接透传
   - `basic`：更新切线并输出 Bezier 采样点
   - `weighted`：第二阶段再接，先 history 高斯平滑，再走 Bezier
   - `stabilizer`：后续阶段再接，采样器/队列先累计，再按 timer 输出
5. 将平滑后 sample stream 喂给现有 `KritaPressurePipeline`
6. pipeline 再按 spacing / time interval 出 dabs

注意：

- **几何 smoothing 在前**
- **dab sampler 在后**

## 9.3 Up 阶段

建议行为：

1. flush 剩余 smoothing context
2. `basic`：补最后一段 tail curve
3. `weighted/stabilizer`：后续模式接入后，再分别补对应 tail flush / finish line
4. 将 flush 出来的 sample stream 全部喂给 `KritaPressurePipeline`
5. 最后调用现有 renderer finalize

如果不做这一步，视觉上最常见的问题是：

- 停笔时最后一小段突然折掉
- 起止粗细已经对了，但尾巴很硬

---

## 10. Mermaid：Sutu 推荐接入图

```mermaid
flowchart TD
    A[PointerEvent / Native Input] --> B[UnifiedSessionRouterV3]
    B --> C[QueuedPoint]
    C --> D{Tool Smoothing Mode}

    D -->|none| E1[pass-through]
    D -->|basic| E2[Bezier segment builder]
    D -->|weighted| E3[history gaussian smoother]
    E3 --> E2
    D -->|stabilizer| E4[time sampler + deque + delay gate]

    E1 --> F[Smoothed Sample Stream]
    E2 --> F
    E4 --> F

    F --> G[KritaPressurePipeline]
    G --> G1[PaintInfoBuilder]
    G --> G2[SegmentSampler]
    G --> G3[mixPaintInfo]
    G --> H[Dab Stream]
    H --> I[GPU Brush Renderer]
```

---

## 11. 我对落地顺序的建议

## 方案 A（推荐）：先做 `basic`，兼容 Apple Web PointerEvent

### 效果

- 最直接解决你当前实测里最明显的折角问题
- 几何改善明显，但不会像 Stabilizer 那样引入明显拖尾或延迟感
- 与你在 Krita 中验证过的体验最一致

### 范围

- 只改前端 TS
- 只影响 `pointerevent`
- 只动 tool-level smoothing，不动现有 dab pipeline

### 适合现在的原因

- 你已经确认 Krita Basic 模式效果足够好，说明它是最稳妥的对标目标
- 它正好补上 `sutu` 当前最缺的 Bezier 几何平滑层
- 它比 Weighted 和 Stabilizer 更容易快速验证、调参和回归

## 方案 B：Basic + Weighted 两阶段落地

### 效果

- 第一阶段先把折角问题打掉
- 第二阶段再提供更强的平滑能力与参数化空间

### 代价

- 需要提前设计好“曲线输出 → sample stream”的公共接口
- 但整体仍比直接上 Stabilizer 风险小

## 方案 C：直接上 Stabilizer

### 效果

- 最稳
- 最接近 Krita 稳定器体验

### 代价

- 状态机最复杂
- 最容易引入可感知延迟
- 不适合作为 Apple Web 折线问题的第一刀

我的建议非常明确：

> **先做方案 A：第一期只实现 Krita Basic smoothing。**

也就是：

- 代码结构直接按 Krita 模式拆出来，但第一轮只落 `basic`
- `weighted` 作为第二阶段增强项预留接口
- `stabilizer` 的接口先留出来，但实现放更后面

---

## 12. 验证建议

## 12.1 视觉验证

重点看这三类笔画：

1. **大半径圆弧**：看是否从折多边形变成连续圆弧
2. **S 型回环**：看拐点是否圆顺、是否过度拖泥带水
3. **快速甩尾**：看尾巴是否既平顺又不拖尾过长

## 12.2 行为验证

建议做 3 组对比：

- `none` vs `basic`
- `basic` vs `weighted`
- Apple Web `pointerevent` vs mac/native 路径

## 12.3 手动测试步骤

1. 在 Apple Web 端选择同一支普通圆笔。
2. 分别在 `none / basic` 下画三次大圆和三次快速回环。
3. 观察：
   - 边缘是否仍有明显折角
   - 起笔是否变钝
   - 尾巴是否被过度拉长
4. 预期结果：
   - `basic` 比 `none` 明显更圆
   - 起笔与收尾不应出现明显额外拖延

---

## 13. 最终建议

如果目标是“尽快把苹果网页端的棱角问题打掉”，最佳路线是：

1. **保留当前 Krita parity 输入 / dab 主链不动**
2. **新增一层 Krita 风格的 tool-level smoothing session**
3. **第一阶段只实现 Krita Basic smoothing**
4. **默认仅对 Apple Web PointerEvent 启用 Basic**
5. **Weighted 与 Stabilizer 放到后续阶段**

这样做的好处是：

- 顺着你们现有 Krita parity 架构演进
- 不会推翻当前 GPU-first 主链
- 能最直接解决当前用户可见问题

如果后续要继续实现，我建议下一步直接进入：

- `Sutu Basic Smoothing` 的详细实现设计
- 明确新模块文件拆分
- 明确 `usePointerHandlers` / `useBrushRenderer` 的接入点
- 明确需要补的单测与手测清单
