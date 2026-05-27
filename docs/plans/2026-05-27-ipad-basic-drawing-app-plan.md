# iPad Basic Drawing App Plan

**Date**: 2026-05-27  
**Status**: Draft for review  
**Scope**: 从当前 iPad native spike 推进到“基础可用绘图 app”。  
**Baseline**: `docs/plans/2026-05-25-ipad-native-performance-spike-plan.md` 已确认 Phase 1 真机 spike 通过。

## 1. Goal

做出一个基础可用的 iPad 绘图 app，而不是只验证渲染 spike。

目标用户应能完成这条最小工作流：

1. 打开 app 后看到稳定画布和基础工具 UI。
2. 使用 Apple Pencil 以圆头笔刷绘制。
3. 通过压感控制 `size / opacity / flow`。
4. 调整笔刷大小、颜色、透明度、流量等基础参数。
5. 创建、切换、隐藏、删除、调整透明度、清空基础图层。
6. 做最小撤销/重做，至少覆盖绘制与图层清空。
7. 导出一张 PNG，确认作品可离开 app。

## 2. Non-goals

本计划不做以下事项，避免把基础 app 阶段拖成完整产品重写：

1. 不接完整 ABR 导入与 Photoshop 笔刷兼容。
2. 不做 PSD/ORA/.sutu 完整项目保存加载。
3. 不做高级图层混合模式，只保留 `normal` 与图层 opacity。
4. 不做选区、变形、文字、渐变、AI、Blender Bridge。
5. 不追求与桌面 React UI 完全一致。
6. 不让实时绘画路径调用 Rust、WebView、JSON、base64 或 Tauri-like bridge。

## 3. Hard Boundaries

实时链路继续保持原生闭环：

```text
Apple Pencil -> UIKit touch/coalesced/predicted samples -> native stroke session -> Metal brush/layer renderer -> present
```

约束：

1. SwiftUI 只承载低频 UI，不承载每个 Pencil sample 的状态更新。
2. 绘画阶段不做 GPU readback。
3. Metal 资源复用，不在每个 sample 上重复创建 pipeline / texture / buffer。
4. 图层与 tile 状态必须可被机器读取：HUD、日志或 debug dump 至少覆盖 active layer、dirty tiles、frame time、stroke sample count。
5. 任何 catch 必须补上下文后继续抛出，禁止 silent fallback 隐藏渲染或输入问题。
6. 修改 `apps/ipad-native/**` 后，真机验证优先用 `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh`。

## 4. Product Definition

### 4.1 Canvas

1. 默认 A4 portrait logical canvas：`2480 x 3508`。
2. 支持 pan / zoom / reset view。
3. 支持 clear active layer。
4. 显示画布边界、透明背景棋盘格或白色 paper background。
5. UI 不遮挡主要绘画区域，横屏下优先保持画布居中。

### 4.2 Brush

基础笔刷只做圆头，但参数要真实可用：

1. `size`：基础直径。
2. `opacity`：单个 dab 或 stroke 的 alpha 上限。
3. `flow`：连续叠加速度与单位距离沉积强度。
4. `hardness`：可作为 Phase 4 可选项，若影响范围过大可先固定。
5. `color`：至少支持 HSV 或 color picker 的基础选色。
6. `pressureSizeEnabled`：压感影响 size。
7. `pressureOpacityEnabled`：压感影响 opacity。
8. `pressureFlowEnabled`：压感影响 flow。
9. 低压起笔不能明显漏笔。
10. 快速斜线、圆圈、短促轻点不能断裂。

### 4.3 Layers

基础图层功能定义为：

1. 新建 raster layer。
2. 删除 layer，但至少保留一个可绘制 layer。
3. 选择 active layer。
4. 调整 layer opacity。
5. 切换 layer visibility。
6. 清空 active layer。
7. 图层顺序上移/下移。
8. 合成显示遵循从底到顶的 normal alpha composite。
9. 绘制只写入 active visible unlocked layer。

可延后：

1. layer lock。
2. clipping mask。
3. blend modes。
4. group layers。
5. layer thumbnail 高质量异步刷新。

### 4.4 UI

基础 UI 包含：

1. 顶部栏：document name placeholder、undo、redo、export PNG、debug HUD toggle。
2. 左侧或浮动工具栏：brush、eraser（可选 Phase 4）、pan。
3. Brush panel：size、opacity、flow、pressure toggles、color。
4. Layer panel：layer list、active selection、add、delete、visibility、opacity、move up/down、clear。
5. HUD：frame time、average frame time、sample count、predicted sample count、active layer、dirty tile count。

UI 原则：

1. SwiftUI 状态只更新低频控制，不绑定高频绘制样本。
2. 图标优先使用 SF Symbols。
3. 数值控制使用 slider + stepper 或 compact numeric label。
4. 所有用户可见文案后续需要进入共享 i18n key；本阶段若先硬编码，必须登记为 Phase 6 清理项。

### 4.5 Export

基础 app 阶段只要求 PNG 导出：

1. 导出当前 composite 结果为 PNG。
2. 支持 iOS share sheet 或保存到 Files。
3. 导出可以做显式 GPU readback，因为它不在实时绘画路径。
4. 导出失败必须显示可理解错误，并保留日志上下文。

## 5. Architecture Target

建议把当前 spike 代码演进为以下边界：

```text
apps/ipad-native/SutuPad
  App/
    SutuPadApp.swift
    RootView.swift
  Model/
    AppState.swift
    BrushSettings.swift
    LayerModel.swift
    DocumentModel.swift
  UI/
    TopBar.swift
    ToolPalette.swift
    BrushControlPanel.swift
    LayerPanel.swift
    DebugHudView.swift
  Canvas/
    CanvasHostView.swift
    SutuMetalCanvasView.swift
    PencilInputController.swift
    CanvasController.swift
    StrokeSession.swift
  Rendering/
    MetalRenderer.swift
    MetalTileStore.swift
    MetalLayerStore.swift
    MetalBrushPipeline.swift
    MetalCompositePipeline.swift
    Shaders/SutuBrush.metal
    Shaders/SutuComposite.metal
  History/
    UndoStack.swift
    LayerDelta.swift
  Export/
    PngExporter.swift
```

边界说明：

1. `CanvasController` 只负责输入会话、画布坐标、brush dab 生成与 renderer 调度。
2. `MetalRenderer` 不继续无限膨胀，brush / composite / tile / layer 需要拆成独立模块。
3. `MetalLayerStore` 管 layer list 与 active layer GPU 资源。
4. `MetalTileStore` 管 tile texture、dirty set、clear、resize。
5. `UndoStack` 先只记录 tile delta，不做 full-canvas snapshot。
6. `AppState` 只承载低频 UI 状态，不成为绘画热路径的数据总线。

## 6. Milestones

### Phase 2A: Tile-native renderer foundation

目标：替换 single full-canvas texture，为图层、撤销、导出建立正确底座。

任务：

1. 定义 `TileCoord`、`TileRect`、tile size，建议先使用 `512 x 512`。
2. 新增 `MetalTileStore`，管理 tile texture 创建、clear、dirty set。
3. 将 dab bounds 映射到 affected tile range。
4. brush pass 对 affected tiles 绘制，处理 tile-local 坐标转换。
5. present/composite pass 能把 tile grid 显示为连续画布。
6. HUD 增加 dirty tile count、affected rect、tile draw count。

验收：

1. 真机上慢线、快线、圆圈、低压起笔连续。
2. tile 边界无错位、断裂、重复加深。
3. clear 后画布完全干净。
4. `deploy_sutupad.sh` build/install/launch 通过。
5. 手测记录写入本计划或 `docs/postmortem/`。

### Phase 2B: Brush parameter model

目标：圆头压感笔刷达到基础可用，而不是只有 size demo。

任务：

1. 新增 `BrushSettings`，字段覆盖 `size / opacity / flow / color / pressure toggles`。
2. 把 pressure 映射拆成纯函数，避免散落在 controller 与 shader 参数中。
3. shader 支持 opacity 与 flow 的稳定叠加语义。
4. Brush panel 接入 size、opacity、flow、pressure toggles、color。
5. HUD 显示 last pressure、effective size、effective opacity、effective flow。
6. 增加固定输入 replay 或 debug stroke fixture，用于比较不同参数输出是否变化合理。

验收：

1. 关闭压感时，size/opacity/flow 保持常量。
2. 开启压感时，轻压与重压有可见且连续的 size/opacity/flow 差异。
3. 快速笔触不因 flow 叠加出现明显断裂或异常爆黑。
4. 低压起笔不丢。

### Phase 3A: Layer store and normal composite

目标：支持基础 raster layer，不做高级混合模式。

状态：2026-05-27 已落地第一版基础 layer 链路。

实现记录：

1. 已新增 `LayerModel`、`DocumentModel`、`MetalLayerStore` 与 `LayerPanel`。
2. active layer 绘制只写入当前 layer 的 tile store；隐藏或锁定 layer 不写入。
3. present composite 已按 layer 顺序从底到顶执行 normal alpha composite，并接入 layer opacity / visibility。
4. UI 已支持 add / delete / select / visibility / opacity / clear active layer / up / down。
5. HUD 已增加 active layer 与 layer count；benchmark 明细已折叠显示。
6. 已通过 iOS Simulator app build；真机仍需 Apple Pencil 手测确认层顺序、透明度与清空隔离。

任务：

1. 定义 `LayerModel` 与 `DocumentModel`。
2. 新增 `MetalLayerStore`，每个 layer 持有自己的 tile store。
3. active layer 绘制只写入该 layer 的 dirty tiles。
4. composite pass 从底到顶执行 normal alpha composite。
5. 支持 layer visibility 与 opacity。
6. 支持 add/delete/select/clear layer。
7. 支持 layer up/down reorder。
8. Layer panel 接入上述操作。

验收：

1. 新建两层后，分别绘制不同颜色，显示顺序正确。
2. 隐藏上层后，下层内容可见。
3. 调整上层 opacity 后，合成结果连续变化。
4. 删除 active layer 后 active selection 合理移动，且至少保留一层。
5. clear active layer 不影响其他 layer。

### Phase 3B: Minimal undo/redo

目标：基础 app 阶段必须能撤销关键误操作，但不做完整历史系统。

任务：

1. 新增 `UndoStack`。
2. 每次 stroke begin 时记录 affected tile 的 before snapshot。
3. stroke end 后记录 after 或 dirty tile delta。
4. 支持撤销/重做 stroke。
5. 支持撤销/重做 clear active layer。
6. 图层 add/delete/reorder 是否进入 undo，本阶段可作为可选项；若不做，UI 需先不承诺。
7. HUD 显示 undo depth / redo depth。

验收：

1. 连画 3 笔后连续 undo 能逐笔消失。
2. redo 能逐笔恢复。
3. clear layer 后 undo 能恢复原 layer 内容。
4. 撤销不影响非 active layer。
5. 快速连续绘制不会污染 undo 边界。

### Phase 4A: Basic app UI pass

目标：让 app 从 spike UI 变成基础绘图工具 UI。

任务：

1. 拆分 `RootView`，新增 `TopBar`、`ToolPalette`、`LayerPanel`、`DebugHudView`。
2. 保留画布为第一视觉中心，面板可折叠或浮动。
3. 接入 brush、pan、clear、undo、redo、layer 操作。
4. 增加 canvas pan / zoom / reset view。
5. iPad 横屏下确认按钮、slider、layer row 不互相遮挡。
6. 建立基础 UI 手测清单。

验收：

1. 用户无需 Xcode 或 debug 面板即可完成基础绘画、调参、图层操作。
2. Apple Pencil 绘制时不会因 SwiftUI 面板状态更新而卡顿。
3. UI 控件触摸目标足够大，横屏布局无明显遮挡。

### Phase 4B: PNG export

目标：让作品可以离开 app。

任务：

1. 新增 explicit composite readback，只在 export 时触发。
2. 将 composite texture 编码为 PNG。
3. 接入 iOS share sheet 或 Files 保存入口。
4. 导出失败时抛出带上下文的错误。
5. 导出路径与结果写入可读日志或 HUD toast。

验收：

1. 多图层绘制后导出 PNG 与屏幕显示一致。
2. 隐藏 layer 不出现在导出结果中。
3. opacity 生效。
4. 导出不影响后续继续绘制。

### Phase 5A: Device performance baseline

目标：把“基础可用”从体感变成可追踪指标。

任务：

1. 定义固定手测动作：慢线、快速斜线、圆圈、低压短线、大笔刷涂抹、多图层绘制。
2. HUD 或日志记录 frame time avg/max、sample count、dirty tile count、tile draw count、active layer count、undo memory estimate。
3. 每个阶段完成后记录真机结果。
4. 若发现掉帧，先补指标再修，不凭感觉改 pipeline。

验收：

1. 基础工作流在真机可连续使用 10 分钟无 crash。
2. 普通笔刷尺寸绘制无明显掉帧。
3. 大笔刷涂抹时即使降级，也能通过指标解释瓶颈。
4. 结果记录在文档中，后续改动可对比。

### Phase 6A: Documentation and cleanup

目标：让后续 agent 能按文档继续做，不依赖口头上下文。

任务：

1. 更新 `apps/ipad-native/README.md`，说明当前功能、构建、真机验证、已知限制。
2. 更新 `.codebase_index.md` 中 iPad 模块导航。
3. 若新增调试流程，更新 `.agents/skills/ipad-device-deploy/SKILL.md`。
4. 把用户可见硬编码文案登记为后续 i18n 清理项，或直接接入共享 key 方案。
5. 为每个完成阶段补验证记录。

验收：

1. 新 agent 从 `.codebase_index.md` 能找到 iPad 基础 app 计划、入口文件、部署脚本。
2. README 中的构建与真机命令仍可用。
3. 文档没有引用废弃目录内容作为执行依据。

## 7. Suggested Task Order

建议按以下顺序推进，不并行跳阶段：

1. Phase 2A：tile-native renderer foundation。
2. Phase 2B：圆头笔刷参数模型，完成 size / opacity / flow 压感。
3. Phase 3A：基础图层 store 与 normal composite。
4. Phase 3B：最小 undo/redo。
5. Phase 4A：基础 UI pass。
6. Phase 4B：PNG export。
7. Phase 5A：真机性能基线。
8. Phase 6A：文档与清理。

原因：tile 和 brush 是底座；layer 依赖 tile；undo 依赖 layer tile delta；UI 应在核心行为稳定后整理；export 依赖 composite；性能基线贯穿但在基础链路完整后才能形成可比较数据。

## 8. Implementation Notes

### 8.1 Tile size

默认建议 `512 x 512`：

1. A4 `2480 x 3508` 约为 `5 x 7 = 35` 个 tile。
2. 便于第一版调试 dirty range 与 memory estimate。
3. 后续可根据真机指标调整为 `256` 或 `1024`，但不要在 Phase 2A 同时做动态 tile size。

### 8.2 Brush compositing semantics

第一版以正常绘画可控为主：

1. `opacity` 表示最终可达到的 alpha 上限。
2. `flow` 表示单位距离或 dab 累积速度。
3. 压感曲线先用线性映射，后续再加曲线编辑。
4. 每次修改 shader 混合语义，都要用固定 stroke fixture 对比输出。

### 8.3 Undo memory

基础阶段不要做 full-canvas undo snapshot。

1. 每次 stroke 只保存 affected dirty tiles。
2. tile delta 可先保留 GPU texture copy；若导出或内存压力需要，再考虑 CPU bytes 压缩。
3. HUD 必须暴露 undo memory estimate，避免后续无感膨胀。

### 8.4 Layer thumbnails

Layer panel 第一版可以不用高质量实时缩略图。

可选方案：

1. 用颜色/编号 placeholder。
2. 只在 stroke end 后异步刷新 active layer thumbnail。
3. 缩略图 readback 不进入绘画热路径。

## 9. Verification Matrix

每个实现阶段至少执行：

1. Simulator build smoke：确认 Swift/Metal 编译不过早失败。
2. Physical iPad deploy：使用 `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh`。
3. Manual Pencil test：快线、慢线、圆圈、低压起笔。
4. UI smoke：主要按钮、slider、layer 操作可触发。
5. Regression note：把真机结果写回本计划或 postmortem。

涉及 `apps/ipad-native/**` 的代码改动后，最低验证命令：

```bash
cd apps/ipad-native
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
```

真机验证优先命令：

```bash
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
```

## 10. Acceptance for Basic Usable App

判定“基础可用绘图 app”完成，需要同时满足：

1. 真机可启动并连续绘制 10 分钟无 crash。
2. 圆头笔刷支持 `size / opacity / flow`，且三者都可由压感影响。
3. 基础图层功能可用：add/delete/select/reorder/visibility/opacity/clear。
4. 绘制只影响 active layer。
5. 多图层 normal composite 正确。
6. undo/redo 至少覆盖 stroke 与 clear layer。
7. 基础 UI 能完成绘画、调参、图层操作、导出 PNG。
8. PNG 导出与当前屏幕合成结果一致。
9. HUD 或日志能读出 frame/sample/tile/layer 关键指标。
10. README、索引、验证记录已更新。

## 11. Open Questions

1. 基础 app 阶段是否需要 eraser？建议作为 Phase 4 可选项，brush/layer/tile 稳定后再做。
2. pan/zoom 是否必须支持双指手势？建议 Phase 4A 做基础双指 pinch/pan，否则 iPad 体验不完整。
3. layer delete/reorder 是否进入 undo？建议基础版可以先不做，但必须避免 UI 暗示可撤销。
4. PNG 导出是否需要透明背景选项？建议默认导出 composite，可在 Phase 4B 加一个 transparent background toggle。
5. i18n 是否本阶段接入？建议 UI 稳定后在 Phase 6 清理，避免 early UI 快速变化导致 key churn。

## 12. First Implementation Slice

下一轮建议只做这一小段：

1. 新增 `MetalTileStore` 与 tile dirty tracking。
2. 将当前 brush draw 从 full-canvas texture 改为 affected tiles。
3. 保持现有 UI 与功能不扩张。
4. 真机验证 tile 边界、快笔、低压起笔。
5. 写入 Phase 2A 验收记录。

这一步完成后，再进入 brush 参数模型；不要在 tile foundation 还没稳定时同时做 layer panel 或 export。

## 13. Phase 2A Implementation Record - 2026-05-27

本轮实现范围：tile-native renderer foundation 第一片，目标是先建立可测的 tile 绘制路径，而不是同时扩张图层和导出。

已完成：

1. 新增 `MetalTileStore`：按 `512 x 512` tile 懒创建 Metal texture，记录 dirty tiles 与 last affected tiles。
2. `MetalRenderer` 的 brush pass 从 full-canvas texture 改为写入 affected tile textures。
3. 新增 tile composite pass，把现有 tile grid 合成到 presentation texture。
4. HUD 增加 tile 指标：`Dirty tiles`、`Last tiles`、`Tile draws`。
5. 新增 `Benchmark` 按钮，触发固定 synthetic stroke：720 samples、跨画布 sinusoidal path、pressure variation。
6. Benchmark HUD 输出：总耗时、frame time、sample count、affected/dirty tile count。

当前第一片限制：

1. 绘制写入已是 tile-native；present 仍先把所有已存在 tiles 合成到 full-size composite texture，再 present。后续图层阶段再做更细粒度 composite 策略。
2. Benchmark 目前是 in-app synthetic stroke，不是独立 XCTest benchmark；它的价值是可在真机 HUD 上直接复现和比较。

机器验证：

```bash
cd /Users/apple/CodeProjects/sutu/apps/ipad-native
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
# Result: BUILD SUCCEEDED

xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -destination 'generic/platform=iOS' -allowProvisioningUpdates -allowProvisioningDeviceRegistration build
# Result: BUILD SUCCEEDED
```

设备部署状态：

```bash
cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
# Initial retry was blocked by DDI mount while the iPad was locked.
# After unlocking the iPad: build/install/launch succeeded.
```

已尝试恢复：

```bash
xcodebuild -prepareDeviceSupport -destination 'id=00008027-001829360E11002E'
xcrun devicectl manage ddis update --clean
xcrun devicectl device install app --device 00008027-001829360E11002E /Users/apple/Library/Developer/Xcode/DerivedData/SutuPad-ghlowscfwhuitxguktmxypxgtctw/Build/Products/Debug-iphoneos/SutuPad.app
# Final retry after unlocking: App installed and launched.
```

真机部署已在 iPad 解锁后通过。后续继续验证时仍需保持 iPad 解锁、亮屏，并处理可能出现的 Trust / Developer Mode prompt。重跑命令：

```bash
cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
```

真机手测步骤：

1. 确认 app 启动后 HUD 可见。
2. 用 Apple Pencil 画慢直线，预期：线连续，`Dirty tiles > 0`，`Tile draws` 增加。
3. 快速画斜线，预期：不出现跨 tile 断裂或明显错位。
4. 横跨 tile 边界画圆圈，预期：tile 接缝不可见，无重复加深边。
5. 轻压起笔再加压，预期：低压起笔不漏笔。
6. 点 `Benchmark`，预期：画布出现一条 synthetic sinusoidal stroke，HUD 显示 `Bench`、`Bench frame`、`Bench tiles`、`Bench samples`。
7. 点 `Clear`，预期：画布清空，dirty/tile draw 指标重置或重新开始增长。

## 14. Phase 2B Implementation Record - 2026-05-27

本轮实现范围：圆头笔刷参数模型第一片，目标是让 `size / opacity / flow / color / pressure toggles` 进入真实绘制链路。

已完成：

1. 新增 `BrushSettings`、`BrushColor`、`EffectiveBrushParameters` 与 `BrushPressureMapper`。
2. 压感映射拆成纯函数，并补充 Swift Testing 单测。
3. `CanvasController` 将每个 Pencil sample 映射为 effective size / opacity / flow。
4. `MetalRenderer` 与 `SutuBrush.metal` 改为按 dab 接收 effective size / opacity / flow / color。
5. Brush panel 接入 size、opacity、flow、color、pressure size/opacity/flow toggles。
6. HUD 增加 `Eff size`、`Eff opacity`、`Eff flow`。

当前限制：

1. ColorPicker 文案与其他 UI 文案仍为硬编码，按 Phase 6 统一清理 i18n。
2. brush compute 目前是每个 affected tile 遍历本批 samples 的简单实现；视觉优先，后续若大笔刷性能不足再按指标优化 dirty rect / sample batching。

机器验证：

```bash
cd /Users/apple/CodeProjects/sutu/apps/ipad-native
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
# Result: BUILD SUCCEEDED

xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' CODE_SIGNING_ALLOWED=NO
# Result: TEST SUCCEEDED, 6 tests passed
```

真机部署：

```bash
cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
# Result: build/install/launch succeeded on com.sutu.ipad.spike
```

真机手测补充步骤：

1. 关闭三个 pressure toggles，轻压/重压绘制，预期线宽、透明度、flow 体感保持常量。
2. 打开三个 pressure toggles，轻压到重压绘制，预期线宽、透明度、flow 连续变化。
3. 调整 color 后绘制，预期新 dab 使用新颜色，旧内容不变。
4. 调整 opacity / flow 后快速画线，预期无异常爆黑或断裂。

## 2026-05-27 Phase 2B follow-up：Opacity / Flow desktop parity 与选色面板修正

用户反馈：iPad `opacity` 视觉效果接近 `flow`，选色面板需对齐 desktop。

修正内容：

1. 参考 desktop GPU 语义：`flow` 控制 per-dab source alpha，`opacity` 控制 alpha-darken ceiling。
2. Pressure opacity 映射为每个 dab 的 opacity ceiling，而不是乘进 per-dab alpha；否则视觉会再次接近 flow。
3. Metal 绘制链路新增 active stroke tile store：compute pass 读取旧 stroke tile，按 alpha-darken 写回；抬笔后再按 stroke opacity 合成回主 tile store。
4. active stroke preview 使用相同 stroke opacity 合成到 presentation texture。
5. tile clear color 分离：主/临时 tile 使用透明，最终 presentation 使用白色画布背景。
6. 替换系统 `ColorPicker`，新增 HSV saturation/value 方块 + 竖向 hue slider，形态对齐 desktop ColorPanel。

验证：

```bash
cd apps/ipad-native && xcodegen generate
cd apps/ipad-native && xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
cd apps/ipad-native && xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' CODE_SIGNING_ALLOWED=NO
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
```

结果：simulator build/test 通过；真机 build/install/launch 通过。用户真机确认 opacity pressure 视觉已对。

## 2026-05-27 Phase 2B follow-up：Stroke commit tile 缩放修正

用户反馈：绘制时 active stroke 预览是完整线条，抬笔提交到画布后变成很小的 tile 片段，预览与落盘不一致。

根因：stroke commit 渲染到单个 tile texture 时复用了 `tileCompositeVertex`。该 vertex shader 会把 tile quad 映射到整张 canvas 的 clip space，只适合 presentation/full-canvas composite；作为 tile render target 的提交 pass 使用时会被再次缩小。

修正内容：

1. 新增 `tileCommitVertex`，提交到 tile texture 时直接填满当前 render target `[-1, 1]`。
2. `MetalRenderer` 新增 `strokeCommitPipeline`，commit path 使用 `tileCommitVertex + strokeCompositeFragment`。
3. active preview 仍使用 `strokeCompositePipeline`，保留 `tileCompositeVertex` 映射到整张画布。

验证：

```bash
cd /Users/apple/CodeProjects/sutu/apps/ipad-native
xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
# Result: BUILD SUCCEEDED

xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' CODE_SIGNING_ALLOWED=NO
# Result: TEST SUCCEEDED, 6 tests passed

cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
# Result: device build/install succeeded; launch failed because iPad was locked.
```

## 2026-05-27 Phase 2B final record：Opacity pressure parity closed

最终状态：Phase 2B 的圆头笔刷参数模型已闭环，可进入 Phase 3A 基础图层 store。

最终语义：

1. `size pressure`：改变 dab size。
2. `flow pressure`：改变每个 dab 的 source alpha / 累积速度。
3. `opacity pressure`：改变每个 dab 的 alpha ceiling，不改变 flow。
4. stroke end：active stroke tile 按 stroke opacity source-over 合成回主 tile。

补充测试：

1. `BrushPressureMapperTests.pressureDisabledKeepsConstantParameters`
2. `BrushPressureMapperTests.pressureEnabledScalesParametersContinuously`
3. `BrushPressureMapperTests.pressureOpacityIsPerDabRelativeToStrokeOpacity`
4. `BrushPressureMapperTests.opacityPressureDoesNotChangeFlowWhenFlowPressureIsDisabled`

最终验证：

```bash
cd /Users/apple/CodeProjects/sutu/apps/ipad-native
xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)' CODE_SIGNING_ALLOWED=NO
# Result: TEST SUCCEEDED, 9 tests passed

xcodebuild -project SutuPad.xcodeproj -scheme SutuPad -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
# Result: BUILD SUCCEEDED

cd /Users/apple/CodeProjects/sutu
.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh
# Result: device build/install/launch succeeded
```

经验记录：`docs/postmortem/2026-05-27-ipad-opacity-pressure-alpha-darken-parity.md`。

下一步建议只做 Phase 3A：`LayerModel` / `DocumentModel` / `MetalLayerStore`，不要同时扩张 undo/export。
