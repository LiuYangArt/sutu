# iPad 端功耗/发热优化计划（Handoff 文档）

> 日期：2026-07-07
> 目标端：`apps/ipad-native/SutuPad`（Swift + Metal）
> 本文档面向独立 session 的执行者（可以是较低智力的 AI model），所有改动点均给出文件、行为契约与验收标准。**请严格按 Phase 顺序执行，每个 Phase 完成并验证后再进入下一个。禁止自行发挥额外重构。**

## 背景与问题

用户反馈：iPad 上绘画很短时间后设备明显发热。帧率与手感达标，问题是**无用功耗**。经代码调查确认根因（按影响排序）：

1. `SutuMetalCanvasView` 使用 MTKView 默认连续渲染模式 + `preferredFramesPerSecond = 120`，**空闲时也以 120fps 每帧执行"清屏 → 全画布合成 → present"**。
2. `MetalRenderer.compositeTiles()` 每帧遍历所有可见图层的所有 tile 重新合成到 2480×3508 的 composite 纹理，**已收集的 dirty tile 信息未被利用**。
3. 绘制路径每批输入为每个受影响 tile 新建 512×512 temp 纹理、每批新建 sample buffer，用完即弃。
4. 小项：`framebufferOnly = false`；每帧向 SwiftUI 派发 metrics；predicted samples 被映射后又整体丢弃。

## 涉及文件

- `apps/ipad-native/SutuPad/Canvas/SutuMetalCanvasView.swift`
- `apps/ipad-native/SutuPad/Canvas/CanvasController.swift`
- `apps/ipad-native/SutuPad/Canvas/CanvasHostView.swift`
- `apps/ipad-native/SutuPad/Rendering/MetalRenderer.swift`
- `apps/ipad-native/SutuPad/Rendering/MetalTileStore.swift`（只读参考）

## 硬约束（全程适用）

- **不得改动笔刷算法、平滑算法（LeashSplineStrokeSmoother）、shader 中 dab 累积语义**。本计划只删无用功，不改视觉结果。
- 不得引入 GPU→CPU readback。
- 每个 Phase 完成后必须能编译通过并在模拟器/真机运行；真机部署使用 `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh`，不要手写 xcodebuild 流程。
- 提交信息用英文，每个 Phase 一个 commit。

---

## Phase 1：按需渲染（最大收益，必做）

### 目标

空闲（无笔触、无手势、无图层变化）时 GPU 完全不工作；有变化时才 draw。

### 改动 1.1 — `SutuMetalCanvasView.swift` init 中切换渲染模式

在 `init()` 中（当前 26-31 行附近）：

```swift
colorPixelFormat = .bgra8Unorm
framebufferOnly = false          // Phase 4 再改
preferredFramesPerSecond = 120   // 保留，作为按需模式下的重绘上限
isPaused = true                  // 新增
enableSetNeedsDisplay = true     // 新增
isMultipleTouchEnabled = true
```

`isPaused = true` + `enableSetNeedsDisplay = true` 是 MTKView 官方按需模式：内部 display link 停止，只有 `setNeedsDisplay()` 触发 `draw(in:)`。

### 改动 1.2 — 增加统一重绘入口

在 `SutuMetalCanvasView` 中新增：

```swift
func requestRender() {
    setNeedsDisplay()
}
```

### 改动 1.3 — 所有画面变更点调用 `requestRender()`

必须逐一处理以下调用点（都在 `SutuMetalCanvasView.swift`）：

| 位置 | 现状 | 改为 |
| --- | --- | --- |
| `syncLayersIfNeeded`（41-47 行） | 只调 `controller.syncLayers` | 末尾加 `requestRender()` |
| `clearActiveLayerIfNeeded`（49-55 行） | 只调 `controller.clearActiveLayer()` | 末尾加 `requestRender()` |
| `runBenchmarkIfNeeded`（57-64 行） | `metricsHandler?(controller.drawFrame())` | 删除该行，改为 `requestRender()` |
| `undoIfNeeded`（66-73 行） | 同上直接调 `drawFrame()` | 删除该行，改为 `requestRender()` |
| `redoIfNeeded`（75-82 行） | 同上 | 同上 |
| `handlePencil`（147-154 行） | 只调 `controller.draw(...)` | 末尾加 `requestRender()` |
| `touchesEnded` / `touchesCancelled` 中 `controller.endStroke()` 之后 | 无 | 加 `requestRender()` |
| `touchesBegan` 手指分支中 `controller.endStroke()` 之后（103 行） | 无 | 加 `requestRender()` |
| `updateCanvasGesture`（198 行） | 已有 `setNeedsDisplay()` | 保留（等价于 requestRender） |
| `layoutSubviews` / `mtkView(_:drawableSizeWillChange:)` | 只调 resize | 末尾加 `requestRender()` |

**关键点**：undo/redo/benchmark 原来在 draw 回调之外直接调 `controller.drawFrame()`，这在按需模式下会与 MTKView 的 drawable 管理冲突，必须全部改为 `requestRender()`，让绘制统一发生在 `draw(in:)` 里。metrics 由 `draw(in:)`（89 行）里已有的 `metricsHandler?(controller.drawFrame())` 派发，功能不丢失。

### 验收标准（Phase 1）

1. 编译通过，真机部署成功。
2. 空闲时 HUD 的 metrics 不再刷新（因为不再有帧）——这是预期行为，若 HUD 需要显示"idle"可不处理，Phase 4 再统一。
3. 用 Xcode Debug Navigator（或 Instruments Metal System Trace）确认：不触摸屏幕时 GPU 利用率 ≈ 0%，FPS 计数为 0；落笔绘画时恢复正常渲染，笔迹实时跟手无卡顿。
4. 回归检查清单：绘画、双指缩放/平移、undo、redo、清空图层、切换图层、跑 benchmark，每一项操作后画面立即正确更新（若某操作后画面不更新，说明遗漏了 `requestRender()` 调用点）。

---

## Phase 2：跳过无变化的合成（必做）

### 目标

composite 纹理内容只在图层/笔触真正变化时重建；纯缩放/平移手势帧只跑 present pass（缩放平移是在 present pass 里用 uniforms 做的，composite 内容不变）。

### 改动 2.1 — `MetalRenderer.swift` 增加脏标记

```swift
private var compositeNeedsRebuild = true
```

在以下方法中置 `compositeNeedsRebuild = true`：

- `syncLayers(_:activeLayerId:)`
- `clearActiveLayer()`
- `draw(samples:into:brushSettings:)`（私有方法，在成功 `commit()` 后）
- `replaceActiveStrokeTail(...)`（注意：即使新 samples 为空，`strokeTailTileStore.reset()` 也改变了画面，进入该方法即置脏）
- `endStroke(opacity:)`
- `applyHistory(_:useAfterTexture:)`
- `recreateCompositeTexture()` / `clearCompositeTexture()` 被调用的路径已覆盖于上述方法，无需额外处理。

### 改动 2.2 — `drawFrame()` 条件合成

将 `drawFrame()`（337-370 行）中：

```swift
compositeTiles(commandBuffer: commandBuffer, target: texture)
```

改为：

```swift
if compositeNeedsRebuild {
    compositeTiles(commandBuffer: commandBuffer, target: texture)
    compositeNeedsRebuild = false
}
```

### 验收标准（Phase 2）

1. 双指缩放/平移过程中画面正确（内容与 Phase 1 之前一致），且 Instruments 中缩放期间每帧 GPU 时间显著下降（不再有全画布 composite pass）。
2. 绘画、undo/redo、清空、图层切换后画面正确。
3. 特别验证：画一笔松开（endStroke 后 tail 清空）画面不残留 tail；undo 后画面立即回退。

---

## Phase 3：dirty-tile 增量合成（推荐做，风险中等）

### 目标

绘画过程中每次重绘只重新合成受影响的 tile 区域，而不是全部图层全部 tile。A4 画布 2480×3508 约有 35 个 512×512 tile，多图层时全量合成是绘画期间最大的 GPU 开销。

### 设计

`compositeTiles` 目前逻辑（470-486 行）：clear 整张 composite → 按图层顺序画所有 tile。改为两种模式：

- **全量模式**（`compositeNeedsRebuild == true` 且 `pendingCompositeCoords` 为空即"整体脏"）：维持现有逻辑。用于 syncLayers / clearActiveLayer / applyHistory / 首帧。
- **增量模式**：只处理 `pendingCompositeCoords` 中的 tile 坐标。对每个脏坐标：先把该 tile 矩形区域清为背景白，再按图层顺序重画该坐标上每层的 tile（含 active stroke tiles）。

### 改动 3.1 — 状态

```swift
private var pendingCompositeCoords = Set<TileCoord>()   // TileCoord 类型以 MetalTileStore 中定义为准
private var compositeNeedsFullRebuild = true            // 替代 Phase 2 的 compositeNeedsRebuild 语义
```

置脏规则：

- `syncLayers` / `clearActiveLayer` / `applyHistory`（undo/redo 可用 snapshot coords 做增量，但**第一版统一走全量**，简单且频率低）→ `compositeNeedsFullRebuild = true`。
- 私有 `draw(...)` → `pendingCompositeCoords.formUnion(affectedTiles.map(\.coord))`。
- `replaceActiveStrokeTail` → 在 `strokeTailTileStore.reset()` **之前**先取 `strokeTailTileStore.existingTileCoords()` 加入 pending（旧 tail 区域需要擦除重合成），draw 之后新 tail 的 affected coords 由 3.1 的 draw 置脏规则覆盖。
- `endStroke` → `pendingCompositeCoords.formUnion(strokeCoords)`。

### 改动 3.2 — 清除单 tile 区域的 pipeline

新增一个 `tileClearPipeline`：复用 `tileCompositeVertex`（quad 恰好覆盖 tile 矩形，含边缘部分 tile，无需 scissor），fragment 直接返回背景色白色 `float4(1,1,1,1)`，**禁用 blending**。在 `SutuBrush.metal`（或对应 shader 文件）新增：

```metal
fragment float4 tileClearFragment(/* 与 tileCompositeFragment 相同的 stage_in 签名，忽略纹理 */) {
    return float4(1.0, 1.0, 1.0, 1.0);
}
```

Swift 侧仿照 `makeTileCompositePipeline`（600-611 行）创建，`isBlendingEnabled = false`。

### 改动 3.3 — 增量合成实现

在 `MetalRenderer` 新增：

```swift
private func compositeDirtyTiles(commandBuffer: MTLCommandBuffer, target: MTLTexture, coords: Set<TileCoord>) {
    // render pass: loadAction = .load（用 drawDescriptor(texture:)，581-587 行已有）
    // 对每个 coord：
    //   1. 用 tileClearPipeline 画该 tile 的 quad（清为白）
    //   2. 按 layerStore.renderEntries() 顺序，对每个可见层：若该层在此 coord 有 tile，用 tileCompositePipeline encodeTileComposite
    //   3. 若该层是 active layer：对 strokeTileStore / strokeTailTileStore 在此 coord 的 tile 同样 encode（复用 compositeActiveStrokeTiles 的 opacity 逻辑）
}
```

注意 `encodeTileComposite` 需要 tile 的 origin/size；需要在 `MetalTileStore` 上补一个 `tile(forExisting coord:) -> MetalTile?` 只读查询（若已有等价 API 则复用，**不得**用会创建新 tile 的 `tile(forExistingOrNew:)`）。

`drawFrame()` 中：

```swift
if compositeNeedsFullRebuild {
    compositeTiles(commandBuffer: commandBuffer, target: texture)   // 原全量路径，内部 clear 全屏
    compositeNeedsFullRebuild = false
    pendingCompositeCoords.removeAll()
} else if !pendingCompositeCoords.isEmpty {
    compositeDirtyTiles(commandBuffer: commandBuffer, target: texture, coords: pendingCompositeCoords)
    pendingCompositeCoords.removeAll()
}
```

### 验收标准（Phase 3）

1. 多图层（≥3 层，各层有内容）下绘画，画面与全量模式逐像素一致（可临时加开关对比截图，验证后移除开关）。
2. 验证边缘 tile（画布右/下边缘的部分 tile）绘画无缝隙、无重影。
3. 半透明笔刷（opacity < 1）绘画过程中，active stroke 预览与松笔后结果一致（防止 tail 擦除逻辑遗漏）。
4. undo/redo/清空后画面正确（走全量路径）。
5. Instruments：多层画布上绘画时 composite 阶段 GPU 时间相比 Phase 2 明显下降。
6. 若本 Phase 出现难以定位的视觉 bug，允许回退到 Phase 2 状态提交，并在 PR 中说明。

---

## Phase 4：分配复用与小项（必做，低风险）

### 4.1 temp 纹理池

`makeTempTexture`（414-424 行）每 tile 每批新建。改为池化：

```swift
private var tempTexturePool: [MTLTexture] = []
private func acquireTempTexture(width: Int, height: Int) -> MTLTexture? { /* 从池取尺寸匹配的，否则新建 */ }
private func recycleTempTextures(_ textures: [MTLTexture])
```

tile 纹理尺寸只有两类（标准 512×512 与边缘部分尺寸），池按 `width×height` 分桶即可。**回收时机**：temp 纹理在 command buffer 执行期间被 GPU 使用，必须在 `commandBuffer.addCompletedHandler { ... }` 回调里回收（注意 handler 在非主线程执行，用 `Task { @MainActor in ... }` 回主线程回收）。池上限设 16 张，超出直接丢弃。`draw(...)` 与 `commitStrokeTile(...)` 两处调用点都改用池。

### 4.2 sample buffer 复用

`draw(...)` 中 `device.makeBuffer(bytes:...)`（206-212 行）改为：持有一个可增长的复用 buffer（`storageModeShared`），容量不足时按 2 倍扩容重建，足够时 `memcpy` 进 `contents()`。注意同 4.1 的生命周期问题：如果上一批 GPU 还没执行完就复写会出错——最简单的安全做法是持有 **3 个 buffer 轮转**（ring of 3），按批次轮换。

### 4.3 framebufferOnly

先全局搜索 `currentDrawable` 的 texture 是否被读取（blit from / shaderRead / CIImage 截图等）。当前代码没有此类用法，则把 `SutuMetalCanvasView.swift:27` 改为 `framebufferOnly = true`。若未来加截图功能再改回。

### 4.4 metrics 节流

`draw(in:)` 目前每帧派发 metrics 到 SwiftUI（违反 spike 计划 "No per-frame SwiftUI state mutation" 规则）。改为节流：在 `SutuMetalCanvasView` 记录 `lastMetricsDispatchTime`，仅当距上次派发 ≥ 250ms 时调用 `metricsHandler`。`drawFrame()` 照常每帧执行（它是渲染本体），只节流 handler 派发。

### 4.5 predicted samples 提前过滤

`MetalRenderer.draw(...)` 172 行在 GPU 入口过滤 predicted。将过滤前移：`CanvasController` 中构建 samples 时就不要把 predicted 送入持久绘制路径（保留其现有的预览用途——**先确认** predicted samples 当前是否被任何路径实际消费；若确认完全未消费，直接在 `PencilInputController` 层停止映射 predicted touches，删除相关无用计算）。

### 验收标准（Phase 4）

1. 长笔触连续绘画 60 秒无内存增长异常（Xcode Memory Gauge 平稳）。
2. 绘画视觉结果与 Phase 3 一致（4.2 的 ring buffer 若写错会出现笔迹错乱/闪烁，重点回归快速连笔）。
3. 全部回归清单（同 Phase 1 第 4 条）通过。

---

## 最终整体验收

1. **发热主指标**：真机连续绘画 5 分钟 + 静置 5 分钟，Xcode Energy Log / Thermal State 对比优化前后；空闲阶段 GPU 利用率应 ≈ 0%（优化前为持续满帧渲染）。
2. 手感回归：快速连笔、慢速细线、半透明笔刷、缩放下绘画，均无卡顿、断笔、错位。
3. 每个 Phase 独立 commit，最终在 PR 描述中给出：`status` / `summary` / `next_action`，并附 Instruments 前后对比数据（GPU 利用率或帧 GPU 时间）。
4. 按项目规范执行 `code-change-verification` skill（本改动全部在 `apps/ipad-native`，桌面端 `pnpm check:all` 不受影响，但仍需跑通以确认无误伤）。

## 明确不做（Out of Scope）

- 不改 tile 尺寸、画布尺寸、pixel format（已是 bgra8Unorm，无需动）。
- 不做 history 纹理压缩/池化（undo 栈保留纹理是功能需求）。
- 不改输入链路、平滑器、shader 中 dab 混合公式。
- 不引入 `presentsWithTransaction`、`displaySyncEnabled` 等额外调参。
