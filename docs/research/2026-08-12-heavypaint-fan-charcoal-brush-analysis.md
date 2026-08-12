# HeavyPaint 3 Fan Charcoal 笔刷与颜色抖动算法分析

> 分析日期：2026-08-12 · 对象：[HEAVYPAINT 3](https://www.heavypaint.com/hp3-3/)（纯浏览器 WebGL2 绘图应用）
> 取证方式：其前端源码未压缩，可直接读取 `https://www.heavypaint.com/hp3-3/scripts/*.js`；本文行号基于 2026-08-12 抓取的版本。

## 结论速览

Fan Charcoal 不是传统"盖印章"笔刷，而是：

**落笔点锚定的三角扇网格（TRIANGLE_FAN）+ 单轴极度压缩的排线贴图 + 噪声场同源的形变与颜色抖动**。

- 一条笔画 = 一个三角扇网格 = 一次 draw call，无 CPU stamp 细分
- 刷毛质感来自把贴图中心一条细带拉满整个扇面
- 颜色抖动与形状扭曲共用同一张噪声贴图，所以彩色条纹严格贴合刷毛走向
- 抖动全部基于确定性 GPU hash，撤销/重放结果一致

## 一、预设参数

定义于 `scripts/state.js:1979`：

```js
fanCharcoal: {
  name: 'Fan Charcoal',
  sh: shapes.fanStretch,        // 三角扇拉伸几何（枚举值 1）
  tx: 'oil_taper.webp',         // 排线贴图（水平渐细刷毛痕，alpha 为遮罩）
  txX: 9.5, txY: 1.9,           // 贴图 UV 压缩比（关键）
  dC: 1,                        // Color Noise：像素级颜色抖动（本笔刷主力）
  dA: 0.8,                      // Distortion：噪声形变强度
  dX: 4.5, dY: 0.8,             // 噪声场采样频率
  cjP: 0.0,                     // 每点颜色抖动：关闭
  subd: 1,
  bl: 0.3,                      // 轻微涂抹（沿噪声方向偏移采样，随笔画进度衰减）
  prSz: false,
  colorJitterDecayInternal: 0.2,// 抖动沿笔画轻微衰减
  prDx: 0, prDy: 1,             // 噪声 V 频率随压感缩放，U 不随压感
}
```

相关默认值（`scripts/state.js:1317-1366`、`scripts/tools.js:6`）：`cjS=0`、`cjV=2.0`、`txC=1`、`rtO=0.03`、`ro=0`。

## 二、几何构造：放射扇形的来源

### 2.1 顶点生成（`scripts/twgl.js:6250`）

笔画路径上**每个输入点直接变成一个顶点**，整条笔画一次 `gl.TRIANGLE_FAN` 画出（`twgl.js:3467`）：

```js
case shapes.fanStretch:
  for (let i = start; i < stroke.pl.length; i += 2) {
    const percent = i / (stroke.pl.length - 2)
    let uvx = i ? percent : 0
    let uvy = i ? 0 : 1
    interleavedPoints.push(
      stroke.pl[i], stroke.pl[i + 1],  // position
      uvx, uvy,                        // uv
      stroke.pd[i] || 0, stroke.pd[i + 1] || 0,  // disp（涂抹位移）
      stroke.ps[i / 2] || 1,           // pressure
      i / 2,                           // index
    )
  }
```

- 第 0 个顶点 = **落笔点**，UV = `(0, 1)`，是三角扇的"扇心"（hub）
- 后续顶点 UV = `(t, 0)`，`t` 沿笔画 0→1 递增

TRIANGLE_FAN 的拓扑决定了所有三角面共享落笔点 → 整张"扇面"从落笔点向外辐射，拖动时刷毛痕迹自然呈放射/同心圆弧分布。

顶点属性布局（`twgl.js:6464`，interleaved，stride 8 floats）：

```
a_position(2) a_texCoord(2) a_disp(2) a_prs(1) a_index(1)
```

### 2.2 贴图 UV 压缩（`scripts/shaders.js:279-286`，fragment）

`oil_taper.webp`（1026²）本身是一组水平渐细排线/泼溅纹理，alpha 通道作笔刷遮罩。关键是 UV 变换：

```glsl
vec2 txFit = vec2(txX, txY) / distScale;               // = (9.5, 1.9) / (1 + 0.45·|dA|)
vec2 scaledCenteredUV = (uv - center) / (txFit * texPr) + center + vec2(-txOffsetX, txOffsetY);
```

UV 除以 9.5 → 整个扇面只采样贴图**中心约 1/9.5 × 1/1.9 的细长横带**，再拉满整个扇面。贴图里的水平刷毛被拉成横跨扇面、从锚点发散的细密长丝——这就是"Fan"（扇形排笔）质感的来源。

### 2.3 噪声形变（`shaders.js:287-294`）

噪声贴图 `noise_color_blur.webp`（720² RGB 噪声），采样参数为 `MIRRORED_REPEAT + LINEAR`（`toolTexturesInventory.js:53`）：

```glsl
// finalUV = (dX, dY·v_prs) = (4.5, 0.8·压力)，因 prDy=1
vec4 noiseColor = texture(u_noiseT, uv * finalUV + noiseOffset);
vec2 dist = noiseColor.rg - center;
vec2 distortedUV = scaledCenteredUV + dist * dA * 2.0;   // dA=0.8 扭曲刷毛边缘
vec2 blDist = bl * y * dist;                              // bl=0.3 轻微涂抹，随笔画进度衰减
vec4 texCol = texture(u_texture, distortedUV + blDist, -0.0);
```

噪声 U 向频率 4.5、V 向 0.8×压感——噪声场本身沿刷毛方向拉伸，形变"顺丝"而不糊。压感越大 V 向噪声越密。

## 三、颜色抖动算法（核心）

三个层级，全部基于**确定性 GPU hash 噪声**（非每帧随机），保证 undo/replay/重绘一致。

### 3.1 随机数生成（`shaders.js:62-92`，vertex shader）

Bob Jenkins one-at-a-time hash + IEEE mantissa 构造 `[0,1)` 浮点：

```glsl
uint hash(uint x) { x += (x << 10u); x ^= (x >> 6u); x += (x << 3u); x ^= (x >> 11u); x += (x << 15u); return x; }
float random(vec2 v) { return floatConstruct(hash(floatBitsToUint(v))); }
vec3 random2dTo3d(vec2 value) { /* 三次 hash，不同常量偏移 */ }
```

每顶点子种子（`shaders.js:111-113`）：

```glsl
vec2 pointRandSeed = u_randomOffset + a_disp + vec2(a_index * 233.71, a_index * 125.13);
```

`u_randomOffset` 由 `stroke.time` 在 CPU 侧播种（`twgl.js:3322-3324`）→ **每笔不同、笔内确定**。

### 3.2 vibrantColorDelta：让抖动"鲜艳不脏"的关键函数

vertex 与 fragment shader 中各有一份相同实现（`shaders.js:94-98` / `206-210`）：

```glsl
vec3 vibrantColorDelta(vec3 noise01) {
  vec3 d = noise01 - 0.5;                           // 以 0 为中心的 RGB 偏移
  float dL = dot(d, vec3(0.2125, 0.7154, 0.0721));  // 偏移的亮度分量（Rec.601）
  return mix(vec3(dL), d, cjV);                     // cjV 默认 2.0
}
```

`cjV`（Color Vibrancy，范围 0~2）在"只抖亮度"（0）与"RGB 各通道独立抖"（1）间插值；**默认 2.0 是外推**，结果为 `2d − dL`：保持亮度偏移不变、色度偏移放大 2 倍。视觉效果是底色上抖出饱和的粉彩 streak，而不是灰扑扑的噪点。

### 3.3 三级注入点

vertex shader（`shaders.js:121-127`）：

```glsl
v_color = mix(u_endColor, u_color, max(y, 0.0));                                   // 起止色渐变
v_color = mix(v_color, v_color + vibrantColorDelta(random2dTo3d(pointRandSeed + vec2(3.71, 5.13))), cjP);
v_color = mix(v_color, v_color + vibrantColorDelta(random2dTo3d(u_randomOffset)), cjS);
v_color = mix(v_color, v_color + vibrantColorDelta(v_pointColor), cjP * yMix);
```

- `cjP`（Color Point）：每顶点独立随机色偏移。**Fan Charcoal 关闭（=0）**
- `cjS`（Color Stroke）：整笔统一随机色偏移。默认 0

fragment shader（`shaders.js:317-318`）——Fan Charcoal 的主力抖动：

```glsl
vec3 colBase = lerp(v_color, v_color * texCol.rgb, txC);
colBase = colBase + vibrantColorDelta(noiseColor.rgb) * dC * 6.0 * u_distColorMult * yMix;
```

- `dC`（Color Noise）：**像素级**抖动，直接采样形变用的同一张噪声贴图 RGB
- **颜色抖动场 = 形变位移场（同源噪声）** → 彩色条纹严格跟随刷毛纹理走向，呈丝状流彩而非均匀撒噪
- `×6.0` 为增益补偿（噪声围绕 0.5 分布，`d ∈ [-0.5, 0.5]`）
- `u_distColorMult` 全局恒为 1.0（`twgl.js:5`）

### 3.4 沿笔画的衰减：yMix

```glsl
float y = 1.0 - a_index / (u_count - 1.0);       // 笔头 1 → 笔尾 0
float yMix = mix(1.0, y, colorJitterDecayInternal); // 0.2 → 尾部保留 80% 抖动
```

`colorJitterDecayInternal=0.2` 让抖动强度沿笔画轻微衰减，产生"越画越稳"的手感。另有 `colorJitterDecay`（`canvas.js:343`）按"距上次换色的笔画数"动态上调该值——刚换颜色时抖动弱、越画越强。

### 3.5 全局 Jitter 滑杆（UI 上的 "Jitter"）

主 UI 彩虹滑杆对应 `clM`（Color Jitter，0~1，exp 4 曲线，`state.js:1325`）。起笔时统一缩放四个颜色参数（`canvas.js:363`）：

```js
let colorJitterSettings = ['cjP', 'dC', 'txC', 'cjS']   // state.js:663
for (const clSetting of colorJitterSettings) { newStroke[clSetting] *= rtl.clM * 0.5 }
```

以 Jitter = 0.2 为例，Fan Charcoal 实际生效：

- `dC_eff = 1 × 0.2 × 0.5 = 0.1` → shader 中 ×6 → 最终叠加幅度 ≈ ±0.3 的 vibrantDelta
- `txC_eff = 1 × 0.1 = 0.1` → `colBase = lerp(纯色, 纯色 × 贴图RGB, 0.1)`，混入少量贴图本色

擦除模式下 `dC` 强制为 0（`twgl.js:3443`）；噪声贴图缺失时 `dC/dA` 均置 0（`canvas.js:383-386`）。

## 四、渲染管线要点

- 笔画颜色空间为 0-255 RGBA，进 shader 前 `/255`（`twgl.js:3368`）
- `u_ignoreSize = true`（fan/fanStretch， `twgl.js:3316`）且 `prSz=false` → 贴图 UV 不随压感缩放
- 不透明度：`v_op = mix(sqrt(op), sqrt(op)·v_prs, prOp)`（`shaders.js:117`）
- fanCharcoal 未开 `accumulate`，但走 live buffer 边画边提交；湿混（`u_wetCombine`）路径对干/湿两遍混合做了单 draw 合批（`shaders.js:345-356`）
- 噪声贴图缺失兜底：`dC/dA` 置 0，笔刷退化为纯贴图扇形

## 五、对 Sutu 的可借鉴点

对应我们 `src/gpu` 的 WebGPU stroke buffer 管线：

1. **三角扇笔刷几何**：落笔点锚定 + `TRIANGLE_FAN` + UV 单轴压缩贴图中心条带 → 一次 draw call 出放射刷毛。顶点只需 `position/uv/disp/pressure/index` 8 floats，与现有 interleaved buffer 结构兼容
2. **形变场与颜色场同源**：用同一张噪声贴图的 rg 做 UV 位移、rgb 做颜色抖动，颜色自然贴合笔触纹理——这是"颜色跟着刷毛走"的核心技巧，成本为零
3. **vibrantColorDelta**：把抖动分解为亮度分量 + 色度分量，`mix(luma, rgb, vibrancy)` 单参数控制"脏 ↔ 鲜艳"，vibrancy>1 外推可得不脏的高饱和抖动，明显优于直接加 RGB 噪声
4. **确定性噪声**：`stroke.time + a_index` 播种的 GPU hash，抖动可重现，undo/replay/重绘一致性免费获得——与我们输入链路"可重放"的不变量要求一致
5. **参数缩放时机**：全局 Jitter 滑杆在起笔时烘焙进 stroke 数据（而非每帧读全局），改了滑杆不影响已画笔画——符合"笔画即不可变记录"的持久化模型

## 附录：取证来源

| 内容 | 位置 |
| --- | --- |
| 预设定义 | `scripts/state.js:1979`（fanCharcoal）、`:2094`（charcoal）、`:1556`（fan） |
| 形状枚举 | `scripts/state.js:599`（fan=0, fanStretch=1, stamp=2, pen=3, lasso=4, line=5） |
| 顶点生成 | `scripts/twgl.js:6250`（fanStretch）、`:6217`（fan） |
| 绘制模式 | `scripts/twgl.js:3466-3479`（fanStretch → TRIANGLE_FAN） |
| uniform 装配 | `scripts/twgl.js:3301-3457`（u_randomOffset 播种、u_ignoreSize、噪声贴图绑定） |
| stroke 顶点/片元 shader | `scripts/shaders.js:2-358` |
| clM 缩放 | `scripts/canvas.js:363`、`scripts/state.js:663` |
| 贴图 | `https://www.heavypaint.com/hp3-3/assets/toolTextures/oil_taper.webp`（1026² 排线）、`noise_color_blur.webp`（720² RGB 噪声，MIRRORED_REPEAT+LINEAR） |
| 设置项定义 | `scripts/state.js:1317-1366`（dA/dX/dY/bl/cjP/cjS/dC/cjV/txC/rtO/ro 的 UI 名称与默认值） |
