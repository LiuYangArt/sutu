# UE Skysphere Painting Mode Design

## 目标

为 Sutu 增加一个面向 Unreal Engine 天空球贴图的绘画模式。第一版只支持 SDR、sRGB、2:1 equirectangular PNG，不做 HDR、EXR、IBL 过滤和 cubemap 六面编辑。

核心目标：

- 用户可以从左上角菜单新建 UE Skysphere 文档。
- 文档尺寸固定使用 `2048 x 1024` 或 `4096 x 2048`。
- 平面绘画仍复用现有 Canvas 绘画链路。
- Skysphere 文档下，Tiling 改为只处理左右无缝。
- Skysphere 文档下，Tiling Preview 改为只显示左右接缝预览。
- 提供 3D Sphere 预览，可在平面画布和 3D 预览之间切换。
- 第一版不要求在 3D Sphere 上直接绘画，但设计上不要堵死后续扩展。

## 非目标

第一版不要做以下内容：

- HDR / EXR / Radiance HDR。
- cubemap 六面贴图绘画或六面导出。
- UE 材质自动生成。
- 环境光照、IBL、mipmap/filter 生成。
- 3D Sphere 上完整笔刷绘画。
- 8K 预设。
- 垂直方向 tiling。

## 用户入口

### 左上角菜单

在现有左上角主菜单中，将 `New Skysphere` 加在 `New` 下面。

建议顺序：

1. `New`
2. `New Skysphere`
3. `New Artboard`
4. `Open`

`New Skysphere` 打开新建窗口。可复用现有 `NewFilePanel`，但需要支持一个 preset-only 变体，避免暴露普通纸张、设备、方形贴图、自定义尺寸等无关选项。

### 新建窗口

Skysphere 新建窗口只显示：

- 标题：`New Skysphere`
- 尺寸预设：
  - `UE Skysphere 2K - 2048 x 1024`
  - `UE Skysphere 4K - 4096 x 2048`
- 背景：复用现有背景选项即可，默认 white。
- 操作按钮：`Cancel` / `Create`

不需要显示 orientation、自定义保存 preset、删除 preset。

### 快捷键

第一版不必给 `New Skysphere` 默认快捷键，避免快捷键膨胀。可以注册 command，但 `defaultBindings` 留空，`visibility` 可设为 `user`，让用户后续自行绑定。

建议 command：

- `file.newSkysphere`
- `titleKey: toolbar.menu.newSkysphere`
- `category: file`
- `contexts: ['global']`

## 文档类型与状态

需要给当前文档增加可识别的文档类型，建议新增：

```ts
type DocumentKind = 'canvas' | 'skysphere';
```

`useDocumentStore` 增加字段：

```ts
documentKind: DocumentKind;
```

默认值为 `canvas`。普通 `New`、打开旧文件、reset 后默认 `canvas`。通过 `New Skysphere` 创建的文档设为 `skysphere`。

`initDocument` 建议扩展：

```ts
initDocument({ width, height, dpi, background, documentKind })
```

其中 `documentKind` 可选，默认 `canvas`。

后续所有 skysphere UI 和行为都应通过 `documentKind === 'skysphere'` 判断，不要通过宽高 2:1 猜测。

## 顶部右侧视图切换

Skysphere 文档进入后，右上角工具区新增一个 `Plane / Sphere` 切换按钮。位置参考当前右上角视图控制区，放在截图红框位置。

行为：

- 仅当 `documentKind === 'skysphere'` 时显示。
- 默认进入 `Plane`。
- `Plane`：显示当前普通 2D canvas，可正常绘画。
- `Sphere`：显示 3D sphere 预览，使用当前合成图作为球面纹理。
- 切回 `Plane` 时恢复普通绘画体验。

建议状态单独放 UI store，例如：

```ts
skysphereViewMode: 'plane' | 'sphere';
```

不要放进文件格式第一版持久化，除非当前项目已有类似 UI 状态持久化约定。

## 3D Sphere 预览

### 是否引入 three.js

第一版建议不引入 three.js。

原因：

- 需求只是球体 mesh + texture + orbit camera，功能很小。
- 项目已有 WebGPU 主链路，引入 three.js 会增加包体、生命周期、GPU 资源管理和调试复杂度。
- 预览不需要材质系统、灯光、模型导入等高级能力。

建议直接实现轻量预览：

- 创建 sphere mesh。
- 使用当前 canvas 合成图作为 texture。
- fragment shader 采样 2:1 equirectangular。
- 简单 orbit camera：左键旋转，滚轮缩放，按钮重置视角。

### 贴图更新

MVP 可以在以下时机更新 3D 预览贴图：

- 打开 Sphere 视图时。
- 笔触结束后。
- 图层可见性/顺序/混合模式变化后。
- 手动刷新按钮。

不要每个 dab 都 readback。项目 GPU-first 规则要求实时绘画链路默认不做 GPU→CPU readback。预览贴图更新应复用现有 export/snapshot readback 能力，只在预览需要时触发。

如果能在 WebGPU 内直接把合成结果 copy 到预览 texture，则优先走 GPU 内路径；否则第一版可接受 stroke end 更新。

### 3D 直接绘画

第一版不做。原因：

- 球面命中点需要 ray-sphere intersection。
- 命中点要转 UV，再映射回 2:1 图像坐标。
- 连续笔触要处理背面遮挡、左右 seam 跨越、极点压缩。
- 笔刷半径在球面纬度上会变形，尤其靠近极点。
- Undo/history、selection、tiling、GPU commit 都要和现有 2D 管线对齐。

后续阶段可以做：

1. V2：3D 上点涂/短笔触，写回 2D equirectangular。
2. V3：完整连续 3D 笔触，做 seam split、极点保护、笔刷投影策略。

设计原则：即使在 3D 上画，最终也写入 2D equirectangular 文档，不维护独立 3D 纹理源。

## Skysphere Tiling 行为

现有普通 Tiling 是 X/Y 双方向无缝。Skysphere 模式下必须改成 X-only panorama wrap。

### 兼容性硬约束

本节所有 Tiling / Tiling Preview 行为变更只允许在 `documentKind === 'skysphere'` 时生效。普通 `canvas`、artboard inline canvas、旧文件、非 skysphere 文档必须保持现有 tiling 行为不变：

- 普通 canvas 的 `Tiling` 仍是 X/Y 双方向无缝。
- 普通 canvas 的 `Tiling Preview` 仍使用现有 3x3 预览逻辑和现有 GPU support 判断。
- 不允许为了 skysphere 改动破坏 `src/components/Canvas/__tests__/useBrushRenderer.tiling.test.ts` 中普通 tiling 的既有语义。
- 实现时必须先通过 `documentKind` 分支解析 wrap/preview mode，不允许全局替换现有 tiling 行为。

### 绘画规则

当：

- `documentKind === 'skysphere'`
- `tilingEnabled === true`

则 dab 只在左右边缘复制：

- 接近左边缘时，在右边缘生成副本。
- 接近右边缘时，在左边缘生成副本。
- 不处理 top/bottom。

不要把 skysphere 的顶部/底部当成普通 tile 上下平铺。equirectangular 的 Y=0/Y=height 是球面极点，不是无缝重复边。

### 建议抽象

把现有 boolean tiling 抽象为 wrap mode：

```ts
type CanvasWrapMode = 'none' | 'tileXY' | 'panoramaX';
```

解析规则：

```ts
function resolveCanvasWrapMode(documentKind, tilingEnabled): CanvasWrapMode {
  if (!tilingEnabled) return 'none';
  return documentKind === 'skysphere' ? 'panoramaX' : 'tileXY';
}
```

然后将现有 `computeTilingReplicaPositions` 改为支持 `wrapMode`，或新增 `computeWrappedDabReplicaPositions`。

当前相关入口：

- `src/components/Canvas/tilingDab.ts`
- `src/components/Canvas/useBrushRenderer.ts`
- `src/components/Canvas/brushRenderer/processPoint.ts`
- `src/components/Canvas/brushRenderer/finalizeStroke.ts`

GPU brush shader 中已有 repeat wrap 采样逻辑，但 dab 复制入口仍要保证 skysphere 只做 X 方向副本。

## Skysphere Tiling Preview

### 目标

Skysphere 模式下，Tiling Preview 不再显示 3x3。只显示左右接缝，用于检查横向无缝。

推荐视觉：

```text
[left seam preview] [main canvas] [right seam preview]
```

左右 preview 不必完整显示一整张 4096 宽副本。为了避免 GPU 预览超预算，建议只显示左右边缘局部。

### 推荐 preview 宽度

对 `2048 x 1024` / `4096 x 2048`，建议左右 preview 宽度使用：

```ts
previewSideWidth = clamp(width * 0.25, 256, 1024)
```

也可以第一版固定为 `min(width * 0.25, 1024)`。

效果：

- 2048 宽：左右各 512 px。
- 4096 宽：左右各 1024 px。

这样总显示宽度约为：

- 2048 主图：`512 + 2048 + 512 = 3072`
- 4096 主图：`1024 + 4096 + 1024 = 6144`

比完整三联图 `width * 3` 更安全。

### GPU 能力担忧

当前 4K tiling preview 不可用，是因为普通 3x3 tiling preview 等效显示面积过大。Skysphere 只做左右局部 preview，可显著降低预算。

不要沿用 `3 x 3` 的 GPU 支持判断。需要新增 panorama preview 的支持判断，例如：

```ts
evaluateGpuPanoramaPreviewSupport({
  width,
  height,
  sidePreviewWidth,
  maxTextureDimension2D,
})
```

判断维度至少应包括：

- `displayWidth = width + sidePreviewWidth * 2`
- `displayHeight = height`
- `displayWidth <= maxTextureDimension2D`
- `displayHeight <= maxTextureDimension2D`

如果仍超过 GPU 能力：

- 禁用 Skysphere Tiling Preview 按钮。
- toast 明确说明当前设备无法开启 panorama preview。
- 不要静默 fallback 到 3x3 或 CPU 大图。

### 预览绘制逻辑

CPU fallback 可新增类似：

```ts
drawPanoramaTilingPreviewFrame({ ctx, source, width, height, sidePreviewWidth })
```

绘制顺序：

1. 左侧 preview：取 source 右边 `sidePreviewWidth` 区域，画到左 preview。
2. 中间：画完整 source。
3. 右侧 preview：取 source 左边 `sidePreviewWidth` 区域，画到右 preview。

这比画完整左右副本更省。

GPU path 则在 display/composite pass 中支持 panorama preview offsets/crops，不要复用 3x3 offsets。

## Toolbar 行为变化

当前 toolbar 中 `Tiling` 和眼睛按钮位于 brush toolbar。Skysphere 模式下保留入口，但含义改变：

- 按钮仍叫 `Tiling` 可以接受，但 tooltip 应变为 `Horizontal seamless tiling` 或 `Skysphere horizontal tiling`。
- 眼睛按钮 tooltip 改为 `Preview horizontal seam`。
- 视觉上仍和普通 tiling 共用位置，减少 UI 学习成本。

现有相关文件：

- `src/components/Toolbar/BrushToolbar.tsx`
- `src/locales/en-US.json`
- `src/locales/zh-CN.json`
- `src/stores/tool.ts`
- `src/stores/tool/schema.ts`

注意：不要在 skysphere 模式下隐藏 tiling 按钮。用户仍需要它，只是语义变为左右无缝。

## 导出规范

第一版可以复用现有 Quick Export，但建议增加 skysphere 校验/提示：

- 文档必须是 `2:1`。
- 推荐 PNG。
- 色彩按当前 SDR sRGB。
- 文件命名可建议 `*_skysphere_4096x2048.png`。

如果导出时发现 `documentKind === 'skysphere'` 但宽高不是 2:1，应显示错误或确认提示。由于 New Skysphere 只允许两个固定尺寸，正常不会触发。

## 文件保存与兼容

需要让 `.sutu` 或当前项目文件格式保存 `documentKind`。旧文件没有该字段时默认 `canvas`。

必须避免通过尺寸自动识别：很多普通图也可能是 2:1。

如果当前持久化结构暂无 document metadata，可新增最小 metadata 字段，例如：

```ts
metadata: {
  documentKind?: 'canvas' | 'skysphere'
}
```

迁移规则：

- 缺失 metadata：`canvas`
- 缺失 documentKind：`canvas`
- 非法 documentKind：let it crash 或在 schema migration 中明确报错并阻止加载，不要 silent fallback。

## 实施建议顺序

### Phase 1：文档类型与新建入口

1. 增加 `documentKind` 状态。
2. `New Skysphere` 菜单项。
3. `NewFilePanel` 支持 skysphere preset-only 模式，或新增轻量 `NewSkyspherePanel`。
4. 创建 `2048x1024` / `4096x2048` 文档。
5. 保存/打开时保持 `documentKind`。

### Phase 2：Panorama X Tiling

1. 新增 `CanvasWrapMode`。
2. 将现有 tiling dab 复制改为 `tileXY` / `panoramaX`。
3. Skysphere 下 `Tiling` 只复制左右边缘。
4. 补测试：普通 canvas 仍 X/Y 复制；skysphere 只 X 复制。

### Phase 3：Panorama Tiling Preview

1. 新增左右局部 preview 计算。
2. 新增 GPU support 判断，不复用 3x3 tiling limit。
3. CPU fallback 支持左右局部 preview。
4. GPU path 支持左右局部 preview。
5. 超预算时禁用 preview 并 toast。

### Phase 4：Plane / Sphere 预览切换

1. 右上角只在 skysphere 文档显示切换按钮。
2. 实现 Sphere preview canvas。
3. 贴图在打开预览、笔触结束、图层变化后更新。
4. 添加 reset camera、drag orbit、wheel zoom。

### Phase 5：导出体验

1. Quick Export 对 skysphere 增加 2:1 校验。
2. 默认推荐 PNG。
3. 可选增加 `Export UE Skysphere PNG` 菜单项。

## 测试要求

最小测试集：

- `New Skysphere` 菜单项打开正确面板。
- 只能创建 `2048x1024` 或 `4096x2048`。
- 创建后 `documentKind === 'skysphere'`。
- 普通 canvas 下 tiling 仍是 X/Y。
- 普通 canvas 下 tiling preview 仍是现有 3x3 行为。
- skysphere 下 tiling 只复制左右。
- skysphere preview 不使用 3x3 offsets。
- `4096x2048` panorama preview support 判断不应直接套用现有 4K 3x3 禁用逻辑。
- 打开旧文件缺失 `documentKind` 时按 `canvas` 处理。

建议验证命令：

```bash
pnpm typecheck
pnpm -s vitest run src/components/Canvas/__tests__/useBrushRenderer.tiling.test.ts
pnpm -s vitest run src/gpu/tilingPreviewLimits.test.ts
```

如果修改 `src/**`，按项目规则最终运行：

```bash
pnpm verify:code-change
```

## 关键约束

- 不要引入 HDR。
- 不要引入 8K preset。
- 不要把 skysphere 上下边缘做 tiling。
- 不要让 skysphere 的 tiling/preview 改动影响普通 canvas。
- 不要通过 2:1 尺寸猜测 skysphere，必须用 `documentKind`。
- 不要为了 3D preview 在绘画实时链路增加 GPU readback。
- 不要引入 three.js，除非后续明确需要复杂 3D 能力。
- 不要 silent fallback；超预算、缺能力、非法状态要明确报错或禁用。
