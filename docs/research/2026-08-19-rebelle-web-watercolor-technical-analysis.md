# Rebelle Experimental 网页水彩工具技术分析

> 分析对象：<https://www.escapemotions.com/products/rebelle/try>
>
> 分析日期：2026-08-19
>
> 目标：解释网页原型如何生成水彩的流动、扩散、混色、干燥、纸纹、涂抹、吹动和倾斜效果，并评估哪些思路可用于 Sutu。
>
> 结论适用范围：网页中的 **Rebelle Experimental v0.75**。它是 2015–2016 年前后的早期原型，不等同于当前 Rebelle 8 桌面版。

## 1. 结论摘要

这个网页水彩工具的核心不是“画一张半透明颜色图”，而是一套运行在 **Processing.js + HTML Canvas 2D** 上的二维网格模拟器。它在约 `900 × 450` 的绘画区域上，为每个格点分别保存：

- 纸面水量；
- 湿态、可流动的颜料量及其 RGB 颜色；
- 已沉积颜料量及其 RGB 颜色；
- 二维流速；
- 纸张高度/粗糙度；
- 与湿润、阻力和可视化有关的辅助状态（确切物理语义未确认）；
- 活跃区域标记。

每一帧大致执行：输入笔刷 → 干燥与沉积/再溶解 → 水流速度更新 → 搬运水和湿颜料 → 速度散度修正 → 纸纹与湿度合成 → 写回 Canvas。目标帧率为 40 FPS。

颜色混合分为两个层次：

1. **空间混合**：水和湿颜料被二维速度场搬运，在同一格点相遇；
2. **局部颜色混合**：按颜料量/覆盖率加权混合 RGB，并在湿态颜料和沉积颜料之间转移。

因此，它明显强于普通 RGB 或 alpha 插值；但网页原型仍然只为每个状态保存一组 RGB 颜色，没有发现光谱采样、多种独立颜料通道或 Kubelka–Munk 参数。当前桌面 Rebelle Pro 宣称的“基于传统颜料光谱的物理混色”是后续能力，不能反推给这个网页原型。

水彩质感来自五个机制的叠加：

1. 水量场决定哪里还能流动；
2. 速度场把水和湿颜料一起搬运；
3. 干燥把湿颜料逐渐转成沉积颜料；
4. 纸张高度图同时影响笔刷接触、水流和最终明暗；
5. 湿区边界蒸发更快，造成颜料在边缘集中，形成水彩深边。

对 Sutu 最有价值的不是照搬它的 CPU 实现，而是复用其状态分层：`水 / 湿颜料 / 沉积颜料 / 速度 / 纸张属性`。Sutu 应把这些状态放进 GPU 纹理，用局部活跃瓦片推进模拟，保持绘画阶段不做 GPU→CPU readback。

---

## 2. 证据等级与限制

报告使用以下证据等级：

| 等级 | 含义 |
|---|---|
| A | 官方页面、官方手册或官方博客直接说明 |
| A- | 网页实际加载的官方脚本、资源和运行状态，可直接复核 |
| B | 根据混淆源码中的读写关系做的高置信度逆向命名 |
| C | 结合公开论文给出的合理实现解释，不代表 Rebelle 的已确认实现 |

主要限制：

- 脚本变量名经过压缩/混淆，`f`、`cM` 等物理名称是根据数据流恢复的，不是厂商命名。
- 网页页脚版权会随当前年份更新，但程序自身显示 `Rebelle v.0.75 experimental` 和 `© 2015–2016`。
- 网页原型、Rebelle 3 的 DropEngine、Rebelle 5+ 的 Pigment Color Mixing、Rebelle 8 的新笔刷引擎属于不同阶段，不能混为一套源码。
- 本报告分析公开下发到浏览器的资源，不包含桌面程序二进制逆向。

---

## 3. 网页技术栈与运行规模

### 3.1 页面组成

网页实际加载：

- `processing.min.js`：Processing.js 运行时；
- [`processing.mini_v1.js`](https://www.escapemotions.com/assets/experiments/rebelle/processing.mini_v1.js)：完整实验程序；
- `paper_1.jpg`、`paper_2.jpg`、`paper_3.jpg`：三张纸张纹理；
- `brush_texture.png`：512 × 512 灰度笔刷纹理；
- 一个 `<canvas id="canvas1">`。

程序没有加载 WebAssembly，也没有创建 WebGL/WebGPU 上下文。模拟数组、循环和最终像素写入都在 JavaScript/Processing.js 中执行。因此网页提示“计算密集、建议 i5/i7、关闭其他标签页”与源码结构吻合。[试用页](https://www.escapemotions.com/products/rebelle/try)

### 3.2 尺寸和更新频率

源码可直接确认：

| 项目 | 数值 |
|---|---:|
| Canvas 尺寸 | 902 × 536 |
| 实际模拟区 | 900 × 450 |
| 底部控件区 | 约 85 px |
| 目标帧率 | 40 FPS |
| 主状态数组长度 | 902 × 452 = 407,704 |
| 笔刷工作区 | 516 × 516 左右 |
| 纸张周期纹理场 | 512 × 512 |

程序不是每帧盲目重算整张图。它维护活跃格点标记和活跃包围盒；只有有水或最近被修改的区域继续参与模拟，包围盒再向外扩约 5 格。这是早期 CPU 实现能够保持交互性的关键。

### 3.3 2026-08-19 抓取校验值

为了让后续复核知道是否面对同一版公开资源：

| 资源 | SHA-256 |
|---|---|
| `processing.mini_v1.js` | `15d1a74fd77f35dbe29b2d8d90c230400e847fc22e87dd6b518d75e86c8e8b9f` |
| 试用页 HTML | `d7c9c8c0f6a0e24de6766860cf48c269323119561583448676b44cfa1906624c` |
| `paper_1.jpg` | `c56dca40d49815eb31db17bed18640882ee077996c9c66afbecaaa6c04c11053` |
| `paper_2.jpg` | `c6bd95a57a8c8552d5b7669013e37bc5b3e31b30f7fe230b3020e3c6c7775a00` |
| `paper_3.jpg` | `ed0723e8b9fc8535ed467f9d8706cc0eed0e27a9e26a2b180d0503794bc8734c` |
| `brush_texture.png` | `fe5e6cace8358d7a8704becbfd6a6a2340927efc413854195e2735956b6a3a30` |

---

## 4. 核心状态模型

下面的命名是基于脚本读写关系恢复的语义模型。

| 恢复后的含义 | 混淆字段 | 类型 | 主要证据 |
|---|---|---|---|
| 表面水量 | `f` | float/grid | Wet 增加、Dry 和蒸发减少、被速度场搬运、控制模拟活跃区 |
| 湿态颜料量 | `cM` | float/grid | 随水流搬运，干燥时减少，重新加水时可增加 |
| 湿态颜色 | `cA/cI/cL` | float RGB/grid | 与 `cM` 一起输运和按权重混合 |
| 沉积颜料量 | `c4` | float/grid | 干燥时从湿态获得颜料，重新加水时向湿态释放 |
| 沉积颜色 | `cV/c0/c3` | integer RGB/grid | 和 `c4` 成对更新，不随普通水流直接搬运 |
| 当前速度 | `dR/dQ` | float2/grid | 水面梯度、纸纹、吹动、倾斜共同影响 |
| 临时速度 | `d8/d6` | float2/grid | 平滑、散度修正、半拉格朗日回溯的工作缓冲 |
| 湿润/阻力/可视辅助状态 | `aS` | int/grid | Wet、Dry、Show Wet、纸张纹理和搬运共同影响；不能确认是独立纸内毛细层 |
| 纸张高度/粗糙度 | `ae` | float/512² | 从纸张红通道加载，影响流动、笔触接触、合成明暗 |
| 笔刷纹理 | `aN` | float/516² | 从灰度 PNG 载入，与圆形软遮罩相乘 |
| 活跃标记 | `p` | int/grid | 控制局部更新区域 |

最关键的设计判断是：**水、湿颜料、干颜料和颜色不是同一个值**。如果只有 RGBA 图像，就无法做到“只加水不加色”“只干燥不擦色”“重新润湿已干颜色”“倾斜只移动湿处”等行为。

### 4.1 概念数据流

```text
笔刷轨迹与压力
       │
       ├─ Paint：注入水 + 湿颜料 + 颜色
       ├─ Wet：只增加水/湿润状态
       ├─ Dry：只减少水/湿润状态
       ├─ Smudge：从上一笔刷位置搬到当前位置
       ├─ Blend：对笔刷邻域做质量加权平均
       └─ Blow / Tilt：向速度场加入外力
       │
       ▼
局部活跃网格
       │
       ├─ 蒸发与湿颜料沉积
       ├─ 已沉积颜料再溶解
       ├─ 水面梯度 + 纸纹坡度 → 速度
       ├─ 水、湿颜料、颜色的半拉格朗日输运
       └─ 速度散度修正与边界处理
       │
       ▼
湿态颜色 + 沉积颜色 + 纸张明暗 + 湿区提示
       │
       ▼
Canvas 像素
```

---

## 5. 笔刷如何把颜色和水放到纸上

### 5.1 笔刷形状

笔刷覆盖不是纯圆。程序先生成一个带软边的圆形距离场，再乘以 `brush_texture.png`。这会得到内部不均匀、边缘柔和的加载遮罩。

纸张高度还会削弱笔刷接触：当局部颜料不厚时，纸张高低会改变笔刷实际落下的比例。这使低水量或低压力笔触产生跳点、断裂和干刷感；颜料很厚时则弱化纸纹阻挡，类似真实笔刷填平纸谷。

### 5.2 Paint

Paint 在每个笔刷覆盖格点执行三类写入：

1. 按笔刷遮罩增加湿态颜料量；
2. 把笔刷颜色和原有湿态颜色按有效覆盖率加权；
3. 增加水量，并把相邻上一笔位置的一部分状态带到当前位置。

第三点使连续笔画不只是离散圆点，而有沿轨迹的材料连续性。源码使用曲线插值和固定间距补点，并依据移动速度调节笔刷软度/压力感。

### 5.3 Water、Pressure 与 Brush

- **Brush**：改变半径，源码范围约 2–35 格；
- **Pressure**：改变笔刷纹理/软圆遮罩的总体强度；
- **Water**：改变注入水量与湿介质强度，约束在一个经验范围内。

这三者分开后，同样大小的笔可以画出干涩覆盖、浓色少水、淡色多水等不同状态。

这里的 Pressure 是界面滑杆，不是网页原型读取到的数位笔实时压力。公开脚本只处理鼠标/触控坐标，并从移动速度合成部分动态强度；没有发现 Pointer Events 的 `pressure` 输入。

---

## 6. 水的流动与扩散

### 6.1 它不是简单模糊

程序维护二维速度场，并通过当前位置反向追踪到上一时刻的位置，然后用四个邻居双线性采样。这是**类似半拉格朗日的回溯 gather 加经验扣加**：

```text
sourcePosition = currentPosition - velocity(currentPosition)
newState(current) = bilinearSample(oldState, sourcePosition)
```

被一起搬运的至少包括：

- 水量；
- 湿态颜料量；
- 湿态颜料颜色。

搬运后会原位从来源四格扣除相应份额，再加到目标格，表现出近似的材料守恒。它不是标准的“只读源纹理 → 独立目标纹理”半拉格朗日法，可能受遍历顺序影响；质量守恒误差也需要实测。可以确认的是，它不是只把最终颜色图做方向模糊。

### 6.2 速度从哪里来

速度主要由以下项组成：

1. **水量梯度**：邻格水量差产生从高处向低处的流动趋势；
2. **纸张坡度**：纸张高度纹理的局部差异给速度增加偏移；
3. **邻域平滑/阻尼**：速度和四邻域平均，避免高频震荡；
4. **Blow 外力**：沿笔划方向推动湿区；
5. **Tilt 外力**：全局重力方向乘以局部水量；
6. **边界条件**：四周速度被限制或向内反弹，避免数组越界和无限流失。

脚本随后计算速度散度并做几轮局部修正。这不是完整高精度 Navier–Stokes 求解，但具备“水面压力 → 速度、速度 → 材料输运、再抑制过度压缩”的流体近似结构。

### 6.3 为什么湿区会逐渐扩张

程序根据水量标记活跃格点，再把活跃边界向邻居传播。水量梯度会推动相邻空格开始参与模拟，因此湿区可向外扩散。纸张高度会让扩张边缘不规则，而不是高斯模糊形成的均匀圆环。

### 6.4 与成熟水彩模型的关系

Curtis 等人的经典水彩模型把系统拆成纸面浅水层、纸内毛细层、颜料输运和沉积，并用纸张高度/容量影响水流。[《Computer-Generated Watercolor》](https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf)

网页原型可确认有速度场、表面水、纸纹、沉积和邻域输运；但没有证据证明它严格实现该论文的浅水方程或毛细方程。更准确的说法是：它属于同一类“多个经验物理场耦合”的实时近似，而非论文公式的可确认复刻。

---

## 7. 颜色如何混合

### 7.1 Paint 的颜色融合

新颜料进入已有湿颜料时，程序先把颜料量映射为一个非线性覆盖率，再计算：

```text
旧颜色有效权重 = 旧覆盖率 × (1 - 新覆盖率)
新颜色有效权重 = 新覆盖率
结果颜色 = (旧颜色 × 旧权重 + 新颜色 × 新权重) / 权重和
```

颜料量本身另外累加，因此“颜色是什么”和“颜料有多少”并未合并成一个 RGBA 值。高颜料量逐渐趋于饱和，避免无限线性变黑。

### 7.2 Blend

Blend 先统计整个笔刷邻域：

- 湿态颜料总量和按量加权的平均颜色；
- 沉积颜料总量和按量加权的平均颜色；
- 平均水量；
- 平均纸内湿润状态。

然后再按笔刷纹理把这些平均值写回各格。因此 Blend 是“邻域材料平均化”，视觉上会混色并抹平局部差异。

### 7.3 Smudge

Smudge 复制上一笔刷位置内的水、湿颜料、沉积颜料和颜色，按笔刷强度写到当前位置。它保留方向性，类似把一团湿材料拖走；Blend 则更像在原地搅匀。两者数据路径确实不同。

### 7.4 湿态与沉积态之间的颜色交换

干燥时，一部分湿颜料转入沉积颜料：

```text
沉积颜色 = mix(原沉积颜色, 湿态颜色, 本次沉积量的有效覆盖率)
沉积颜料量 += 本次沉积量
湿态颜料量 -= 本次沉积量
```

重新加水后，沉积颜料又能小比例回到湿态，并再次参与流动与混色。这就是“给已干颜色重新加湿”能够成立的核心，而不是在最终图像上做一次 blur。

### 7.5 网页原型没有什么

在该脚本中未发现：

- 波长采样数组或光谱反射率表；
- 每种真实颜料独立的 K/S 光学参数；
- 多个独立颜料种类在同一格点长期并存；
- Kubelka–Munk 层叠公式；
- RYB 色轮混合查表。

最终显示仍由湿态 RGB、沉积 RGB、覆盖率和纸纹亮度经验合成。它是“材料感 RGB 混色”，不是已证实的物理光谱混色。

### 7.6 当前桌面版的颜料混色

Rebelle 5 起，官方宣称 Pigment Color Mixing 按传统颜料的光谱行为进行物理混色，同时维持完整 RGB 色域；Rebelle 7/8 手册也将其列为 Pro 功能。[官方产品页](https://www.escapemotions.com/products/rebelle/about) · [Rebelle 5 颜料介绍](https://www.escapemotions.com/blog/rebelle-5-meet-color-pigments) · [Rebelle 8 手册](https://escapemotions.com/products/rebelle/manual/8/)

公开资料没有公式，不能确认它具体使用 Kubelka–Munk、实测光谱查表、神经拟合还是自研近似。2025 年开发者访谈只进一步确认该颜料混色由 Secret Weapons 合作者参与开发。[开发者访谈](https://www.escapemotions.com/blog/10-years-of-rebelle-interview-with-developers)

---

## 8. 干燥、深边、回流和重新润湿

### 8.1 蒸发

程序按固定时间间隔减少水量。蒸发不是处处相同：它检查 3 × 3 邻域中有湿颜料的格数，湿区内部的邻域覆盖完整，边界覆盖不完整。

从代码关系看，边界附近会更快失水，并把相应比例的湿颜料转为沉积颜料。结果是：

- 边界更早停止流动；
- 边界沉积量更高；
- 干后形成典型的深色轮廓。

这与经典水彩模拟中的“固定接触线 + 边缘蒸发 + 向外补液”目标一致，但网页代码使用了更便宜的邻域经验近似。

### 8.2 重新润湿

只要局部仍有沉积颜料且又有水，程序就按水量和经验解吸速率把少量沉积颜料移回湿态，同时混合两边颜色。因此第二笔清水或新颜色能拉起旧颜色，形成回流边、晕染和脏笔混色。

桌面版手册把 `Re-wet` 参数定义为“新笔触使下方颜色重新润湿的速度”；低值柔和混合，高值会快速重湿并形成强水彩边。[Rebelle 7 手册 PDF](https://www.escapemotions.com/products/rebelle/documents/Rebelle_Manual_v.7.0.pdf)

### 8.3 Fast Dry 与 Dry Canvas

网页文字把两者区分为：

- **Dry Canvas**：让画布干燥；
- **Fast Dry**：“water will dry, but the painting remains wet”。

源码中也有两类操作：一类清理全局纸内湿润标记，一类触发强制的密度/水分演化。由于变量混淆，无法完全复原作者对“water”和“painting remains wet”的内部命名；可以确认的是，它们操作不同状态，而不是都把最终颜色图冻结。

### 8.4 回流与花边

网页原型具备重湿、邻域湿区扩张、边界依赖蒸发和纸纹扰动，因此能形成不规则回流边。但 `aS` 只能确定是湿润/阻力/可视辅助状态；它是否维护了像 Curtis 模型那样独立的纸内毛细容量场，源码证据不足。

更完整的实现通常需要：

- 表面自由水；
- 纸内饱和度；
- 局部吸水容量/渗透率；
- 从纸内湿区重新激活表面湿区的阈值。

这部分适合作为 Sutu 后续质量升级，而不是网页原型已确认存在的模块。

---

## 9. 纸张为何不只是背景图

### 9.1 网页原型中的直接用途

三张纸张 JPG 的红通道被读取为 512 × 512 周期高度/粗糙度场。它至少参与四处：

1. **笔刷接触**：低处/高处改变颜料落下比例；
2. **水流方向**：纸纹局部坡度加入速度；
3. **湿润/吸收显示**：Wet 工具用纸纹计算局部状态；
4. **最终明暗**：纸纹作为亮度偏移叠到湿态和沉积颜色上。

因此换纸会同时改变笔触、扩散和视觉，而不是只换底图。

### 9.2 当前桌面版的纸张参数

Rebelle 7 手册公开的水彩行为参数包括：

- Absorbency：纸张吸收 wash 的速度；
- Re-wet：新笔触重新润湿旧颜色的速度；
- Texture Influence：纸纹对 wash 的影响；
- Edge Darkening：干燥时深边强度；
- Diffusion Speed：扩散速度；
- Create Drips / Drip Size / Drip Length；
- Granulation Strength / Density；
- Hot Pressed、Cold Pressed、Rough、Japanese 等纸张行为预设。

手册还明确提供 `Use Paper Heightmaps`，说明纸张峰谷会改善绘画行为；画布纹理影响绘画、混合、擦除等工具。[Rebelle 7 手册 PDF](https://www.escapemotions.com/products/rebelle/documents/Rebelle_Manual_v.7.0.pdf)

官方纸张制作文章还提到：真实材料扫描后会单独调节表面摩擦，并用显微摄影制作 NanoPixel 细节。这进一步说明现代版本的纸张资产至少有外观纹理、摩擦/行为参数和微观细节层。[纸张制作流程](https://www.escapemotions.com/blog/the-making-of-rebelle-papers) · [纸张产品页](https://www.escapemotions.com/products/rebelle/papers)

### 9.3 颗粒化

网页原型里没有名为 Granulation 的独立工具，但纸张高度会影响颜料接触、流速、沉积和最终明暗，已经能产生基础颗粒感。

当前桌面版手册明确说颗粒效果在干燥时显现，并提供四种纹理、强度和密度。公开资料没有说明它是粒子模拟、沉积概率场还是纹理调制。合理实现可以是：

```text
本次沉积量 = 湿颜料量 × 干燥率 × pigmentGranulation × paperValleyResponse
```

但这一公式属于实现建议，不是 Rebelle 已公开公式。

---

## 10. Blow、Tilt 和水滴

### 10.1 Blow

Blow 沿拖动方向对笔刷范围内的湿格点增加速度；强度由笔刷遮罩和水量调节。它只改变运动，不直接生成一条视觉线，所以后续几帧中水和颜料继续流动。

官方控件说明称右键也可 Blow。源码保留了对应的状态分支，但当前下发脚本中未定位到把右键事件设为该状态的完整入口，因此仍需交互实测闭环。干燥区域由于水量接近零，几乎不会受影响。

### 10.2 Tilt

Tilt 把鼠标拖动起点和终点转换成全局二维重力分量，并限制最大值：

```text
gravityX ∝ endX - startX
gravityY ∝ endY - startY
velocity += gravity × localWater
```

因此水多的 wash 跑得快，干笔痕不移动。当前桌面手册同样说明流速由倾斜角、水量和颜色量共同决定，并支持平板加速度计控制倾斜。[Rebelle 7 手册 PDF](https://www.escapemotions.com/products/rebelle/documents/Rebelle_Manual_v.7.0.pdf)

### 10.3 DropEngine

DropEngine 是 Rebelle 3 才公开命名的后续模块。官方说它专门模拟滴流，并与水彩模拟连接；滴流会受纸张结构、模板和选区影响。[Rebelle 3 发布说明](https://www.escapemotions.com/blog/rebelle-3-released-today)

网页原型已经能通过水量、重力、纸纹和速度场形成滴流，但脚本中没有 DropEngine 模块名，也没有足够证据证明两者算法相同。

---

## 11. 工具行为矩阵

| 工具 | 改变的主要状态 | 是否直接加色 | 是否可移动旧色 | 典型效果 |
|---|---|---:|---:|---|
| Paint | 水、湿颜料量、湿态颜色 | 是 | 会少量拾取 | 普通湿画、湿画湿 |
| Erase | 湿/沉积颜料量 | 否 | 否 | 按纸纹擦除 |
| Smudge | 水、湿/沉积颜料和颜色 | 否 | 是，方向性强 | 推抹、拉色 |
| Blend | 邻域平均的水、颜料和颜色 | 否 | 是，方向性弱 | 搅匀局部颜色 |
| Wet | 水、纸内湿润状态 | 否 | 后续可重湿 | 清水、预湿、回流 |
| Dry | 水、湿润状态 | 否 | 抑制后续移动 | 局部收水、硬边控制 |
| Blow | 二维速度 | 否 | 只移动湿色 | 飞溅、拉丝、流向控制 |
| Tilt | 全局重力/速度 | 否 | 只移动湿色 | 下淌、水滴 |
| Wet Canvas | 全局湿润状态 | 否 | 允许全局扩散 | 湿画湿底 |
| Dry Canvas | 全局湿润状态 | 否 | 固定颜色 | 停止流动 |
| Fast Dry | 强制水分/颜料状态演化 | 否 | 减少 | 快速观察干后结果 |
| Show Wet | 显示合成 | 否 | 否 | 湿区调试视图 |

---

## 12. 每帧模拟的恢复流程

结合公开脚本，可以恢复出如下高层流程：

```text
setup:
  创建画布与各状态数组
  加载纸张高度图和笔刷纹理
  初始化水、颜料、颜色、速度与活跃标记

frame:
  1. 读取鼠标/触控和当前工具
  2. 沿平滑轨迹补笔刷采样点
  3. 修改局部水、颜料、颜色或速度
  4. 每隔若干帧：
       a. 蒸发水分
       b. 湿颜料沉积
       c. 沉积颜料在有水时重新溶解
  5. 由水量梯度、纸纹坡度、吹动和倾斜更新速度
  6. 平滑速度
  7. 类似半拉格朗日地反向追踪，并以双线性采样和经验扣加搬运水、湿颜料
  8. 计算速度散度并做压力样修正
  9. 根据湿/沉积颜料覆盖率、纸纹和 Show Wet 合成 RGB
  10. 只重画脏区，将像素写回 Canvas
```

更新并非所有步骤每帧都跑：程序按 2、3、4、6 帧等不同周期交错执行昂贵模块。这是用时间分片换实时响应的明显工程优化。

2025 年官方开发者访谈还披露了一个相同方向的产品级优化：早期水彩模拟太慢，团队选择在落笔期间暂停流体模拟，把 CPU 优先给绘画，抬笔后再继续演化。[开发者访谈](https://www.escapemotions.com/blog/10-years-of-rebelle-interview-with-developers)

---

## 13. 与经典水彩模拟的对照

| 能力 | Curtis 1997 成熟模型 | Rebelle 网页原型证据 | 当前 Rebelle 官方声明 |
|---|---|---|---|
| 表面水层 | 浅水方程 | 有水量与速度场；具体方程未知 | 实时扩散、流动 |
| 纸内毛细层 | 独立饱和度/容量 | 有纸内湿润样状态；是否完整毛细层未知 | Absorbency、Re-wet |
| 湿颜料输运 | 每种颜料独立搬运 | 一组湿态 RGB + 颜料量 | Pigment mixing、湿媒介互动 |
| 沉积/再溶解 | 独立 suspended/deposited | 明确有两套颜料量和颜色并互转 | 重湿、颗粒化 |
| 纸张高度 | 影响流动和沉积 | 明确参与笔触、速度、显示 | Paper Heightmaps、摩擦 |
| 深边 | 接触线与边缘蒸发 | 3 × 3 邻域驱动的经验边缘干燥 | Edge Darkening 参数 |
| 光学混色 | Kubelka–Munk | 未发现；RGB 覆盖率混合 | 后续 Pro 声称光谱颜料混色 |
| 多颜料分离 | 独立颜料场 | 未发现 | 当前功能公开程度不足 |
| 水滴 | 流体边界与重力 | 速度 + 重力可形成 | Rebelle 3+ DropEngine |

经典资料：

- Cassidy Curtis 等，《Computer-Generated Watercolor》，SIGGRAPH 1997：<https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf>
- David Small，《Simulating Watercolor by Modeling Diffusion, Pigment, and Paper Fibers》，SPIE 1991：<https://doi.org/10.1117/12.45214>
- Chu and Tai，《MoXi: Real-Time Ink Dispersion in Absorbent Paper》（Lattice Boltzmann 路线）：<https://doi.org/10.1145/1073204.1073241>

这些论文用于解释可行机制，不是 Rebelle 私有实现的证明。尤其没有证据表明网页原型使用 Lattice Boltzmann 或 Kubelka–Munk。

---

## 14. 网页原型与当前桌面版的边界

| 项目 | 网页 Experimental | 当前桌面 Rebelle 7/8 |
|---|---|---|
| 定位 | 2016 发布前实验原型 | 商业产品 |
| 公开性能线索 | Processing.js、单 Canvas、CPU | 官方访谈提到通用向量化/多线程；NanoPixel 使用 OpenGL，但未确认现代水彩模拟本身运行在哪一侧 |
| 画布 | 固定约 900 × 450 | 高分辨率、图层、PSD 等 |
| 纸张 | 3 张周期纹理 | 180+ 表面、Heightmap、行为参数 |
| 颜色 | 单个湿态 RGB + 单个沉积 RGB | Pro 颜料光谱混色声明 |
| 水彩参数 | Brush/Pressure/Water、几个工具 | Absorbency、Re-wet、深边、扩散、颗粒、滴流等 |
| 滴流 | 由原型速度场产生 | DropEngine |
| 颗粒化 | 纸纹耦合产生基础质感 | 独立强度、密度、纹理选项 |
| 渲染 | 直接像素写入 Canvas | NanoPixel/OpenGL 等后续技术 |
| 功能 | 无图层、撤销、导出 UI | 完整绘画应用 |

官方访谈明确说：早期原型后来成为 Rebelle 1 的基础；此后流体引擎、笔刷引擎、DropEngine、NanoPixel 和颜料混色都经历了大量重写与扩展。[开发者访谈](https://www.escapemotions.com/blog/10-years-of-rebelle-interview-with-developers)

---

## 15. 对 Sutu 的实现建议

### 15.1 最小端到端版本

先只做单层、单种“合成颜料”，状态如下：

| GPU 纹理 | 建议格式 | 内容 |
|---|---|---|
| `water` | R16F | 表面水量 |
| `velocity` | RG16F | 二维流速 |
| `wetPigment` | RGBA16F | RGB 预乘颜料量 + 总量 |
| `depositedPigment` | RGBA16F | RGB 预乘沉积量 + 总量 |
| `paper` | RGBA8/RG16F | 高度、吸收率、阻力、沉积偏好 |
| `activeTiles` | bitset/storage buffer | 需要继续模拟的瓦片 |

最小更新顺序：

1. 笔刷注入水和湿颜料；
2. 水量梯度 + 纸张坡度 + Tilt/Blow 更新速度；
3. 用无遍历顺序依赖的 ping-pong 输运搬运水和湿颜料；
4. 蒸发，并依据湿区边界/邻域调整蒸发与沉积速率；
5. 湿颜料沉积、少量再溶解；
6. 覆盖率混色和纸纹合成；
7. 只处理活跃瓦片。

其中边缘规则是深边成立的必要条件；不能只做全局均匀蒸发。这组状态和更新已经能覆盖湿画湿、深边、纸纹、重新加水、吹动和倾斜，是最小可验证闭环。

### 15.2 第二阶段：提升水彩特征

在最小版本稳定后再加入：

- 独立的纸内饱和度和毛细扩散（不要直接复用语义未确认的 `aS`）；
- 局部吸水容量与接触线固定；
- 颗粒化/染色能力/沉降速度；
- 独立的 backrun 阈值；
- 质量损失与数值稳定性监控；
- 多分辨率模拟或远处降采样。

### 15.3 第三阶段：真实颜料混色

不要把流体和光谱混色绑在第一版。先用预乘 RGB/线性光空间验证材料流动。后续单独评估：

1. 实测颜料光谱 + LUT；
2. Kubelka–Munk K/S 参数；
3. 潜在空间或数据驱动混色；
4. 与普通 RGB 图层、导入图片和 PSD 的互操作。

光谱混色改变的是“同一格点里多种颜料如何显色”，流体改变的是“颜料如何到达该格点”，两者应保持模块边界。

### 15.4 性能策略

结合 Sutu 的 GPU-first 约束，建议：

- 所有模拟状态驻留 GPU；
- ping-pong 纹理或 storage texture 更新；
- 笔刷、模拟、合成均不 readback；
- 用 32 × 32 或 64 × 64 活跃瓦片缩小 dispatch；
- 落笔时可降低流体迭代频率，抬笔后补足演化；
- 水量低于阈值的瓦片休眠；
- 可视层分辨率与模拟分辨率解耦；
- 导出或截图时才显式 readback。

### 15.5 验收用例

实现时不要只凭“看起来像”。至少固定以下可重复场景：

| 场景 | 应观察到的结果 | 可测指标 |
|---|---|---|
| 干纸单点 wash | 缓慢扩张并形成深边 | 半径、边缘/中心浓度比 |
| 预湿纸上单点 | 更快、更远、更柔和 | 扩散半径曲线 |
| 半干后滴清水 | 不规则回流边 | 边界复杂度、再激活面积 |
| 红蓝湿区接触 | 接触区混色但质量近似守恒 | 色相分布、总颜料误差 |
| 纸张切换 | 同输入产生不同边界/颗粒 | 纹理相关系数 |
| Tilt | 湿区沿重力走，干区不动 | 质心位移与水量关系 |
| Blow | 局部方向性拉伸 | 主方向、面积变化 |
| Dry | 水减少、颜色保留 | 水量衰减、颜料守恒 |

---

## 16. 风险与尚未确认的问题

1. **正式版算法不可由网页原型代表。** 当前产品多次重写水彩与笔刷引擎。
2. **网页字段命名不是官方定义。** 虽然读写关系强，但不能给经验常数附会真实物理单位。
3. **没有证据证明网页使用真实颜料光学。** 它的局部颜色混合仍是 RGB 加权。
4. **没有证据证明正式版使用 Kubelka–Munk、LBM 或浅水方程。** 这些只是成熟参照。
5. **颗粒化内部算法未公开。** 只能确认它与干燥、纸纹和用户参数有关。
6. **DropEngine 内部未公开。** 只能确认它与水彩系统连接并受纸张、模板和选区影响。
7. **CPU 与 GPU 路径不能直接照搬。** 网页原型的逐像素 JavaScript 循环适合研究，不适合 Sutu 的高分辨率低延迟目标。

---

## 17. 主要来源

### 官方直接证据

1. Rebelle Experimental 在线试用与控件说明：<https://www.escapemotions.com/products/rebelle/try>
2. 在线原型实际加载的 Processing.js 程序：<https://www.escapemotions.com/assets/experiments/rebelle/processing.mini_v1.js>
3. Rebelle 产品页（水彩、颜料混色、DropEngine）：<https://www.escapemotions.com/products/rebelle/about>
4. Rebelle 7 官方手册：<https://www.escapemotions.com/products/rebelle/documents/Rebelle_Manual_v.7.0.pdf>
5. Rebelle 8 在线手册：<https://escapemotions.com/products/rebelle/manual/8/>
6. Rebelle 3 发布说明（水彩重写、DropEngine）：<https://www.escapemotions.com/blog/rebelle-3-released-today>
7. Rebelle 4 水彩改进：<https://www.escapemotions.com/blog/rebelle-4-new-watercolors-crucial-optimizations>
8. Rebelle 5 Pigments：<https://www.escapemotions.com/blog/rebelle-5-meet-color-pigments>
9. 10 周年开发者访谈（流体引擎性能、OpenGL、颜料混色、演进历史）：<https://www.escapemotions.com/blog/10-years-of-rebelle-interview-with-developers>
10. 官方 Papers 页面：<https://www.escapemotions.com/products/rebelle/papers>
11. 官方纸张制作流程：<https://www.escapemotions.com/blog/the-making-of-rebelle-papers>

### 技术参照，不作为 Rebelle 私有实现证明

12. Curtis et al., *Computer-Generated Watercolor*, SIGGRAPH 1997：<https://grail.cs.washington.edu/wp-content/uploads/2015/08/curtis-1997-cgw.pdf>
13. Small, *Simulating Watercolor by Modeling Diffusion, Pigment, and Paper Fibers*, 1991，DOI：<https://doi.org/10.1117/12.45214>
14. Chu and Tai, *MoXi: Real-Time Ink Dispersion in Absorbent Paper*（Lattice Boltzmann 路线），DOI：<https://doi.org/10.1145/1073204.1073241>

---

## 18. 最终判断

Rebelle 网页原型的成功点不在某一个神奇滤镜，而在于它把水彩拆成了可交互的材料状态：水负责可动性，速度负责方向，湿颜料负责流动混色，沉积颜料负责干后稳定，纸张同时影响接触、流动、吸收和外观。Wet、Dry、Blow、Tilt、Smudge、Blend 只是对这些状态施加不同操作。

对 Sutu 而言，最稳妥的路线也是先建立这套最小材料闭环，再逐层增加毛细回流、颗粒化和光谱颜料。若一开始只做最终 RGB 的模糊和噪声，能模仿静态截图，却很难得到“重新加水后旧色再次活起来”“倾斜只推动湿区”“边缘在干燥过程中逐渐变深”这些真正决定水彩手感的动态行为。
