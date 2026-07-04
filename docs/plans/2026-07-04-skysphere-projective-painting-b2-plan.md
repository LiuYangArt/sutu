# Skysphere 投影式绘制（B2）实施计划

> 日期：2026-07-04
> 状态：MVP 已落地（commit c55b731d）；P0/P1 修正已落地，待手动 artifacts / native 验证
> 范围：把 `skysphere` 文档在 `sphere` 视图下的绘制/选区/光标，从"输入反投影到 doc"（方案 A）改为"屏幕空间创作 + 逐 texel 正投影栅格化"（方案 B2）。
> 目标读者：可在独立 session 中冷启动、按本文件从头做到尾的 AI agent。

---

## 0. TL;DR（给接手 agent 的三句话）

1. **做什么**：让 sphere 视图里的画笔 dab / lasso / cursor 与用户在屏幕上看到的形状**逐像素一致**。手段是：输入保持在屏幕（球面图像平面）坐标；栅格化时对每个 doc texel 做**正向投影**（doc → 球面图像平面），在图像平面上评估画笔/选区形状；输出仍然写回 doc 空间 tile，因此 history/undo/selection/export 全部复用。
2. **硬约束**：**绝不能影响常规（plane）模式性能与行为**。所有 B2 代码走独立管线 / 独立 shader 变体，由 per-stroke 的 `StrokeSurfaceMode === 'skysphere3d'` 门控；plane 模式的编译内核与热路径字节级不变。
3. **可接受**：sphere 模式本身有轻微性能下降（它不是常态，先解决"有无/好不好用"）。

---

## 0.1 当前完成情况（2026-07-04）

当前主线已提交 MVP：`c55b731d Implement skysphere projective painting B2 MVP`。

**已完成**

- Phase 0：正投影原语、projective bbox helper 与单测。
- Phase 1：sphere cursor 改为屏幕 / image-plane 圆。
- Phase 2：圆头 / parametric brush 走独立 `computeBrushSkysphere.wgsl` + projective dispatch，基础绘制可用。
- Phase 4a：sphere lasso 输入留在屏幕空间，并能生成正确 doc mask。
- 共享 dab 参数抽出到 `src/utils/strokeDabParams.ts`；`pnpm typecheck`、聚焦测试与 `code-change-verification` 已通过。

**本轮新增完成**

- P0：sphere projective dab / secondary dab 不再做 image-plane 左右 replica；plane/panoramaX/tiling 保持原逻辑。
- P0：sphere 下隐藏错误的平面既有 selection ants；创建中的 lasso 屏幕折线仍显示。
- P0：补屏幕 tiling、lasso ants 最小回归。
- P1：texture brush 接入 `computeTextureBrushSkysphere.wgsl` + `ComputeTextureBrushPipeline.dispatchProjective`。
- P1：dual brush parametric / texture mask 接入 skysphere projective shader 与 dispatch。
- P1：`wrapsSeam` bbox 走全宽覆盖，避免接缝另一侧漏写。
- 验证：聚焦测试通过；`code-change-verification` quick/typecheck 通过；文件大小 guard 为 warning，可提交但需后续拆分。

**已知未完成 / 问题**

- 手动可视 artifacts 尚未补齐。
- native 输入路径在 B2 语义下尚未做专门验证。
- `useBrushRenderer.ts`、`GPUStrokeAccumulator.ts`、部分 pipeline 文件已接近/超过文件大小 guardrail，后续应拆分。

## 0.2 缺陷根因与修复指引（本轮诊断，2026-07-04）

> 以下把 5 个反馈逐条定位到**具体代码 + 根因 + 修复点**，可直接执行。圆头 brush（parametric projective）已验证 work，不在此列。

### P0-1 · sphere brush 有屏幕空间左右 tiling

- **根因**：`stampDabWithTiling`（[src/components/Canvas/useBrushRenderer.ts:282-302](/src/components/Canvas/useBrushRenderer.ts#L282-L302)）对每个 dab 调 `computeTilingReplicaPositions`，`enabled` 判据是 `config.canvasWrapMode === 'panoramaX'`；而 skysphere 被强制成 `panoramaX`（[useCanvasBrushConfig.ts:166](/src/components/Canvas/canvasRuntime/useCanvasBrushConfig.ts#L166)）。projective 模式下 dab 坐标是 **image-plane（surface px）**，于是"靠近屏幕左/右边缘的 dab"被复制到"对侧屏幕边缘"（surfX ± width，width≈surfaceWidth），产生屏幕空间左右 tiling。
- **本质**：这是把"doc/texture-seam 的 wrap"错用成了"屏幕边缘的 wrap"。projective 模式下 **texture 左右接缝的连续性是内建的**——shader `project_doc_to_image_plane` 里 `u = positive_modulo(x/W, 1)`（[computeBrushSkysphere.wgsl:463](/src/gpu/shaders/computeBrushSkysphere.wgsl#L463)）+ doc-space bbox 覆盖 seam 两侧即可，不需要任何 dab 复制。
- **修复**：`stampDabWithTiling` / `stampSecondaryDabs` 仅在 `config.surfaceMode === 'skysphere3d'` 时**跳过 `computeTilingReplicaPositions`，只 stamp 一次**（该字段在调用点已可用，见 [useBrushRenderer.ts:612](/src/components/Canvas/useBrushRenderer.ts#L612) 与 [brushRenderer/types.ts:90](/src/components/Canvas/brushRenderer/types.ts#L90)）。
- **作用域护栏（务必遵守）**：改动**只能影响 3D sphere 绘制**。判据必须是**逐 stroke 的 `surfaceMode === 'skysphere3d'`**，**禁止**改用 `canvasWrapMode === 'panoramaX'` 或 `documentKind === 'skysphere'` 作为门控——否则会误伤：
  - **skysphere 的 2D plane 视图**（`surfaceMode==='plane'` 但 `canvasWrapMode` 仍是 `panoramaX`）→ 左右 tiling 必须**保持现状**。
  - **普通 tiling 文档**（`tilingEnabled`）→ 复制逻辑必须**保持现状**。
  即 `enabled: config.tilingEnabled === true || config.canvasWrapMode === 'panoramaX'` 这行**不要动**；只在其之上加一层 `surfaceMode==='skysphere3d'` 提前返回单点。
- **验收**：
  - sphere 视图：屏幕中央 / 靠边绘制都只出现一个 dab，无对侧镜像副本。
  - **切回 2D plane 视图（含 skysphere 文档的 plane 视图）左右 tiling 与今日完全一致；普通 tiling 文档不受影响。**

### P0-2 · lasso marching ants 缩小 / 偏移（选区本身正确）

- **根因**：doc mask 由 `buildSkysphereSelectionMask` 正确生成（逐 doc texel 正投影 + point-in-polygon，[skysphereSelectionMask.ts:24-52](/src/stores/skysphereSelectionMask.ts#L24-L52)）。但随后 `commitSkysphereSelectionMask` 用 `traceMaskToPaths(mask)` 把 **doc 空间** mask 描成路径存进 `selectionPath`；`SelectionOverlay`（[src/components/Canvas/SelectionOverlay.tsx](/src/components/Canvas/SelectionOverlay.tsx)）再用**平面 2D 视口变换**（translate+scale）画这些 doc 路径。sphere 视图里看到的是球面投影，二者不同空间 → 蚂蚁线呈现为 equirectangular doc footprint 被平铺 → 缩小/偏移。
- **是不是"多余的事情"**：不是多算，而是**用错了空间**——overlay 用平面变换画 doc 路径，而不是把 doc 边界正投影到 image-plane。mask 本身没问题（裁剪笔刷正确）。
- **修复**（二选一，建议先短后长）：
  1. 短期：sphere 模式下**隐藏平面 `SelectionOverlay`**，创建期改画用户实际拖的屏幕 lasso 折线（image-plane 坐标，所见即所得）。
  2. 完整（Phase 4c）：把 `selectionPath` 的每个 doc 点经 `projectSkysphereDocToImagePlane` 正投影到 image-plane 再画，并处理 seam 拆段与背面（`visible=false`）剔除。
- **验收**：sphere 下蚂蚁线贴合用户所画区域；切回 plane 校验 mask 形状一致。

### P0-3 · texture brush 在 sphere 下完全不 work

- **根因**：texture（ABR）/ dual brush 走 `flushStrokeAccumulatorTextureBatch`，它**永远**调非投影的 `computeTextureBrushPipeline.dispatch`（[primaryFlush.ts:318](/src/gpu/strokeAccumulator/primaryFlush.ts#L318)），没有 `dispatchProjective` 分支；parametric 路径才有投影分支（[primaryFlush.ts:211-242](/src/gpu/strokeAccumulator/primaryFlush.ts#L211-L242)）。于是 texture dab 把 image-plane 坐标当 doc 坐标直接写 → 落点错乱/不可见。
- **修复**（Phase 5，二选一）：
  1. 首选：给纹理笔刷做 projective 变体——新增 `computeTextureBrushSkysphere.wgsl`（复用 P0-1 的 `project_doc_to_image_plane`，把纹理 dab 的命中/UV 评估放到 image-plane）+ `ComputeTextureBrushPipeline.dispatchProjective` + 在 `flushStrokeAccumulatorTextureBatch` 按 `currentSurfaceMode` 分支。dual brush 同理（`ComputeDualMask*`）。
  2. 过渡：在 sphere 模式下**显式禁用 / 提示** texture & dual brush（不要静默误绘），等 projective 变体就绪再放开。
- **验收**：sphere 下用纹理笔刷，落点与 cursor 一致；未实现前明确禁用而非乱画。

### P1-1 · UV 左右接缝处不易画得无缝

- **根因**：`computeSkysphereImageCircleDocBounds`（[skysphereProjection.ts:239-335](/src/components/Canvas/canvasUi/skysphereProjection.ts#L239-L335)）只有在 `coversPole || coveredSpan >= 0.5` 时才返回全宽；对**跨 seam 的小笔刷**（`wrapsSeam=true` 且 `coveredSpan < 0.5`）走 else 分支，返回一个可能越过 W 的 `[minX, maxX]`，随后 `computeSkysphereProjectiveBoundingBox` 把它 clamp 到 `[0, canvasWidth]`（[skysphereProjectiveBounds.ts:116-119](/src/gpu/skysphereProjectiveBounds.ts#L116-L119)），**丢掉环绕到 x≈0 的另一半** → shader 从不迭代接缝另一侧的 texel → 接缝出现缝隙/断笔。
- **修复**：当 `wrapsSeam` 为真时，让 doc bbox **覆盖接缝两侧**。最简单：`wrapsSeam` 也走全宽 `[0,W]`（性能可接受，sphere 非常态）；或更省：拆成两个 dispatch bbox（`[minX,W]` 与 `[0, wrapped]`）。dirtyRect 同样要覆盖两侧，避免 history 漏 tile。
- **验收**：跨 u=0/1 接缝的点涂与短笔触在 doc 上左右接缝无缝、无断线；切回 plane 检查接缝处连续。

### P2 · 收尾

- 补手动可视 artifacts（`dot-front / dot-yaw90 / seam-stroke / lasso-front`）、跨 seam / 近极点回归、性能记录。
- **plane 回归**：每次改 `useBrushRenderer` / 累积器 / bbox 后，重跑既有 brush GPU 测试与 `pnpm check:all`，证明 plane 数值/性能不变（§3 硬约束）。

> **文档一致性修正**：早期 §7/§9 表述"sphere stroke 强制 `canvasWrapMode='panoramaX'`"具有误导性——在 B2 里该字段**不应驱动 dab 复制**（那正是 P0-1 的 bug 源）。`panoramaX` 语义在 B2 中仅意味着"doc 横向可 wrap"，只应体现在 §P1-1 的 bbox seam 覆盖与 writeback，**不得**触发屏幕空间 replica。凡涉及 sphere 绘制的 wrap，一律以本节为准。

---
## 1. 背景与现状

### 1.1 当前实现（方案 A，已在主线）

- sphere 预览：`SkysphereMeshPreviewRenderer`（[src/components/Canvas/canvasUi/skysphereMeshPreview.ts](/src/components/Canvas/canvasUi/skysphereMeshPreview.ts)）用 WebGPU 把 2:1 equirectangular 贴图贴到 inside-out 球，55° FOV，相机在球心。
- 输入：`useSkysphereEventToCanvasPoint`（[src/components/Canvas/inputSession/useSkysphereEventToCanvasPoint.ts](/src/components/Canvas/inputSession/useSkysphereEventToCanvasPoint.ts)）把 pointer client 坐标**反投影**成 doc(x,y)，再走普通笔刷链路。
- 投影数学：`skysphereProjection.ts`（[src/components/Canvas/canvasUi/skysphereProjection.ts](/src/components/Canvas/canvasUi/skysphereProjection.ts)）。
- 栅格化：`computeBrush.wgsl`（[src/gpu/shaders/computeBrush.wgsl](/src/gpu/shaders/computeBrush.wgsl)）在 **doc 空间 bbox** 上逐 texel 计算到各 dab 的椭圆距离。

### 1.2 已知问题（本计划要解决的）

1. **cursor 与实际 dab 不一致**：cursor 尺寸用 `currentSize * displayScale`（[CanvasSurface.tsx:280](/src/components/Canvas/canvasUi/CanvasSurface.tsx#L280)），且是固定轴对齐圆；而 dab 是 doc 空间圆经 equirectangular→球→透视后，在屏幕上呈现**随位置变化、被旋转拉伸的椭圆**。故有尺寸/角度偏差。
2. **lasso/选区无法在球面上创建**：sphere 投影仅对 stroke 工具开启（`isStrokeTool` 门控，见 [useSkysphereEventToCanvasPoint.ts:45](/src/components/Canvas/inputSession/useSkysphereEventToCanvasPoint.ts#L45)）；选区叠加层（`SelectionOverlay`）是平面 2D 渲染，不贴球。

### 1.3 为什么选 B2 而不是 B1

- **B1（先画到屏幕 RT，再 bake 回贴图）**：采样屏幕 buffer → 贴图质量随视角/缩放变化（放大即糊），且有 preview↔commit 重采样漂移。**否决**。
- **B2（解析式逐 texel 正投影）**：画笔/选区形状是**解析函数**（圆/SDF/多边形），逐 doc texel 求值 → **满 doc 分辨率、无重采样模糊**；输出仍是 doc tile → history/selection/export 不变。当前 `computeBrush.wgsl` 本就是"逐 doc texel over bbox"结构，B2 是最小自然扩展。**采纳**。

---

## 2. 核心原理与坐标系约定

### 2.1 三个坐标系

| 名称 | 定义 | 单位 |
| --- | --- | --- |
| **doc** | equirectangular 文档纹理坐标，x∈[0,W)，y∈[0,H) | doc px |
| **image-plane（图像平面 / "surface px"）** | sphere 预览 canvas 的内部像素空间；`SkysphereMeshPreviewRenderer` 把该 canvas 配置为 `documentWidth × documentHeight`（见 [skysphereMeshPreview.ts:330 configureCanvas](/src/components/Canvas/canvasUi/skysphereMeshPreview.ts#L330)）。这是"用户看到的球面图像"的原始像素平面。 | surface px |
| **client** | 浏览器 client 坐标；image-plane 再经 `canvas-viewport` 的 `scale(displayScale)`（[Canvas/index.tsx:1001](/src/components/Canvas/index.tsx#L1001)）映射到 client。 | client px |

关系：`client = image-plane × displayScale (+ 视口平移)`。因为是**均匀缩放**，所以"image-plane 上的圆" == "client 上的圆" == 屏幕上看到的圆。**B2 的画笔尺寸统一定义在 image-plane（surface px）**，cursor 画 `size × displayScale` client px，二者天然一致。shader 只需在 image-plane 工作，**无需知道 displayScale**。

### 2.2 正向投影：doc texel → image-plane（B2 的核心新原语）

给定 doc(x,y) 与相机 `{yaw, pitch}`、`FOV=55°`、`aspect=W/H`、`surfaceW=W, surfaceH=H`：

```
u = positiveModulo(x / W, 1)
v = clamp(y / H, 0, 1)
phi   = (u - 0.5) * 2π
theta = v * π
dir   = (sin(theta)*sin(phi), cos(theta), sin(theta)*cos(phi))   // 世界方向

// world -> view（与 mesh shader vs_main 完全一致，见 skysphereMeshPreview.ts:60-79）
yawX  =  dir.x*cosYaw - dir.z*sinYaw
yawZ  =  dir.x*sinYaw + dir.z*cosYaw
viewY =  dir.y*cosPitch + yawZ*sinPitch
viewZ = -dir.y*sinPitch + yawZ*cosPitch

visible = viewZ > 0                       // 否则在相机背后，剔除
clipX = yawX / (tanHalfFovY * aspect)
clipY = viewY / tanHalfFovY
ndcX  = clipX / viewZ                      // 透视除法（w = viewZ）
ndcY  = clipY / viewZ

surfX = (ndcX * 0.5 + 0.5) * surfaceW
surfY = (1 - (ndcY * 0.5 + 0.5)) * surfaceH   // Y 翻转
```

其中 `tanHalfFovY = tan(55° * π / 360)`。此正向映射是 `projectScreenToSkysphereDoc`（反向）的逆，必须与之 roundtrip 一致（见测试计划）。

### 2.3 反向投影（已存在，B2 仍用于 bbox/命中，但**不再用于绘制输入**）

`projectScreenToSkysphereDoc({ndcX, ndcY, angles, docW, docH})` → `{x, y, u, v}`（[skysphereProjection.ts:96](/src/components/Canvas/canvasUi/skysphereProjection.ts#L96)）。

### 2.4 B2 数据流

```
pointer(client) ──(- rect, / displayScale)──▶ image-plane(surface px)   ← 不反投影，不 unwrap
        │
        ▼ 笔刷引擎在 image-plane 做间距/大小/抖动（screen-space spacing = WYSIWYG）
   dabs{ centerSurf, radiusSurf, roundness, angle, ... }
        │
        ├──▶ 每个 dab 的 doc 空间 bbox（正投影 + seam/pole 展开）  → dirtyRect / tile 常驻
        │
        ▼ ComputeBrush 投影变体：over doc bbox tiles，逐 doc texel 正投影到 image-plane，
          在 image-plane 上算到 dab 的椭圆距离 → mask → alpha darken → 写 doc tile
        │
        ▼ 复用现有 commit / history / selection 裁剪 / export（全部 doc 空间，零改动）
```

---

## 3. 硬约束：不影响 plane 模式

实现必须满足以下全部，任一违反视为不合格：

1. **独立管线**：投影栅格化用**独立的 `GPUComputePipeline`**（可在 `ComputeBrushPipeline` 内延迟创建第二条 pipeline，或新建 `SkysphereProjectiveBrushPipeline`）。plane 的 `dispatch()` 与其 shader 入口、bind group layout、uniform 布局**保持现状**。
2. **shader 变体隔离**：不要在 `computeBrush.wgsl` 的 `main` 热路径里加 `if (projection_enabled)` 分支影响 plane。用以下任一：
   - WGSL `override` 常量 `override ENABLE_SKYSPHERE_PROJECTION: bool = false;`，创建两条 pipeline（plane 用 false 变体 = 与今日等价；sphere 用 true 变体）。
   - 或复制出 `computeBrushSkysphere.wgsl` 专用 shader。
   优先 `override` 方案（单一数学来源，减少漂移）。
3. **per-stroke 门控**：`StrokeSurfaceMode` 在 `pointerdown` 锁定（已有此概念，见 [useSkysphereEventToCanvasPoint.ts:19,53](/src/components/Canvas/inputSession/useSkysphereEventToCanvasPoint.ts#L19)）。仅当 `skysphere3d` 时走投影路径。
4. **延迟创建**：投影 pipeline / 额外 uniform buffer 仅在**首次 sphere 绘制**时创建；普通文档会话永不分配。
5. **回归证据**：提交前跑 plane 模式笔刷相关既有测试（见 §9），证明数值/性能未变。

---

## 4. 分阶段实施

> 阶段按"先低风险高收益、后触及笔刷内核"排序。每阶段可独立交付与验收。Phase 1、Phase 4a 不碰笔刷内核，可先落地验证手感。

### Phase 0：共享正投影原语 + 单测（不碰任何链路）

**目标**：在 `skysphereProjection.ts` 增加正向映射与 dab bbox helper，纯函数、可单测。

新增导出：

```ts
// doc(x,y) -> image-plane surface px；viewZ<=0 时 visible=false
export function projectSkysphereDocToImagePlane(params: {
  x: number; y: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number; documentHeight: number;
  surfaceWidth: number; surfaceHeight: number;
}): { surfX: number; surfY: number; ndcX: number; ndcY: number; viewZ: number; visible: boolean };

// 一个 image-plane 圆（centerSurf + radiusSurf）覆盖的 doc 空间包围盒。
// 处理：跨 seam(u 0/1) -> 返回 wrapsSeam=true 且 x 跨越；含极点 -> y clamp 到 [0,H] 且 x 全宽。
export function computeSkysphereImageCircleDocBounds(params: {
  centerSurfX: number; centerSurfY: number; radiusSurf: number;
  angles: SkyspherePreviewAngles;
  documentWidth: number; documentHeight: number;
  surfaceWidth: number; surfaceHeight: number;
}): { minX: number; minY: number; maxX: number; maxY: number; wrapsSeam: boolean; coversPole: boolean } | null;
```

`computeSkysphereImageCircleDocBounds` 实现建议：对圆周采样 N 点（如 24）反投影（`projectScreenToSkysphereDoc`）取 doc uv → x,y；再加圆心；用 u 的极差判断是否跨 seam（`> 0.5` 则 wrap）；若采样点的 v 接近 0 或 1（极点）或圆包住极点，`coversPole=true` 并把 x 展成全宽 `[0,W]`、y 展到对应极点。保守起见可对半径加 margin。

**验收**：
- `projectSkysphereDocToImagePlane` 与 `projectScreenToSkysphereDoc` roundtrip（doc→image→doc 误差 < 0.5px，排除极点/背面）。
- yaw=pitch=0 时 doc 中心 → image-plane 中心附近。
- bbox helper：普通区域返回合理小框；跨 seam 用例返回 `wrapsSeam=true`；含极点返回 `coversPole=true` 且 x 全宽。

### Phase 1：cursor 改为 image-plane 屏幕圆（不碰笔刷内核，先摘果子）

**目标**：sphere 模式下 cursor 就是一个纯圆（image-plane 尺寸），彻底消除 §1.2(1) 的尺寸/角度偏差。

**产品语义变更**：sphere 模式的"画笔 size"解释为 **image-plane（surface）px**（而非 doc px）。cursor 画 `size × displayScale` client px。此语义变更需在 UI 上可接受（sphere 是特殊模式，可接受与 plane 语义不同）。

**改动**：
- `useCursor` / `CanvasSurface` 的 cursor 分支：当 `documentKind==='skysphere' && skysphereViewMode==='sphere' && isBrushTool` 时，忽略 texture/roundness 投影修正，直接画正圆（保留 roundness/angle 作为 image-plane 上的椭圆亦可，因为 image-plane→client 是均匀缩放，形状保持）。尺寸基准仍是 `currentSize * displayScale`（此时 `currentSize` = surface px），恰好与 image-plane 上半径 `currentSize/2` 对应。
- 无需 Jacobian。

**验收**：sphere 视图中 cursor 圆在任意 yaw/pitch/缩放下，视觉大小与后续实际落点（Phase 2 完成后）一致；未做 Phase 2 前，至少 cursor 表现为稳定正圆、随 displayScale 缩放。

### Phase 2：投影式画笔栅格化（parametric，核心）

**目标**：把 sphere stroke 的 dab 用 image-plane 语义 + 正投影栅格化写回 doc。

#### 2.1 dab 语义与生成（image-plane spacing）

- sphere 绘制不再反投影 pointer；输入路径把 client → image-plane surface px（`(clientX-rect.left)/rect.width*surfaceW`，`(clientY-rect.top)/rect.height*surfaceH`）。
- 笔刷引擎（`useBrushRenderer` / stroke 插值）在 **image-plane** 坐标做间距/大小/抖动/压感映射 → 得到 dab 的 `centerSurf`、`radiusSurf`。这是 WYSIWYG 的关键：间距按屏幕像素。
- dab 通过 `stampDab` 进入 `GPUStrokeAccumulator`，但需携带"这是 image-plane 坐标 + 投影模式"的信息。建议：`GPUDabParams` 增加可选 `surfaceMode?: 'skysphere3d'`（不设则 plane，走原路径），以及投影所需的相机/尺寸参数（或由 accumulator 持有 per-stroke 的 projection context，见 2.3）。

#### 2.2 shader 变体 `computeBrush.wgsl`（投影分支）

在 `override ENABLE_SKYSPHERE_PROJECTION` 为 true 的变体里，`main` 的 Step 2 之后改为：

```wgsl
// 原：pixel = doc texel 中心，直接与 dab 比距离
// 投影变体：
let doc_x = f32(pixel_x) + 0.5;
let doc_y = f32(pixel_y) + 0.5;
// doc -> image-plane（复用 §2.2 数学，参数来自 projection uniform）
let proj = project_doc_to_image_plane(doc_x, doc_y);   // 返回 surf.xy 与 visible
if (!proj.visible) { textureStore(output, ..., color); return; }  // 或跳过该 texel
// 之后 compute_ellipse_distance 用 proj.surf 与 dab.centerSurf（surface px），其余不变
```

- `compute_ellipse_distance`、`compute_mask`、`alpha_darken_blend`、pattern/noise 全部复用。
- pattern/noise 的坐标：仍用 doc `pixel_x/pixel_y`（贴图锁定 doc 空间，符合直觉），无需改。

#### 2.3 投影 uniform（新增，仅投影变体绑定）

新增一个小 uniform（建议独立 binding=7，独立 buffer，plane bind group 不含它）：

```
struct SkysphereProjectionUniforms {
  cos_yaw: f32, sin_yaw: f32, cos_pitch: f32, sin_pitch: f32,
  tan_half_fov: f32, aspect: f32,
  doc_w: f32, doc_h: f32,
  surface_w: f32, surface_h: f32,
  _pad0: f32, _pad1: f32,   // 16B 对齐
}
```

每个 stroke（相机在 stroke 内锁定）写一次即可。

#### 2.4 bbox / dispatch

- `ComputeBrushPipeline` 的投影变体：**不能**用 `computePreciseBoundingBox`（那是 image-plane 语义），而要用 §Phase 0 的 `computeSkysphereImageCircleDocBounds` 对每个 dab 求 **doc 空间** bbox 并合并；跨 texture / UV seam → 只在 doc writeback / bounds 层 wrap 或拆分 bbox；含极点 → x 全宽、y 到极点。**不要**在 image-plane 左右屏幕边缘复制 dab。
- tile 化、dispatch、per-tile uniform 复用现有逻辑（tile 仍是 doc 空间）。
- `MAX_PIXELS_PER_BATCH` 的 tiling 已能处理极点导致的大 bbox（会切多 tile，性能下降但正确 —— 可接受）。

**验收**：
- sphere 视图点涂：落点圆在屏幕上是正圆，位置与 cursor 重合；切回 plane 可见同一笔迹；undo 生效。
- 不同 yaw/pitch/缩放下，屏幕笔迹形状一致（正圆），doc 里近极点被拉伸（预期）。
- plane 模式笔刷数值/性能回归无变化（§3.5）。

### Phase 3：连续笔触 correctness（seam / pole）

- **seam**：image-plane spacing 天然连续（屏幕上是直线）；只需保证每个 dab 的 doc bbox 跨 seam 时正确 wrap 写入（Phase 2.4 已处理）。因不再用 doc-space unwrap 驱动插值，seam 长线问题基本消解。
- **pole**：靠近极点时一个小屏幕 dab 覆盖大 doc 区域（正确但重）；`viewZ<=0` 剔除背面；对 `v` 做 `[epsilon, 1-epsilon]` clamp 防止 acos 退化。
- **dirtyRect / tile 常驻**：一律 clamp 回 `[0,W]×[0,H]`；跨 seam 的写入用 wrap，不要产生越界坐标进入 history。

**验收**：跨 seam 连续笔触在 doc 上无横穿整图长线；近极点笔迹位置正确、不崩溃；4096×2048 下可绘制（允许掉帧）。

### Phase 4：选区 / lasso（投影式，独立于笔刷内核）

#### 4a. lasso → doc mask（可先于 Phase 2 落地）

- 放开选区工具的 sphere 门控：sphere 视图下 lasso/select 也进入 sphere 交互，但**输入留在 image-plane**（屏幕多边形），不反投影顶点。
- 生成 doc mask：新增一个 compute（或复用 CPU）pass —— 遍历 doc mask 每个 texel，正投影到 image-plane，对屏幕 lasso 多边形做 **point-in-polygon**（奇偶规则）。命中即 mask=255。多边形顶点以 image-plane 坐标上传。
  - GPU 方向：参考 `SelectionMaskGpu`（[src/gpu/layers/SelectionMaskGpu.ts](/src/gpu/layers/SelectionMaskGpu.ts)，doc 空间 r8unorm mask）；投影 point-in-polygon shader 直接写这张 mask。
  - `viewZ<=0`（背面）texel 一律不选。
- **优点**：满 doc 分辨率、边界清晰、无需把屏幕直线在 equirect 里加密成曲线（方案 A 的麻烦点在此消失）。

#### 4b. 已有选区裁剪 sphere 笔刷（几乎零成本，先验证）

- sphere 绘制复用 doc 空间 commit/selection 裁剪，已存在的 doc 选区 mask **自动裁剪** sphere 笔迹（设计文档 §7 已确认）。补一条回归测试把它固化。

#### 4c. 选区叠加显示（marching ants）贴球

- 当前 `SelectionOverlay`（[src/components/Canvas/SelectionOverlay.tsx](/src/components/Canvas/SelectionOverlay.tsx)）是平面 2D。sphere 下需把 doc mask 边界**正投影**到 image-plane 再画（或在 sphere GPU pass 里叠加）。这是显示层工作，可最后做；4a/4b 完成后功能已可用（只是蚂蚁线暂不贴球）。

**验收**：sphere 视图 freehand lasso 得到正确 doc 选区（切回 plane 校验形状）；已有选区在 sphere 下裁剪笔刷；（4c 后）选区轮廓贴球显示。

### Phase 5：纹理笔刷 / dual brush / native 输入（补齐）

- **纹理（ABR）笔刷**：`computeTextureBrush.wgsl` / `ComputeTextureBrushPipeline` 与 dual mask 管线需同样加投影变体。工程量类似 Phase 2，风险点是纹理采样在 image-plane vs doc 的取向。MVP 可先只支持 parametric，纹理笔刷在 sphere 下暂回退或标注限制。
- **native（WinTab/MacNative）输入**：native 样本给的是 physical/window 坐标 → 还原成 client → image-plane（同 PointerEvent 路径），仍先进 `UnifiedSessionRouterV3 + Gate`。B2 下 native 路径**无需反投影**，比方案 A 更简单，但仍须遵守输入链路不变量（AGENTS.md 硬规则）。

---

## 5. 文件改动清单（预估）

| 文件 | 改动 |
| --- | --- |
| `src/components/Canvas/canvasUi/skysphereProjection.ts` | 新增 `projectSkysphereDocToImagePlane`、`computeSkysphereImageCircleDocBounds` + 单测 |
| `src/gpu/shaders/computeBrush.wgsl` | 加 `override ENABLE_SKYSPHERE_PROJECTION`、`project_doc_to_image_plane`、投影分支 |
| `src/gpu/pipeline/ComputeBrushPipeline.ts` | 延迟创建投影 pipeline；`dispatchProjective(...)`；投影 uniform(binding 7)；doc bbox 用新 helper |
| `src/gpu/types.ts` | `GPUDabParams` 增 `surfaceMode?`；新增 projection context 类型 |
| `src/gpu/GPUStrokeAccumulator.ts` + `strokeAccumulator/stamp.ts` | per-stroke projection context；sphere dab 按 image-plane 语义入队、按 doc bbox 扩 dirtyRect |
| `src/components/Canvas/inputSession/useSkysphereEventToCanvasPoint.ts` | sphere 绘制改为输出 image-plane 坐标（不反投影/不 unwrap）；保留 mode 锁定 |
| `src/components/Canvas/useBrushRenderer.ts` / stroke 插值 | sphere 模式在 image-plane 做 spacing/size |
| `src/components/Canvas/useCursor.ts` / `canvasUi/CanvasSurface.tsx` | Phase 1 cursor 屏幕圆 |
| `src/gpu/layers/SelectionMaskGpu.ts`（+ 新 pass） | Phase 4a 投影 point-in-polygon 填 doc mask |
| `src/components/Canvas/SelectionOverlay.tsx`（或新 sphere overlay） | Phase 4c 蚂蚁线贴球 |
| 选区工具门控处 | Phase 4a 放开 sphere 下 select/lasso 交互 |

---

## 6. 性能护栏

- plane 模式：编译两条 pipeline，plane 走 `ENABLE_SKYSPHERE_PROJECTION=false` 变体（等价今日），热路径无新增分支/绑定。**必须**用既有 benchmark/测试证明无回归。
- sphere 模式：允许下降。护栏：
  - 每 stroke 只写一次 projection uniform。
  - 近极点大 bbox 会切多 tile，掉帧可接受；若需要，可在 active stroke 期间对 sphere 预览纹理降频/降采样（文档写回仍满分辨率）——见方案 A 设计文档 §9 已有策略。
  - 记录投影 dispatch 的 tile 数 / 耗时（复用 `src/gpu/profiler.ts`），超预算仅告警，不改 plane。

---

## 7. 数据契约要点（避免 agent 踩坑）

1. **单位一致**：sphere 的 dab `center`/`radius` 全部 image-plane(surface px)；shader 把 doc texel 投到 surface px 后比较。切勿混入 client px（那含 displayScale）。
2. **`surfaceW/H == documentW/H`**：由 `configureCanvas` 保证；若未来预览 canvas 尺寸解耦，须同步更新 uniform。
3. **相机锁定**：`skysphereCamera`（[src/stores/viewport.ts](/src/stores/viewport.ts)）在 stroke 内不得变；pointerdown 时快照进 projection context。
4. **背面剔除**：`viewZ <= 0` 的 texel 不写、不选。
5. **doc 越界**：写回/ dirtyRect/history 一律 clamp+wrap 到 `[0,W]×[0,H]`；panoramaX 只 wrap X，不 wrap Y。
6. **plane 零改动**：`GPUDabParams.surfaceMode` 缺省即 plane；plane dispatch 不绑定投影 uniform。

---

## 8. 与既有设计文档的关系

- 本文件是 [docs/plans/2026-07-04-skysphere-3d-painting-design.md](/docs/plans/2026-07-04-skysphere-3d-painting-design.md) 的**替代绘制策略**：该文档选方案 A（反投影输入 + doc 绘制 + Jacobian 预览）；本文件选 B2（image-plane 创作 + 正投影栅格化）。二者共享投影数学与相机状态，但绘制/输入/cursor/选区路径不同。
- 若两者并存期，`StrokeSurfaceMode` 决定走哪条；不要在同一 stroke 内混用。
- **禁止**引用 `docs/deprecated/**`（AGENTS.md 规则）。

---

## 9. 测试与验收

### 单测（Phase 0/2/4）

- `skysphereProjection`：正/反投影 roundtrip；yaw/pitch 变化的方向性；u∈[0,1)、v∈[0,1]；bbox seam/pole 用例。
- 命令：`pnpm -s vitest run src/components/Canvas/__tests__/skysphereProjection.test.ts`
- shader 层：新增 `computeBrush` 投影变体的 uniform 打包/ bbox 计算单测（参考现有 `GPUStrokeAccumulator.*.test.ts`）。

### 集成 / 回归

- **plane 未变**：跑现有笔刷 GPU 测试（`src/gpu/**/*.test.ts` 中 brush/accumulator/commit 相关）与 `pnpm check:all`，证明 plane 数值/性能不变。
- sphere pointerdown 走 image-plane，不反投影；相机锁定。
- sphere projective brush 不应复制 image-plane 左右屏幕边缘 dab；panoramaX 仅用于 doc / UV seam 的 bbox 与 writeback。当前 MVP 已知仍有屏幕空间左右 tiling bug，待修复。
- lasso：sphere 屏幕多边形 → 正确 doc mask（切 plane 校验）。

### 手动可视验证

- 新建 2048×1024 与 4096×2048 skysphere；sphere 视图点涂 / 短笔触 / 跨 seam / 近极点。
- cursor 圆与落点逐像素重合（任意 yaw/pitch/缩放）。
- 切回 plane 见同一 doc 笔迹；undo/redo 生效。
- 已有选区裁剪 sphere 笔刷；sphere lasso 生成选区。
- 建议 artifacts：`artifacts/skysphere-b2/dot-front.png`、`dot-yaw90.png`、`seam-stroke.png`、`lasso-front.png`。

### 强制流程（AGENTS.md）

- 改动 `src/**` 必须执行 `code-change-verification` skill。
- 若触及输入链路（`src/components/Canvas/inputSession/**` 等）并出现丢笔/偏移，先走 `wintab-trace-triage` 取证再改。

---

## 10. 风险与开放问题

| 风险 | 缓解 |
| --- | --- |
| 触及 12ms 延迟敏感的笔刷内核 | 独立 pipeline/变体 + per-stroke 门控 + plane 回归证据；先做 Phase 1/4a 验证手感再动内核 |
| dab 生成需 image-plane spacing，涉及 brush engine | 作为 Phase 2 明确子任务；若 engine 改动过大，MVP 可先"doc 反投影得中心 + image-plane 半径"折中（spacing 非完全 WYSIWYG），后续再迁 |
| 近极点大 bbox 掉帧 | 可接受；必要时 sphere 预览降频 |
| 纹理/dual brush 投影取向 | Phase 5 单独处理；MVP 可先限制为 parametric |
| 产品语义：sphere 画笔 size = 屏幕 px（与 plane doc px 不同） | 明确文档化；sphere 是特殊模式，可接受 |

**开放问题（需在实施中定夺，无法阻塞）**：
1. sphere 画笔 size 是否需要一个"等效 doc px"读数供用户参考？
2. 纹理笔刷在 sphere 下：投影取向按 image-plane 还是 doc？（建议 image-plane，与形状一致）
3. 选区蚂蚁线贴球（4c）用 GPU overlay 还是 CPU 重投影 path？

---

## 11. 任务清单

### 已完成

- [x] Phase 0：正投影原语 + bbox helper + 单测。
- [x] Phase 1：sphere cursor 屏幕 / image-plane 圆。
- [x] Phase 2：圆头 / parametric brush projective MVP。
- [x] Phase 4a：sphere lasso → 正确 doc mask。
- [x] 提交 MVP：`c55b731d Implement skysphere projective painting B2 MVP`。

### 待办

- [x] P0：修复 sphere brush 屏幕空间 X tiling；移除 projective path 的 image-plane left / right replicas，只保留 doc / UV seam writeback / bounds。
- [x] P0：修复 sphere marching ants；短期隐藏错误平面 overlay，完整方案为 doc mask / path 正投影到 image-plane。
- [x] P0：给屏幕空间 tiling 与 lasso ants 增加最小回归验证。
- [x] P1：接入 texture brush projective pipeline（`computeTextureBrush.wgsl` / `ComputeTextureBrushPipeline`）。
- [x] P1：补 dual brush projective support。
- [x] P1：优化 UV 左右 seam 绘制体验：seam-aware bbox 覆盖；接缝 ghost / mirror 预览仍可后续增强。
- [ ] P2：补 seam / pole 手动 artifacts 与性能记录。
- [ ] P2：补 native 输入路径在 B2 语义下的验证。
