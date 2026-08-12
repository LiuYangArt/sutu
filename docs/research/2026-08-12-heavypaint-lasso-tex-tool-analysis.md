# HeavyPaint 3 Lasso Tex 工具分析

> 分析日期：2026-08-12 · 对象：[HEAVYPAINT 3](https://www.heavypaint.com/hp3-3/)（纯浏览器 WebGL2 绘图应用）
> 取证方式：前端源码未压缩，可直接读取 `https://www.heavypaint.com/hp3-3/scripts/*.js`；本文行号基于 2026-08-12 抓取的版本。姊妹篇：[Fan Charcoal 笔刷分析](./2026-08-12-heavypaint-fan-charcoal-brush-analysis.md)。

## 结论速览

Lasso Tex 是"**自由套索轮廓 + 纹理填充**"工具：

**手绘闭合轮廓 → libtess 三角剖分 + Delaunay 边翻转优化 → 笔画对齐的局部 UV 坐标系 → 超大尺度颗粒纹理填充 → accumulate 混合直接写入图层**。

- 一条笔画 = 一个任意形状（可自交）的填充多边形，一次 draw call
- 纹理锚定在"笔画尾部坐标系"，尺度远超轮廓本身 → 填充呈现流动的渐变色 wash，而非贴图平铺
- 颜色抖动 = 整笔随机色调（cjS）+ 低频噪声色云（dC），与形变共用同一噪声场
- 稀疏颗粒 alpha 贴图 + accumulate 混合 → 反复涂抹可堆积颗粒密度（炭笔/喷枪手感）

## 一、预设参数

定义于 `scripts/state.js:1865`（注意源码中有重复键，JS 语义**后者覆盖前者**，下表为生效值）：

```js
lassoTex: {
  name: 'Lasso Tex',
  sh: 4,                            // shapes.lasso
  tx: 'radialGradientGrainy.webp',  // 覆盖了前面的 'noiseSwirly.webp'
  tp: 0,                            // 普通绘制（非涂抹/液化）
  accumulate: true,                 // 累积混合，直接写入图层 fb
  dA: 0.54,                         // Distortion：噪声形变（后者覆盖 1）
  dX: 0.022, dY: 0.026,             // 噪声频率：超低频（后者覆盖 3/3）
  dC: 0.29,                         // Color Noise（后者覆盖 1）
  cjP: 0,                           // 每顶点颜色抖动：关闭
  cjS: 1,                           // 整笔颜色抖动：全开
  txX: -2.21, txY: -3,              // 负值纹理尺度 = 双轴镜像采样
  clM: 0.44,                        // 全局颜色抖动乘子（Jitter 滑杆）
  rtO: 0.2,                         // 每笔噪声场偏移
  bl: 0, smU: 1,
  colorJitterDecayInternal: 0,      // 抖动不沿笔画衰减
  prSz: false,                      // 贴图尺度不随压感
  toolTextureAntialias: false,      // NEAREST 采样，保留硬颗粒
  wetness: 0,                       // 干介质，单 pass
  smoothSmudge: true,               // tp=0，实际不生效
}
```

同族预设对比：`lasso`（`state.js:2054`，`square.webp` + rpX/rpY 平铺，纯色块套索）；`lassoFiber`（`state.js:2068`，`rake.webp` + `cjP:1` 每顶点抖动，纤维质感）。

## 二、几何管线：从手绘轮廓到三角形网格

### 2.1 输入采集（`scripts/strokeFactory.js:375-389`）

`sh === shapes.lasso` 时每个指针点直接 push 进 `pl/pr/ps`；`pd`（位移）只对 blur 类工具有意义，绘制模式下恒为 0。套索与选区共用同一形状代码（选区走 `previewSelectionLasso` 分支）。

### 2.2 三角剖分（`scripts/twgl.js:6265-6396`）

每次重绘对整个轮廓重新剖分：

```js
const contour = []
for (let i = 0; i < srcPl.length; i += 2) {
  contour.push(srcPl[i], srcPl[i + 1], srcPs[i / 2] ?? 1, i / 2)  // x, y, pressure, pointIndex
}
const winding = libtess.windingRule.GLU_TESS_WINDING_NONZERO
const tessed = refineDelaunay(triangulate([contour], winding, 2), 4)
```

- **libtess**（GLU tessellator 的 JS 移植，`libraries/triangulate.js:48`）：`NONZERO` 环绕规则容忍自交轮廓——手绘套索几乎必然自交，这是健壮填充的关键
- **refineDelaunay**（`triangulate.js:80`）：对剖分结果做 Lawson 边翻转（外接圆测试），把瘦长三角形翻成接近等边的 Delaunay 网格。**不新增顶点**，只改善三角形质量——因为 pressure/index 是逐顶点属性并跨三角形插值，三角形形状越好，颜色/压力渐变越平滑
- 输出 stride-4 顶点：`(x, y, pressure, pointIndex)`，最终按通用 8-float 布局交错（disp 补 0）

### 2.3 笔画对齐的 UV 坐标系（`twgl.js:6334-6379`）

这是 Lasso Tex 纹理"跟着笔画走"的核心：

```js
// 方向 = 最后 5 个点的平均位移方向；法线 = 垂直方向
const nX = -dirY, nY = dirX
const originU = curX * dirX + curY * dirY   // 锚点 = 笔画当前终点
const originV = curX * nX + curY * nY
const uvScale = Math.max(size * 10 || 1, 1e-6)  // size = 笔刷 sz
const density = Math.pow(2, stroke.subd || 0)   // lassoTex subd=0 → 1
// 每个网格顶点：
const u = 0.5 + (lu / uvScale) * density
const v = 0.5 + (lv / uvScale) * density
```

UV 定义在一个**锚定于笔画终点、对齐最近拖动方向**的局部坐标系里，`size*10` 像素对应一个完整 UV 单位（sz=200 时 2000px）。

### 2.4 fragment 中的二次缩放（`scripts/shaders.js:278-286`）

```glsl
float distScale = 1.0 + 0.45 * abs(dA);            // ≈ 1.243
vec2 txFit = vec2(txX, txY) / distScale;           // ≈ (-1.78, -2.41)
vec2 scaledCenteredUV = (uv - center) / (txFit * texPr) + center + vec2(-txOffsetX, txOffsetY);
```

两级缩放叠加后，**一个纹理平铺 ≈ 3560 × 4820 像素**（sz=200 时），且双轴镜像（负尺度）。套索轮廓通常只有几百像素 → 整个形状只覆盖径向贴图的一小块区域，填充呈现大面积柔和渐变，而不是可辨的贴图重复。`rpX/rpY = false` → 边缘钳制（含 1.5px 内缩防串色）。

## 三、贴图：径向颗粒场

`radialGradientGrainy.webp`（485²）：RGB 接近纯白，**有效信息全在 alpha 通道**——中心密、边缘疏的随机颗粒点阵（实测 alpha 均值仅 ≈14/255，属极稀疏喷洒）。该贴图同时列入 `pixelatedTextures`（`tools.js:129`），配合 `toolTextureAntialias:false` 的 NEAREST 采样，保持颗粒硬边不糊。

最终不透明度（`shaders.js:322`）：

```glsl
float alpha = mix(texCol.a * v_op * screenCol.a, 1.0 * v_op, igA);  // igA=0 → texCol.a 主导
```

即填充区域内部也是稀疏颗粒状的半透明点，而不是实心色块——这是"Tex"的颗粒手感来源。

## 四、噪声场：低频形变 + 同源色云

与 Fan Charcoal 共用 `noise_color_blur.webp`（720² RGB 噪声，`MIRRORED_REPEAT + LINEAR`），但采样参数完全不同：

```glsl
// finalUV = (dX, dY) = (0.022, 0.026)：prDx/prDy 默认 0，不随压感
vec4 noiseColor = texture(u_noiseT, uv * finalUV + noiseOffset);
```

整个形状的 UV（0~1）只扫过噪声贴图约 **2.2%** 的区域 → 等效超低频噪声，得到的是大范围平滑起伏而非颗粒：

- **形变**：`distortedUV = scaledCenteredUV + dist * dA * 2.0`，`dA=0.54` → UV 最大偏移 ±0.54，把径向渐变揉成流动的云状扭曲
- **每笔偏移**：`noiseOffset = u_randomOffset * rtO`（rtO=0.2）→ 每条笔画采样噪声场的不同位置，笔笔不同
- **同源色云**：见下节 `dC`

## 五、颜色抖动算法

沿用全系统一的抖动框架（详见 [Fan Charcoal 分析](./2026-08-12-heavypaint-fan-charcoal-brush-analysis.md) 第三节），Lasso Tex 的有效配置：

| 通道 | 生效值（含 `clM=0.44 × 0.5` 缩放） | 效果 |
| --- | --- | --- |
| `cjP` 每顶点 | 0 | 关闭 |
| `cjS` 整笔 | `1 × 0.22 = 0.22` | 每条笔画整体向一个随机 vibrant 色调偏移 22%——"笔笔颜色略有不同" |
| `dC` 噪声色 | `0.29 × 0.22 = 0.064`（shader 内 ×6 → 幅度 ≈ ±0.38） | 低频 vibrant 色云，**与形变同一噪声采样** → 色彩起伏严格贴合形状扭曲 |
| `txC` 贴图混色 | `1 × 0.22 = 0.22` | `colBase = lerp(纯色, 纯色×贴图RGB, 0.22)`，贴图近白 → 轻微明度调制 |
| `yMix` 衰减 | `colorJitterDecayInternal=0` → 恒 1 | 抖动在笔画内均匀分布 |

两点 lasso 专属细节：

- 顶点子种子用位置而非位移（`shaders.js:111-113`）：`u_shape == 4.0` 时 `pointRandSeed = u_randomOffset + a_position.xy * 0.137 + ...`——因为 lasso 顶点是剖分产物，没有逐点 disp 语义
- `cjS` 的随机源是 `random2dTo3d(u_randomOffset)`，整笔一个常量，在 vertex shader 里混入 `v_color`，开销为零

## 六、渲染管线

- `shouldAccumulate` 命中（`accumulate:true`）→ 走 accum 路径（`twgl.js:5648-5651`）：每次重绘 `start=0`、全量顶点重画，直接渲入**图层 framebuffer**（`layer.fb`），混合为预乘 alpha 的 `ONE, ONE_MINUS_SRC_ALPHA`（`twgl.js:3579`）
- 起笔快照 `texStrokeStart/fbStrokeStart`（`twgl.js:2546-2561`）保存笔画前图层内容，支撑 live 重绘时脏区域的恢复与湿混采样
- 脏矩形优化：`getStampVertsBlitRect` 从顶点直接算 blit 范围（`twgl.js:5710-5716`），合成只刷新变化区域
- 湿混关闭（`wetness:0`）→ 单 pass 干画法；擦除模式走 `FUNC_REVERSE_SUBTRACT`（`twgl.js:3565-3568`）
- 反复叠涂时颗粒 alpha 逐笔累积 → 密度/不透明度随手数增加，形成炭笔式堆叠手感

## 七、对 Sutu 的可借鉴点

1. **CPU 剖分 + GPU 填充的套索笔刷**：libtess（NONZERO 环绕）容忍自交轮廓，Delaunay 边翻转保证逐顶点属性插值质量。我们可以用同样的"轮廓 → 三角网格 → 单次 draw"模式做选区填充笔刷，避免 stamp 重叠的接缝问题
2. **笔画对齐 UV 框架**：以笔画终点为原点、最近拖动方向为轴向的局部坐标系，让纹理朝向自然跟随运笔——实现只要一次坐标系投影，不依赖 GPU 特性
3. **超大尺度 + 负尺度镜像采样**：`size*10` 的 UV 尺度加负值翻转，一张小贴图就能给任意大小形状提供无重复感的渐变 wash；配合 1.5px 内缩钳制防边缘串色
4. **稀疏颗粒 alpha + accumulate**：填充工具不一定要实心——稀疏点阵 alpha 配合 `ONE, ONE_MINUS_SRC_ALPHA` 逐笔堆积，一次实现"喷枪/炭笔密度随手数增长"的物理手感
5. **cjS 整笔色调抖动**：一个 uniform 实现的"每笔颜色微差"，是性价比最高的生动感来源；与低频 `dC` 色云叠加即可得到丰富但不脏的色彩

## 附录：取证来源

| 内容 | 位置 |
| --- | --- |
| 预设定义 | `scripts/state.js:1865`（lassoTex，注意重复键后者生效）、`:2054`（lasso）、`:2068`（lassoFiber） |
| 输入采集 | `scripts/strokeFactory.js:375-389` |
| 三角剖分 | `scripts/twgl.js:6265-6396`、`libraries/triangulate.js`（triangulate:48，refineDelaunay:80） |
| UV 坐标系 | `scripts/twgl.js:6334-6379`（方向窗口 5 点、锚点=终点、`uvScale=size*10`） |
| accum 渲染路径 | `scripts/twgl.js:5631-5896`（模式分派、脏矩形、live pass）、`:3564-3580`（混合模式） |
| 起笔快照 | `scripts/twgl.js:2546-2561`（texStrokeStart/fbStrokeStart） |
| stroke shader | `scripts/shaders.js:2-358`（lasso 种子分支 :111、UV 缩放 :278-286、噪声 :287-294、颜色 :317-318） |
| 贴图 | `https://www.heavypaint.com/hp3-3/assets/toolTextures/radialGradientGrainy.webp`（485²，alpha=径向颗粒场，均值≈14/255） |
| clM 缩放 | `scripts/canvas.js:363`、`scripts/state.js:663`（`['cjP','dC','txC','cjS'] × clM × 0.5`） |
