# Skysphere 3D 直接绘画方案

## 背景

Skysphere 已具备基础能力：`documentKind === 'skysphere'` 文档、Plane/Sphere 视图切换、GPU mesh 球面预览（`skysphereMeshPreview.ts`，55° FOV，全分辨率 2:1 纹理，inside-out sphere，右键拖拽 yaw/pitch）。当前 Sphere 视图是**只读预览**：`SkyspherePreviewSurface` 拦截并吞掉所有 pointer 事件（仅右键用于旋转），绘画事件到不了笔刷链路。

目标（本次任务）：在 3D Sphere 视图中直接绘画，笔触必须准确出现在球面上对应位置，并最终写回 2D equirectangular 文档（不维护独立 3D 纹理源）。这对应设计文档 `2026-07-03-ue-skysphere-painting-mode-design.md` 中规划的 **V2（3D 点涂/短笔触写回 2D）→ V3（完整连续 3D 笔触）**。

## 现状与关键结论（决定方案可行性）

1. **逆投影已存在且经过验证。** `skyspherePreview.ts:148-169`（CPU fallback）就是"屏幕像素 → 视线 → 世界方向 → equirectangular UV"的逆投影，与 `skysphereMeshPreview.ts` 顶点着色器的正向映射（`skysphereMeshPreview.ts:60-79`）严格互逆。绘画投影不需要新推导，只需把这段逻辑抽为共享纯函数，供预览与绘画共用，从构造上保证正/逆一致。

2. **相机在球心，不需要 ray-sphere 求交。** inside-out sphere + 相机在原点，视线方向归一化本身即球面命中点。无背面遮挡、无二次方程双解，消除了设计文档担心的一大类复杂度。

3. **输入管线存在干净的注入缝 `eventToCanvasPoint`。** 该函数（`pointerEventToCanvasPoint`）作为参数贯穿所有 pointer 子处理器（`processPointerDownCanvasEntry` / `processPointerStrokeMove` / `processPointerRawIngressBridge` / `processPointerUpNativeEntry`）。在 sphere 绘画模式下把它替换为"球面投影版"，即可让整条已验证链路（Unified Ingress + Gate、stroke 生命周期、GPU commit、undo、压感/倾斜、native tail grace）原样复用。这是最大降风险点，也天然满足 AGENTS.md 输入不变量（仍经 `UnifiedSessionRouterV3 + Gate`）。

4. **两条必须诚实标注的约束：**
   - **native WinTab/MacNative 路径不经过 `eventToCanvasPoint`**，它用自己的 physical→canvas 映射（`parseNativeTabletSample` + native bootstrap）。因此 Wacom 原生路径的 3D 绘画是独立议题，单列 Phase C。
   - **seam 跨越与极点畸变**是 V2 correctness 的真正难点，单列 Phase B。

## 决策

1. 复用现有 2D 绘画链路，通过替换 `eventToCanvasPoint` 注入球面投影，**不新建平行绘画管线**。绘画结果直接写入 2D equirectangular 文档，undo/history/GPU commit 全部沿用现有语义。
2. 投影数学抽为共享纯函数 `skysphereProjection.ts`，预览（正向）与绘画（逆向）共用同一常量与坐标约定。
3. 第一阶段（Phase A）先支持 **PointerEvent 路径**（跨平台通用：Windows PointerEvent / mac / Web）。sphere 绘画期间强制走 DOM pointer 链路。
4. native WinTab/MacNative 的 3D 绘画放入 Phase C；在此之前，sphere 模式下的笔触统一由 DOM pointer 路径驱动。
5. seam split 与极点保护放入 Phase B，作为连续笔触 correctness 的收尾。
6. 笔刷尺寸在**文档像素**空间定义（不做屏幕恒定尺寸投影）。这保证"位置准确"，但靠近极点时屏幕上的笔迹会横向拉伸 —— V2 接受，V3 再评估屏幕恒定尺寸投影。
7. sphere camera 角度（yaw/pitch）从 `SkyspherePreviewSurface` 局部 ref 提升到 `viewport` store，使投影函数可读取到实时角度。

## 技术方案

### 1. 共享投影模块 `skysphereProjection.ts`

抽出 `skyspherePreview.ts` 中的逆投影为纯函数（同时让 CPU fallback 反过来 import 它，消除重复、保证一致）：

```ts
// 正向：UV → 球面方向（供测试/校验）
// 逆向：屏幕 NDC → equirectangular 文档像素（绘画用）
export function projectScreenToSkysphereDoc(params: {
  ndcX: number;           // [-1,1] 向右
  ndcY: number;           // [-1,1] 向上
  angles: SkyspherePreviewAngles;
  documentWidth: number;
  documentHeight: number;
}): { x: number; y: number };
```

内部实现（与 `skyspherePreview.ts:147-169` 逐行一致）：

```
tanHalfFovY = tan(FOV * π / 360)              // FOV = SKYSPHERE_PREVIEW_FOV_DEGREES
aspect      = documentWidth / documentHeight   // 必须用文档 aspect（= shader uniforms.projection.y），不是显示 rect aspect
px = ndcX * tanHalfFovY * aspect
py = ndcY * tanHalfFovY
len = hypot(px, py, 1)
local = (px/len, py/len, 1/len)
# pitch 再 yaw（与预览逆序一致）
pitchedY = local.y*cosPitch - local.z*sinPitch
pitchedZ = local.y*sinPitch + local.z*cosPitch
worldX = local.x*cosYaw + pitchedZ*sinYaw
worldZ = -local.x*sinYaw + pitchedZ*cosYaw
worldY = pitchedY
u = atan2(worldX, worldZ) / (2π) + 0.5         # [0,1)
v = acos(clamp(worldY,-1,1)) / π               # [0,1]
docX = u * documentWidth
docY = v * documentHeight
```

**坐标约定要点（易错）：**
- 屏幕 NDC 由 sphere 预览 surface 的 `getBoundingClientRect()` 计算：`ndcX = (clientX-left)/width*2-1`，`ndcY = 1-(clientY-top)/height*2`。
- aspect 必须取文档比（`documentWidth/documentHeight`），与 mesh shader uniforms 保持一致；否则绘画点与预览渲染错位。
- 因相机在球心，`local.z = 1/len > 0` 恒成立，始终命中前向半球，无需求交、无需处理相机后方。

单元测试（纯函数，易测、高价值）：
- 屏幕中心 `(0,0)` → `u≈0.5+yaw 贡献`，与预览渲染中心采样点一致。
- 正/逆 roundtrip：任取球面点 → mesh 正向映射到 NDC → `projectScreenToSkysphereDoc` 还原回同一 UV（容差内）。
- yaw=π/2 时中心点 u 偏移 0.25。

### 2. `eventToCanvasPoint` 注入（Phase A 核心）

在 `usePointerHandlers` 内新增一个解析函数，按当前模式返回坐标映射器：

```ts
// sphere 绘画激活条件
const sphereBrushActive =
  documentKind === 'skysphere' &&
  skysphereViewMode === 'sphere' &&
  isStrokeTool(currentTool);

const resolveEventToCanvasPoint = sphereBrushActive
  ? makeSkysphereEventToCanvasPoint({ skysphereSurfaceRef, getAngles, width, height })
  : pointerEventToCanvasPoint;
```

`makeSkysphereEventToCanvasPoint` 返回与 `pointerEventToCanvasPoint` **同签名** `(canvas, event, rect) => {x,y}` 的闭包：忽略传入的主 canvas rect，改用 sphere 预览 surface 的 rect + 实时 angles，调用 `projectScreenToSkysphereDoc`。

由于整条链路已把 `eventToCanvasPoint` 作为参数下发，只需把所有传参点从固定的 `pointerEventToCanvasPoint` 改为 `resolveEventToCanvasPoint`（Phase A 只影响 pointer 分支，native 分支不动）。压感、倾斜、时间戳等一律走原有 `parsePointerEventSample`，不受影响。

**为什么满足输入不变量：** 我们只改变"样本坐标如何计算"，样本仍照常进入 `UnifiedSessionRouterV3 + Gate`，`pendingPointsRef/inputQueueRef` 仍只由白名单入口写入。这正是"归一化输入会话"的合法职责。

### 3. Sphere 预览 surface 的事件模型改造

`SkyspherePreviewSurface` 当前对所有 pointer 事件 `preventDefault + stopPropagation`。改为按按键/工具分流：

- **右键（button 2）**：orbit 旋转，`stopPropagation`（保持现状，不触发绘画）。
- **笔 / 左键（button 0）且当前为 brush/eraser**：**不** `stopPropagation`，让事件冒泡到 `.canvas-container` 的 `onCanvasPointerDown/Move/Up`（即 `usePointerHandlers`）。配合 §2 的投影器，笔触即落到球面对应文档像素。
- 其余情况保持吞掉（sphere 视图下非绘画工具不做操作，符合设计约束）。

需要向 `usePointerHandlers` 注入 `skysphereSurfaceRef`（预览 surface DOM ref），供投影器读取 rect。角度提升到 viewport store 后由投影器 `getState()` 读取。

> 备选（若冒泡改造对现有 selection/pan 有副作用）：让 surface 直接把 paint 事件 forward 给 `handleRawPointerIngressEvents`/pointer handlers。优先采用冒泡方案（改动更小），实现时以回归测试验证 selection/pan 不受影响。

### 4. 实时绘画反馈（预览刷新）

现在预览仅在 `onRequestFrame` 后双 rAF 刷新。绘画时需要笔迹实时出现在球面：

- GPU 笔刷管线在 sphere 模式下照常把笔触累积并合成到 `gpuCanvasRef`（它在 sphere surface 之下，被投影采样）。无需 per-dab readback（符合 GPU-first）。
- 在 sphere 笔触**活跃期间**启动一个 rAF 循环：每帧 `onRequestSkyspherePreviewFrame()`（= `compositeAndRender`）→ `drawPreview()`（`copyExternalImageToTexture` 从 `gpuCanvas` 重采样球面）。笔触结束停止循环。
- 该循环挂在 stroke 开始/结束（可复用 `strokeStateRef`/`isDrawingRef` 观测，或由 surface 在 pointerdown/up 驱动）。

### 5. camera 角度状态提升

`viewport` store 新增：

```ts
skysphereCamera: { yaw: number; pitch: number };   // 默认 {0,0}
setSkysphereCamera(next): void;
```

`SkyspherePreviewSurface` 右键拖拽改为写 store；预览渲染与绘画投影都从 store 读同一角度，保证"所见即所画"。

## 分阶段实施

### Phase A：PointerEvent 路径的 3D 绘画（本任务核心，可独立交付）

1. 新增 `skysphereProjection.ts`（正/逆投影纯函数 + 单测），让 `skyspherePreview.ts` 反向 import 其逆投影，删除重复代码。
2. viewport store 提升 `skysphereCamera`；`SkyspherePreviewSurface` 读写 store。
3. `usePointerHandlers` 增加 `resolveEventToCanvasPoint`，sphere 绘画激活时注入球面投影器；接受 `skysphereSurfaceRef`。
4. `SkyspherePreviewSurface` 事件分流：右键旋转、笔/左键放行给容器绘画。
5. 活跃笔触期间的 sphere 预览 rAF 刷新循环。
6. 回归：Plane 模式绘画链路完全不变；普通 canvas 完全不受影响。

**Phase A 验收：** 在 sphere 视图用鼠标/笔单击与短笔触，笔迹准确出现在点击的球面位置，并写回 2D 文档（切回 Plane 可见）；实时可见；undo 生效。

### Phase B：连续笔触 correctness（seam + 极点）

1. **Seam-aware 插值**：相邻投影样本 `|Δu·W| > W/2` 判定跨 seam，在 u=0/1 处插入交点拆分线段，避免横贯条带。复用现有 `panoramaX` tiling wrap 在左右边缘复制 dab（`tilingDab.ts`），并确保 dab 发射时对 docX 取模到 `[0,W]`。
2. **极点保护**：`v` clamp 到 `[ε, 1-ε]`；靠近极点时抑制 u 抖动（如降低经度贡献或提高间距阈值），避免微动横扫经度。
3. 补测试：跨 seam 短笔触不产生全图条带；近极点笔触稳定。

### Phase C：native WinTab/MacNative 的 3D 绘画

1. native 样本携带 `physicalXPx/physicalYPx`（设备像素）。将其 `/DPR` 还原为 client 坐标 → sphere 预览 rect → 逆投影，得到文档像素，替换 native bootstrap/move 中的 `mappedCanvas` 映射（仅 sphere 绘画模式）。
2. 在此之前，sphere 模式笔触统一由 DOM pointer 路径驱动（Phase A 已满足）。
3. 补 trace/回归：WinTab 模式 sphere 笔触落点与 PointerEvent 模式一致。

## 验证

- `pnpm -s vitest run` 覆盖 `skysphereProjection`（正/逆 roundtrip、中心点、yaw 偏移）。
- sphere 预览 wiring 测试扩展：验证 sphere 绘画模式下 `eventToCanvasPoint` 被替换、右键仍旋转、笔事件放行。
- 手动：2048×1024 与 4096×2048 文档在 sphere 视图点涂/短笔触落点准确；跨 seam（Phase B）无条带；切回 Plane 正确写回。
- 回归：普通 canvas 与 skysphere Plane 模式绘画链路无变化（跑输入链路回归集合，见 AGENTS.md CI 必跑）。
- 按项目规则，改动 `src/**` 后执行 `code-change-verification`。

建议截图 artifacts：
- `artifacts/skysphere-paint/dot-front.png`（正前方单点落位）
- `artifacts/skysphere-paint/dot-yaw90.png`（旋转后落位一致）
- `artifacts/skysphere-paint/seam-stroke.png`（Phase B 跨 seam）

## 风险与置信度

**高置信度（Phase A）：** 逆投影已在 CPU 预览中验证、相机在球心免求交、`eventToCanvasPoint` 是现成注入缝、绘画写回 2D 复用全部现有语义。主要是接线工作，数学与管线风险低。

**中等风险（明确告知用户）：**
1. **事件冒泡改造**可能影响 sphere surface 上的现有 selection/pan/右键旋转交互；以回归测试兜底，必要时改用 forward 备选方案。
2. **实时刷新性能**：每帧 `compositeAndRender + copyExternalImageToTexture(全分辨率 2:1)`，4K（4096×2048）下可能有帧成本。若掉帧，可在活跃笔触期临时降采样预览纹理（仅预览，不影响写回文档分辨率），或限制刷新频率。
3. **Phase B seam/极点**是连续笔触的真正难点；Phase A 的点涂/短笔触已可交付价值，连续长笔触的完善依赖 Phase B。

**已知取舍：** 笔刷尺寸按文档像素定义，近极点屏幕笔迹会拉伸变形（位置仍准确）。这是 V2 明确接受项，V3 再评估屏幕恒定尺寸投影。

## 结论

先做 **Phase A**：抽共享投影函数 + 提升 camera 角度 + 注入 `eventToCanvasPoint` + surface 事件分流 + 活跃笔触预览刷新。即可实现"3D 球面点涂/短笔触准确落位并写回 2D"。

随后 **Phase B**（seam split + 极点保护）完善连续笔触，**Phase C** 打通 native WinTab/MacNative 路径。
