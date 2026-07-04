# Skysphere 3D Painting Design

> 日期：2026-07-04
> 状态：Draft
> 范围：在现有 Skysphere 3D viewport 中绘制，并写回 2:1 equirectangular 文档。

## 结论

推荐方案：**不要做独立 3D 画笔引擎**。3D viewport 只作为新的输入投影面：笔/鼠标命中 3D 视图后，投影为 equirectangular 文档坐标，然后继续走现有统一输入入口、笔刷引擎、GPU stroke accumulator、history/undo 和导出链路。

首个可交付阶段先做 **PointerEvent 路径的点涂/短笔触**。WinTab/MacNative 原生路径、跨 seam 连续长笔触、极点保护单独进入后续阶段。这样能尽快得到可验证价值，同时不破坏输入链路不变量。

## 目标

- `skysphere` 文档处于 `sphere` 视图时，Brush/Eraser 可以直接在 3D viewport 中绘制。
- 绘制结果写回当前 2:1 equirectangular 文档；切回 `plane` 后能看到同一笔迹。
- PointerEvent、WinTab、MacNative 最终都必须先进入 `UnifiedSessionRouterV3 + Gate`，再进入笔刷链。
- 3D 绘制需要水平 seam 连续，不允许跨 seam 时在 2D 图上拉出一条长线。
- 3D viewport 在绘制中能近实时刷新，不通过 per-dab GPU->CPU readback。

## 非目标

- 不做独立 3D 图层、3D stroke mesh 或 decal 系统。
- 不做 cubemap 六面绘制。
- 不做 HDR/EXR/IBL/filter 生成。
- 第一版不保证极点附近笔刷 footprint 完全等距。
- 第一版只支持 Brush/Eraser；Selection/Move/Transform/Gradient 在 `sphere` 视图中不扩展语义。

## 当前状态评估

已有基础能力：

- `CanvasSurface` 已能在 `documentKind === 'skysphere' && skysphereViewMode === 'sphere'` 时显示 `SkyspherePreviewSurface`。
- `SkysphereMeshPreviewRenderer` 已用 WebGPU mesh + 2:1 texture 做 3D 预览，使用 55° FOV 和 inside-out sphere。
- `skyspherePreview.ts` 的 CPU fallback 已包含屏幕像素到 equirectangular UV 的逆投影逻辑，可抽成共享纯函数。
- Skysphere 平面绘制已支持 `panoramaX`，只做水平 wrap。
- 当前 `SkyspherePreviewSurface` 会拦截 pointer 事件，绘画事件到不了笔刷链路。

关键结论：

1. **不需要 ray-sphere intersection。** 当前预览是相机在球心看 inside-out sphere，视线方向归一化后就是球面命中方向，无背面遮挡和二次方程双解。
2. **PointerEvent 有干净注入点。** `eventToCanvasPoint` 已作为参数贯穿 pointerdown/move/raw/up 子处理器，sphere 模式可替换为球面投影版，继续复用 Unified Ingress + Gate、stroke 生命周期、GPU commit、undo、压感和倾斜。
3. **native 路径要单独处理。** WinTab/MacNative 多处直接用 physical/window 坐标映射到 canvas，不完全经过 `eventToCanvasPoint`。不能假装 Phase A 已覆盖 Wacom 原生路径。
4. **seam 和极点是连续笔触难点。** 点涂和短笔触可先交付，跨 seam 长线和极点抖动进入 Phase B。

## 方案对比

### 方案 A：输入投影到现有 2D 笔刷链路（推荐）

流程：viewport 坐标 -> skysphere UV -> equirectangular x/y -> 现有 input queue -> 现有 brush renderer -> 现有 GPU commit/history。

优点：复用最多，改动边界清晰，undo/history/export/图层天然一致。缺点：极点附近笔刷形状仍是 equirectangular 2D footprint，不是严格球面等距。

### 方案 B：直接在 3D preview texture 上画，再 bake 回 2D

优点：直觉上接近“在球上画”。缺点：会复制一套画笔合成、history、selection、dirty tile 和导出同步逻辑；还容易出现 preview texture 与文档 texture 漂移。当前不推荐。

### 方案 C：生成 3D stroke/decal，再离线 rasterize 到 2D

优点：后续可做更准确的球面 footprint。缺点：工程量大，和当前 Photoshop 手感目标不匹配；第一版过度设计。可作为极点/等距笔刷的后续研究方向。

## 核心设计

### 1. 共享投影模块

新增：`src/components/Canvas/canvasUi/skysphereProjection.ts`

职责：

- 复用 `SKYSPHERE_PREVIEW_FOV_DEGREES`。
- 从 `skyspherePreview.ts` 抽出逆投影逻辑，并让 CPU fallback 反向 import，避免预览和绘画各维护一套数学。
- 可提供正向 `uv -> sphere direction` 函数供测试 roundtrip。
- 使用文档 aspect：`documentWidth / documentHeight`，必须与 `skysphereMeshPreview.ts` shader uniform 一致，不使用任意 DOM rect aspect。
- 将方向转为 equirectangular UV：
  - `u = atan2(worldX, worldZ) / (2π) + 0.5`
  - `v = acos(clamp(worldY, -1, 1)) / π`
- 输出画布坐标：`x = u * width`，`y = v * height`。

建议接口：

```ts
export function projectScreenToSkysphereDoc(params: {
  ndcX: number;
  ndcY: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
}): { x: number; y: number; u: number; v: number };

export function projectClientPointToSkysphereDoc(params: {
  rect: DOMRectReadOnly;
  clientX: number;
  clientY: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
}): { x: number; y: number; u: number; v: number } | null;
```

`projectClientPointToSkysphereDoc` 只负责把 client 坐标转换成 NDC，再调用纯投影函数。rect 无效时返回 `null` 并记录 trace，不能 silent fallback 到隐藏 2D canvas 坐标。

### 2. Camera 状态提升

当前 `SkyspherePreviewSurface` 内部持有 `anglesRef`。3D 绘制需要输入投影与渲染使用同一组角度，建议把 yaw/pitch 提升到 `viewport` store：

```ts
skysphereCamera: { yaw: number; pitch: number };
setSkysphereCamera(next): void;
```

`SkyspherePreviewSurface` 右键拖拽写 store；预览渲染和绘画投影都读同一角度，保证“所见即所画”。如果担心拖拽时 store 高频更新，可在组件内保留 ref mirror，但单一事实来源仍是 `viewport` store。不把 yaw/pitch 写入文件格式。

### 3. PointerEvent 输入注入

Phase A 只承诺 PointerEvent 路径。实现点：

- 在 `usePointerHandlers` 增加 `resolveEventToCanvasPoint`，根据当前 `documentKind/skysphereViewMode/currentTool` 返回默认 mapper 或 sphere mapper。
- sphere mapper 使用 `SkyspherePreviewSurface` 的 DOM rect 和 `skysphereCamera` 投影。
- `processPointerDownCanvasEntry` / `processPointerStrokeMove` / `processPointerRawIngressBridge` / pointer up 继续接收 `eventToCanvasPoint` 参数，不改它们的业务语义。
- raw pointer path 也必须走同一个 mapper，避免 `pointerrawupdate` 与普通 pointermove 坐标不一致。

Phase A 中，如果 native streaming 正在开启，sphere 绘制先强制走 DOM PointerEvent 链路，但仍通过 `routePointerIngressPoints` 进入 Unified Ingress + Gate。native 原生采样映射进入 Phase C。

### 4. Native 输入路径

Phase C 打通 WinTab/MacNative：

- native 样本已有 `physicalXPx/physicalYPx` 或 window px 坐标。
- sphere 模式下，将 native 坐标还原为 client/window 坐标，再用 sphere surface rect 做投影。
- 替换 native bootstrap、native tick、native pump、pointer up native tail 中的 canvas 映射。
- 补 trace 对比 PointerEvent 与 native 的落点差异。

需要接入的文件包括：

- `nativeIngressHandlers.ts`
- `nativePumpLoop.ts`
- `nativeTickSubscription.ts`
- `pointerStrokeStart.ts`
- `pointerStrokeMove.ts`
- `pointerStrokeCompletion.ts`
- `pointerUpNativeEntry.ts`

### 5. 3D viewport 事件分工

`SkyspherePreviewSurface` 不直接调用 brush API。

建议交互：

- 左键/pen contact：不 `stopPropagation`，让事件冒泡到 `canvas-container`，进入现有输入系统。
- 右键拖拽：orbit camera，`preventDefault` + `stopPropagation`。
- 鼠标滚轮缩放可后续做；第一版保持现状。

当前代码里 `handlePointerDown` 会对所有 button `preventDefault/stopPropagation`，需要改成只拦截右键导航。

### 6. 右键 click/drag 与统一命令/快捷键系统

当前检查结果：

- `src/commands/types.ts` 与 `src/commands/runtime.ts` 只支持 `KeyboardEvent`，`CommandTrigger` 只有 `shortcut | palette`，没有 mouse / pointer gesture binding。
- `src/shortcuts/store.ts` 只管理键盘 binding。
- Canvas 现有右键菜单在 `useCanvasUiInteractions.ts` 里直接于 `pointerdown` 打开；这会和 skysphere 右键旋转冲突。
- `usePointerDrag` 是通用拖拽 hook，但只处理左键 UI 控件拖拽；`useSelectionHandler.ts` 里有局部 `DRAG_THRESHOLD = 5`，不是统一 click-vs-drag 模型。

因此需要补一个统一 pointer gesture 层，而不是在 `SkyspherePreviewSurface` 里写私有右键判断。

建议设计：

```ts
type PointerGestureTrigger = 'rightClick' | 'rightDrag';

interface PointerGestureSession {
  pointerId: number;
  button: 2;
  startClientX: number;
  startClientY: number;
  latestClientX: number;
  latestClientY: number;
  movedBeyondClickTolerance: boolean;
}
```

默认阈值：`RIGHT_CLICK_TOLERANCE_PX = 5`，可复用 selection 当前经验值。移动距离 `<= 5px` 且 pointerup 时仍是右键，判定为 click，打开 context menu；超过阈值后判定为 drag，进入 skysphere viewport rotate，并 suppress native contextmenu。

统一快捷键系统接入：

- 扩展命令触发来源：`CommandTrigger = 'shortcut' | 'palette' | 'pointerGesture'`。
- 为 pointer gesture 增加非键盘绑定描述，例如 `MouseRightClick`、`MouseRightDrag`。第一版可以先固定默认绑定，不进入 Shortcut Keys 编辑 UI；但命令定义和分发必须走统一 command/gesture dispatcher，避免继续新增旁路。
- 注册或定义 gesture action：
  - `canvas.contextMenu`: `MouseRightClick`，按当前工具打开 Brush Quick Panel / Selection Context Menu / Transform Context Menu。
  - `view.skysphereOrbit`: `MouseRightDrag`，仅 `skysphere + sphere` 视图可用，连续更新 yaw/pitch。
- `SkyspherePreviewSurface` 只提供 sphere surface hit area 和 rotate callback，不直接吞所有 pointer 事件。
- `useCanvasUiInteractions` 负责右键 gesture session 判定：`pointerdown` 记录、`pointermove` 超阈值进入 drag、`pointerup` 未超阈值打开 context menu。
- `contextmenu` DOM 事件只做兜底 suppress：如果刚完成 right-drag，则 preventDefault；如果 right-click 已由 pointerup 打开菜单，也 preventDefault 防止系统菜单。

验收规则：

- 右键按下后在 5px 内松开：打开当前工具的 context menu。
- 右键按下后移动超过 5px：旋转 skysphere viewport，不打开 context menu。
- 右键 drag 结束后浏览器系统菜单不弹出。
- 普通 canvas 右键菜单行为不变；非 sphere 视图不触发 skysphere orbit。

### 7. Stroke surface mode 与强制 wrap

给 stroke 增加一个轻量模式标记：

```ts
type StrokeSurfaceMode = 'plane' | 'skysphere3d';
```

pointerdown 时锁定到当前 stroke，不允许一笔中途因视图切换改变语义。

当 `StrokeSurfaceMode === 'skysphere3d'`：

- brush config 强制：`canvasWrapMode = 'panoramaX'`。
- brush config 强制：水平 wrap enabled，即使 toolbar Tiling 关闭。
- 只处理 Brush/Eraser。
- 笔刷尺寸按文档像素定义，不做屏幕恒定尺寸投影。
- 选区若存在，仍按最终 2D canvas 坐标裁剪；第一版不做 3D 选区。

### 8. Seam 与极点策略

Phase A 可以先保证点涂和短笔触准确落位。Phase B 处理连续笔触 correctness。

Seam 策略：

- 每个 3D stroke 维护 `unwrappedX`，把 `u` 的 0/1 跳变转换成连续小位移，避免插值横穿整张图。
- 对相邻投影样本，如果 `abs(deltaU * width) > width / 2`，判定跨 seam。
- 跨 seam 时可在 `u = 0/1` 处插入交点并拆分线段，或继续用 unwrapped X 驱动笔刷 pipeline，再由 `panoramaX` 在 dab 发射时取模与复制。
- dirty rect、dirty tile、history 输入必须 clamp 回 `0..width, 0..height`。

极点策略：

- `v` clamp 到 `[epsilon, 1 - epsilon]`。
- 靠近极点时抑制 `u` 抖动，例如提高间距阈值或降低经度贡献，避免微小手抖横扫经度。
- 第一版接受 equirectangular footprint，近极点屏幕笔迹会变形，但位置仍准确。

### 9. 预览刷新

绘制时不要 readback。第一版继续使用隐藏的 `gpuCanvasRef/mainCanvasRef` 作为 texture source：

- GPU 绘制路径：`renderGpuFrame(true)` 已更新隐藏 GPU display canvas。
- CPU fallback 路径：`compositeAndRenderWithPreview()` 已更新 main canvas。
- `SkyspherePreviewSurface` 在 active stroke 期间用 RAF 调 `renderer.render({ source })`，将隐藏 canvas copy 到 3D preview texture。

这是 GPU/浏览器内部 texture upload/copy，不是 GPU->CPU readback。

性能策略：

- 默认全分辨率预览。
- 如果 4096×2048 下 active stroke 掉帧，可只在活跃笔触期间降低 sphere preview texture 刷新频率或临时降采样预览纹理；文档写回仍保持全分辨率。
- 记录每帧 `copyExternalImageToTexture` 和 sphere pass 耗时，超过预算自动降频。

## 实施阶段

### Phase A：PointerEvent 路径的 3D 点涂/短笔触

1. 新增 `skysphereProjection.ts`，补正/逆投影单测。
2. 让 `skyspherePreview.ts` 复用共享投影函数。
3. `viewport` store 提升 `skysphereCamera`。
4. 增加统一 right-click/right-drag gesture session，并接入 unified command/gesture dispatcher。
5. `SkyspherePreviewSurface` 读写 camera，并改成右键 drag 旋转、右键 click 交给 context menu、左键/pen 放行。
6. `usePointerHandlers` 注入 sphere `eventToCanvasPoint`。
7. sphere stroke 锁定 `StrokeSurfaceMode = 'skysphere3d'`，强制 panoramaX。
8. 活跃笔触期间刷新 sphere preview。

验收：sphere 视图中鼠标/笔单击与短笔触准确落在球面对应位置，切回 Plane 可见，undo 生效；右键 click 打开 context menu，右键 drag 旋转 viewport，普通 canvas 与 skysphere Plane 模式不变。

### Phase B：连续笔触 correctness

1. 实现 seam-aware `unwrappedX`。
2. 必要时插入 seam 交点并拆分线段。
3. dirty tile/history 对越界 x 做 clamp/normalize。
4. 极点区域 `v` clamp 与 `u` 抖动抑制。
5. 补跨 seam 和近极点回归测试。

### Phase C：native WinTab/MacNative 3D 绘画

1. 将 native physical/window 坐标投影到 sphere doc 坐标。
2. 接入 native seed、move、tick、pump、up tail。
3. 补 PointerEvent/native 落点一致性 trace 和回归。
4. 若 native 坐标缺失或 projection 状态不可用，明确中断并记录 trace，不 fallback 到平面坐标。

### Phase D：手感与视觉优化

- 3D viewport brush cursor：显示投影后的画笔大小预览。
- preview 刷新降频策略：绘制中 30/60 FPS 自适应。
- pole 区域 footprint 改进。
- 可选：支持 eyedropper 在 3D viewport 采样。

## 测试计划

单测：

- 中心点在 yaw=0/pitch=0 时映射到文档中心附近。
- yaw 改变时 x 坐标按预期移动。
- pitch 改变时 y 坐标按预期移动。
- `u` 保持 `0..1`，`v` 保持 `0..1`。
- 正向/逆向投影 roundtrip。
- seam unwrap：`4090 -> 4` 应变成连续小位移。
- `panoramaX` 不做 Y wrap。

集成测试：

- sphere 模式 pointerdown 会进入现有 input queue，且 `QueuedPoint` 是投影后的 canvas 坐标。
- sphere 绘画模式下 `eventToCanvasPoint` 被替换，左键/pen 事件放行。
- 右键 click 在 5px 阈值内松开会打开 context menu；右键 drag 超过阈值会旋转 viewport 且不打开 context menu。
- sphere stroke 强制水平 wrap，即使 toolbar Tiling 关闭。
- 3D stroke 跨 seam 不产生横穿整图的长线。
- WinTab/MacNative routed sample 使用 projection mapper，不使用隐藏 2D canvas rect。
- plane 模式行为不变。

手动/可视验证：

- 新建 2048×1024 和 4096×2048 skysphere，在 sphere 视图点涂、短笔触、跨 seam 笔触。
- 切回 Plane，确认笔迹写入同一张 2D 图。
- 右键旋转不触发绘画。
- 绘制中 3D preview 有实时反馈。
- undo/redo 生效。

建议 artifacts：

- `artifacts/skysphere-paint/dot-front.png`
- `artifacts/skysphere-paint/dot-yaw90.png`
- `artifacts/skysphere-paint/seam-stroke.png`

验证命令：

- `pnpm -s vitest run src/components/Canvas/__tests__/skysphereProjection.test.ts`
- `pnpm -s vitest run src/components/Canvas/__tests__/skysphereMeshPreview.test.ts`
- 改动 `src/**` 后执行项目要求的 `code-change-verification`。

## 风险与置信度

高置信度：Phase A。逆投影已在 CPU preview 中存在，相机在球心免求交，PointerEvent 有现成 `eventToCanvasPoint` 注入缝，写回 2D 可复用现有 GPU commit/history/undo。

中等风险：

- 当前 unified shortcuts runtime 只支持键盘；pointer gesture 接入要扩展 command trigger/gesture dispatcher，但第一版不急于暴露到 Shortcut Keys 编辑 UI。
- 事件冒泡和 click-vs-drag 改造可能影响 sphere surface 上的右键菜单、右键旋转或触控手势，需要 wiring 测试兜底。
- active stroke 全分辨率 `copyExternalImageToTexture` 可能影响 4K 预览帧率，需要 trace 和降频策略。
- Phase B seam/极点是连续长笔触的主要 correctness 风险。
- Phase C native 输入路径分散，必须避免 PointerEvent 与 native 坐标混入。

已知取舍：笔刷尺寸按文档像素定义，近极点屏幕笔迹会拉伸变形；V2 接受，V3 再评估屏幕恒定尺寸投影。

## 推荐落地顺序

1. 先做 projection 单测，不碰输入链路。
2. 再接入 PointerEvent sphere 绘制，验证 mouse/pen primary contact。
3. 再做 seam unwrap 和 pole guard，稳定连续笔触。
4. 最后统一 native mapper，验证 WinTab trace。

这样每一步都有可观察结果，便于 agent 自主定位：投影错、输入错、brush 错、preview 错可以分开判断。