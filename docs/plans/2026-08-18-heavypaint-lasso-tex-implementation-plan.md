# HeavyPaint Lasso Tex 集成方案

> **已否决：不得用于实现。** 该方案错误地把 Lasso Tex 建模为 Selection mask 完成后的填充，不能表达 HeavyPaint `accumulate=true` 的实时绘画语义。后续唯一实施依据为 [HeavyPaint Lasso Tex 第二次重建方案](./2026-08-18-heavypaint-lasso-tex-rebuild-plan.md)。

> 日期：2026-08-18  
> 状态：已否决；不得作为实现依据
> 目标：在 Sutu 现有 Lasso 工具中加入 HeavyPaint 风格的颗粒纹理填充，最终像素效果与参考实现一致，同时保留 Sutu 的选区、历史记录和 GPU-first 架构。

## 1. 结论

推荐把它作为现有 Lasso 的一种“填充结果”，不新增独立工具，也不重写拉索输入。

目标数据流：

```text
现有 Lasso 手势 / Alt 多边形 / Spline 编辑
  -> 现有 selection path
  -> 现有 selection mask（NONZERO、自交、羽化和布尔运算仍由选区系统负责）
  -> 新的 Lasso Tex GPU 分块合成
  -> 现有 tile history / dirty rect / CPU 同步 / 缩略图 / 合成
```

不建议照搬 HeavyPaint 的 `libtess + Delaunay` 三角网格。Sutu 已经有准确的像素选区遮罩，Lasso Tex 的 UV 又是画布坐标的仿射变换；在该预设中 `cjP=0`、`prSz=false`、`prOp=false`，所以三角形内部没有必须靠顶点插值保留的非线性属性。用遮罩裁切全屏纹理可以得到相同的内部采样结果，并且直接复用羽化、布尔选区、自交处理和分块渲染。

## 2. 当前能力与复用边界

### 2.1 可以直接复用

| 现有能力 | 位置 | 用法 |
| --- | --- | --- |
| Lasso 输入、Alt 多边形、混合段、长按 Spline | `src/components/Canvas/useSelectionHandler.ts`、`splineStroke/*` | 原样保留，不新增输入旁路 |
| 选区遮罩、自交填充、布尔运算、羽化 | `src/stores/selection.ts`、`selectionGeometry.ts`、`selectionMaskOperations.ts` | 作为纹理填充的裁切遮罩 |
| 自动填充提交时机和临时预览锁存 | `useCanvasSelectionToolRuntime.ts`、`useCanvasSelectionRuntime.ts` | 扩展填充快照，不另建工具会话 |
| GPU tile、dirty rect、历史前后快照、回读同步 | `useCanvasGpuFillAndGradientCommit.ts`、`gpuCanvasRendererColorEffects.ts` | 扩展现有 selection-fill contract |
| Fan Brush 的纹理上传、缓存、采样器和 uniform 组织方式 | `src/gpu/fanBrush/FanBrushPipeline.ts` | 提取/复用资源管理模式，不复用 Fan 的绘制生命周期 |
| Fan Brush 的同源噪声思路和 `vibrantColorDelta` | `FanBrushPipeline.ts` | 噪声 RG 做 UV 扭曲，RGB 做色云 |
| 预乘 alpha over 的逐笔叠加 | 现有 selection fill 合成 | 每次完成一个套索只提交一次；多笔自然累积 |

### 2.2 不能直接复用

1. Fan 的 `buildFanBrushTriangles` 是“首点为中心”的扇面，不能处理非凸、自交拉索。
2. Fan shader 中的 `progress`、压力频率、刷毛拖尾、径向淡出都绑定扇形笔触，不能带入 Lasso Tex。
3. Fan 的 `charcoal-taper` 是排线 alpha，不是 Lasso Tex 所需的径向稀疏颗粒。
4. 当前 Fan 的彩色噪声资源与 HeavyPaint 的 `noise_color_blur.webp` 尺寸和内容均不同，不能视为像素等价资源。
5. 当前 Fan 只有“噪声色云”，没有 HeavyPaint Lasso Tex 的独立整笔 `cjS` 色偏移；这部分需要新增确定性 uniform。
6. 通用 Brush Pattern 只能提供普通图案，不能自动表达“径向 alpha + 超大局部 UV + 低频扭曲 + 整笔色偏”的完整预设，因此第一版不接通用 PatternPicker。

## 3. HeavyPaint 对齐规格

以下参数以 2026-08-18 重新抓取的 HeavyPaint 当前源码为准，与 2026-08-12 研究文档一致：

| 项目 | 对齐值 |
| --- | --- |
| 颗粒纹理 | `radialGradientGrainy`，485×485，主要信息在稀疏 alpha，NEAREST |
| 彩色噪声 | `noise_color_blur`，720×720，LINEAR + MIRRORED_REPEAT |
| 纹理局部坐标 | 锚点为套索末点；方向为最后 5 个有效线段的单位方向平均 |
| 基础 UV 尺度 | `lassoTexSize * 10` |
| 二次缩放 | `txX=-2.21`、`txY=-3`，再除以 `1 + 0.45 * abs(dA)` |
| 纹理边界 | clamp，并内缩半个 texel；不是 repeat |
| 扭曲 | `dA=0.54`，噪声频率 `dX=0.022`、`dY=0.026` |
| 每笔噪声偏移 | `rtO=0.2`，由稳定 stroke seed 产生 |
| 色云 | `dC=0.29 * clM(0.44) * 0.5 = 0.0638`，shader 内再乘 6 |
| 整笔色偏 | `cjS=1 * 0.44 * 0.5 = 0.22`，`cjV=2` |
| 点色偏 | `cjP=0` |
| 透明度压力 | 关闭 |
| 湿混 | 关闭 |
| 混合 | 普通 alpha over；一次手势只提交一次，多次手势逐笔累积 |

实现时必须使用确定性 seed，保证创建中预览、最终提交以及相同输入重放得到相同纹理和色彩。不要用当前帧时间在每次重绘时重新随机。

## 4. GPU 方案

### 4.1 扩展填充契约

把当前仅支持 `color + opacity` 的填充配置改成明确的判别类型：

```text
SolidSelectionFill
  kind: solid
  color, opacity

LassoTextureSelectionFill
  kind: lasso-texture
  color, opacity
  size
  origin
  direction
  strokeSeed
  presetId: heavypaint-lasso-tex
```

`origin/direction/strokeSeed` 必须在手势完成前锁存，不能在异步 mask 完成后从已经变化的 UI 或路径重新读取。历史仍记录最终 tile，不新增格式迁移或兼容层。

### 4.2 Shader

在现有 selection-fill tile pass 上增加纹理分支，或拆成同一模块内的两个专用 pipeline；优先专用 pipeline，避免纯色填充承担无关绑定。

每个片元：

1. 读取全局画布坐标和 selection mask。
2. 用锁存的 `origin + direction` 计算局部 UV。
3. 应用 `size*10`、负轴缩放、distortion scale 和半 texel clamp。
4. 用稳定 seed 偏移低频彩色噪声。
5. 噪声 RG 扭曲颗粒纹理 UV。
6. 基色加入同一噪声 RGB 的 vibrant 色云，再加入一次整笔 vibrant 色偏。
7. `srcAlpha = opacity * selectionMask * grainAlpha`。
8. 与目标 tile 做与现有纯色 fill 相同的 straight-alpha 合成。

此方案保持 GPU-first；提交路径继续只回读已修改 tiles，以满足当前 CPU canvas、缩略图和历史一致性要求。

### 4.3 资产

新增 Lasso Tex 专用的两张本地资产：径向颗粒 alpha 和彩色低频噪声。资产应使用项目可发布、来源清晰的生成版本，并建立特征测试：尺寸、alpha 分布、采样模式和固定 UV 样本。不要直接把 Fan 的两张资源重命名复用。

GPU 的加载、缓存、销毁和 sampler 创建应复用 Fan Brush 已验证的模式，但抽成小型通用纹理资源层时只提取真实共性，不移动 Fan 几何或 stroke accumulator 代码。

素材获取按以下优先级执行：

1. **逆向参考特征**：下载 HeavyPaint 原始贴图仅用于研究和视觉对照，不提交仓库。测量尺寸、颗粒密度、径向衰减、alpha 直方图、噪声频谱、RGB 通道相关性和边缘连续性，形成可验证的目标规格。
2. **程序化生成原创等效资产**：
   - 径向颗粒纹理由确定性随机颗粒乘径向概率场生成，精确控制 alpha 分布、中心到边缘的密度变化和随机种子。
   - 彩色噪声由确定性的多尺度 RGB 噪声生成，再处理为适配 `MIRRORED_REPEAT` 的连续边缘，精确控制低频尺度、通道均值和色偏范围。
   - 生成脚本、参数和 seed 随资产一并保留，使结果可重建、可审计、可做像素回归。
3. **Yunwu 辅助校准**：仅在程序化结果过于规则、缺少自然质感时，使用 `yunwu-image-gen` 生成候选或参考底图。生成结果不能直接进入产品，必须经过通道重构、无缝化、alpha/频谱统计校准和固定样本验证。Yunwu 不作为必需构建步骤，也不作为运行时依赖。

最终选择以 HeavyPaint 对照图上的渲染结果为准，而不是以单张纹理缩略图的相似度为准。若 Yunwu 候选不能满足精确 alpha、无缝边界、稳定 seed 或通道统计要求，直接弃用，不为其增加运行时补偿。

## 5. UX 设计

### 5.1 工具入口

不新增左侧工具和快捷键。继续使用现有 Lasso（`S`），在现有 SelectionToolbar 中增加“结果”选择：

- 仅选区：当前默认行为。
- 纯色填充：承接当前“自动填充选区”。
- 颗粒纹理：新 Lasso Tex。

矩形/椭圆 Select 继续显示当前纯色自动填充，不显示 Lasso Tex。只有 Lasso 显示第三种结果，避免把 HeavyPaint 的运笔方向语义硬套到矩形工具。

选择“颗粒纹理”后仅显示两个常用控制：

- 不透明度：复用现有填充不透明度。
- 纹理尺寸：独立持久化，不与 Brush size 暗中联动；支持滑条和可编辑数值。

首版提供一个锁定参数的 `HeavyPaint Lasso Tex` 预设，不显示 distortion、color noise、cjS 等高级参数。这样更容易建立视觉基线，也避免把研究参数过早变成公共设置面板。

### 5.2 行为

- freehand、Alt 多边形、freehand/polygonal 混合段、Spline 编辑都走同一填充出口。
- 当前“完成后保留选区和蚂蚁线”的 Sutu 语义继续保留；本阶段只对齐绘制像素，不把 Lasso 改成另一套无选区的画笔工具。
- 羽化默认 0 时对齐 HeavyPaint；用户主动设置羽化后属于 Sutu 扩展效果，不纳入像素一致基线。
- Shift/Ctrl 的选区布尔结果仍以最终 selection mask 为准，纹理只在最终 mask 内出现。
- 图层锁定、隐藏、GPU 丢失等失败行为沿用当前自动填充：不产生半条历史，不留下错误预览，并给出明确错误。

### 5.3 创建中预览

最终方案需要 GPU 纹理预览，不能长期保留当前 Canvas 2D 纯色预览冒充最终效果。

分两步交付：

1. 最小端到端先保证抬笔后的最终 tile 像素正确；创建中继续显示轮廓，不显示误导性的纯色填充。
2. 在同一填充 shader 上增加临时 preview target：每次路径变化从手势开始快照重绘当前完整形状，只合成到显示层，不写图层和历史。抬笔时清理 preview，再执行一次正式 commit。

这与 HeavyPaint 的“每次移动从起笔快照恢复后重画完整套索”语义一致，避免 pointermove 每帧反复累加而让颗粒越来越黑。

## 6. 预计修改范围

| 范围 | 预计文件/资源 |
| --- | --- |
| 设置与 i18n | `src/stores/settings/schema.ts`、`defaults.ts`、`normalizers.ts`、`src/locales/en-US.json`、`zh-CN.json` |
| Toolbar | `src/components/Toolbar/SelectionToolbar.tsx`、`Toolbar.css` |
| 手势快照 | `useCanvasSelectionRuntime.ts`、`useCanvasSelectionToolRuntime.ts`、相关 shared types |
| 填充契约 | `layerOperations/types.ts`、`src/gpu/types.ts`、`useLayerOperations.ts` |
| GPU 提交 | `useCanvasGpuFillAndGradientCommit.ts`、`GpuCanvasRenderer.ts`、`gpuCanvasRendererColorEffects.ts`、uniform helpers |
| Shader | 新增专用 Lasso Tex WGSL，保留现有纯色 shader |
| 资源 | `src/assets/lasso-texture/` 下两张专用生成资产 |
| 预览 | `SelectionOverlay.tsx` 只负责轮廓；GPU renderer 增加临时纹理预览接口 |
| 测试 | 几何方向、UV、seed、shader 合成、tile 边界、历史、UI、E2E 视觉基线 |

## 7. 实施顺序

### Phase A：参数与纯函数

1. 定义 Lasso Tex preset 和持久化的填充结果/尺寸。
2. 从原始 path 计算末点、最后 5 段方向、稳定 seed 和 dirty rect。
3. 加入 UV 与颜色数学的 CPU 对照测试。
4. 加入两张专用纹理及资产特征测试。

完成标准：固定输入能稳定得到与 HeavyPaint 参数公式一致的 origin、direction、UV、噪声偏移和整笔色偏。

### Phase B：最终提交闭环

1. 扩展 selection fill contract。
2. 增加专用 tile pipeline/shader。
3. 接入当前 mask、tile history、dirty tile readback 和合成。
4. Toolbar 增加结果与尺寸控制。

完成标准：一次套索只产生一条可撤销历史；重复套索能逐笔累积；纯色填充不回归。

### Phase C：实时预览

1. 锁存手势开始状态和 seed。
2. 当前 path 生成临时 mask/preview，完整重绘而非增量叠加。
3. 抬笔、取消、切工具、窗口失焦和 GPU 丢失时统一清理。

完成标准：预览与提交无明显跳变，移动过程中同一位置的颗粒不会因帧数增加而变黑。

### Phase D：视觉校准

使用相同画布尺寸、底色、前景色、Lasso Tex size、opacity、路径和 seed，在 HeavyPaint 与 Sutu 导出 PNG，对比：

- 轮廓覆盖范围和自交区域。
- 粒子密度、硬边和径向衰减。
- UV 朝向、末点锚定和大尺度 wash。
- 低频形变与色云的空间相关性。
- 整笔色偏幅度。
- 2、5、10 次重复叠涂后的 alpha/颜色分布。

输出原图、差分图和统计到 `artifacts/lasso-tex-parity/`。只有最终像素通过基线后才调整交互细节。

## 8. 最小必要验证

实现后只运行一次适当的最高层验证，并保留 artifacts：

1. 纯函数单测：末端方向退化、短路径、重复末点、确定性 seed、负 UV 缩放。
2. GPU 单测：空/软边 mask、透明/已有像素 tile、tile 边缘、dirty rect 外像素不变、重复累积。
3. 行为测试：freehand、Alt polygonal、混合段、Spline、取消、锁定图层、undo/redo、纯色填充回归。
4. 入口回归：Lasso 输入仍只走现有 selection handler，不新增 keydown 或原生输入旁路。
5. `pnpm verify:standard`；若修改范围触发更高门禁，则只运行 `pnpm verify:strict`。
6. 内置浏览器做本地 Web 视觉验证，保存参考、Sutu 和差分图。

## 9. 风险与失败处理

| 风险 | 处理 |
| --- | --- |
| 参考资产版权/发布来源不清 | 使用可发布的生成资产，并用统计特征校准，不直接提交抓取文件 |
| Canvas 2D 选区边缘与 HeavyPaint tessellation 有亚像素差 | 先分离“内部材质差异”和“边缘 raster 差异”；必要时只替换 mask 栅格器，不改变 Lasso 输入 |
| 创建中 mask 生成过慢 | preview 使用降采样/局部 mask；最终提交继续用完整 selection mask，不牺牲最终质量 |
| 异步 mask 完成后 UI 设置已变化 | 起笔/提交前锁存不可变 fill snapshot |
| 纹理加载失败 | 阻止提交并清理 preview；不退化为纯色或静默 fallback |
| GPU 提交或回读失败 | 复用当前 discard history 和错误提示；不得留下部分 tile |
| Spline/布尔操作丢原始运笔末端方向 | 方向和 seed 在原始创建 path 阶段锁存；最终 mask 仅负责裁切 |

## 10. 实施前需要固定的验收基线

不阻塞架构，但实现开始前应记录一组明确参考：HeavyPaint 的画布尺寸、前景色、背景/已有图层内容、Lasso Tex size、opacity、Jitter、路径和重复次数。没有这些固定输入，“视觉一致”只能主观判断，无法稳定回归。

默认建议基线：2048×2048 透明画布、固定前景色、`size=200`、`opacity=1`、`clM=0.44`、feather=0，并准备简单凸形、凹形、自交形、短末段和重复叠涂五组路径。
