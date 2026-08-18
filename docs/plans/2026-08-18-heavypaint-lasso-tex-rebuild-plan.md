# HeavyPaint Lasso Tex 第二次重建方案

> 日期：2026-08-18  
> 状态：已按方案重建，等待人工手感对照  
> 替代：`2026-08-18-heavypaint-lasso-tex-implementation-plan.md` 与 `2026-08-18-heavypaint-lasso-tex-gpu-stroke-plan.md`  
> 原则：先完整撤销错误实现并证明旧功能恢复，再以独立绘画会话重建 Texture；任一阶段未通过门禁，不进入下一阶段。

## 1. 这次重建要解决什么

目标不是“让当前实现勉强显示颜色”，而是同时满足四项不可拆分的结果：

1. Lasso 的原有“选区”行为恢复并保持不变。
2. 原有纯色自动填充恢复并保持不变。
3. Texture 是 HeavyPaint `Lasso Tex + accumulate=true` 的实时绘画笔画：拖动时持续绘制，纹理随末段方向变化，抬笔后保留，一次撤销。
4. HeavyPaint 的 Jitter 完整生效：开放全局 `Jitter` 和独立的 `Color Stroke`；低频彩色色云由 Jitter 调节，整笔色偏由两者共同决定。

这次不接受以下“部分成功”作为完成：

- 只在抬笔后填贴图。
- 拖动中有预览，但抬笔后消失或重新生成另一张结果。
- Texture 可用，但选区或纯色发生回归。
- 只有随机黑点，没有 HeavyPaint 的径向密度、低频形变和彩色变化。
- 单元测试通过，但没有真实浏览器事件序列、像素和性能证据。

## 2. 已确认的失败及根因

### 2.1 公共结束链路被错误修改

错误实现给所有选区工具增加了新的取消入口，并把 `pointercancel/lostpointercapture` 直接映射为“恢复起笔快照”。正常 `pointerup` 释放 pointer capture 后可能继续收到尾随 `lostpointercapture`，于是刚完成的选区、纯色提交或 Texture 会话又被撤销。

根因不是浏览器偶发行为，而是终止事件没有“单次消费”规则，且 Texture 的取消语义污染了原有 Selection 的终止语义。

### 2.2 Texture 会话与 Selection commit 耦合

错误实现把 Texture 的异步提交塞进 `commitSelectionCreationPath`，导致公共选区提交的同步/异步时序被改变。Texture 失败时还会回落到普通选区，产生“没有颜色但出现选区”的静默降级。

### 2.3 Jitter 只做了不完整近似

当前 Lasso shader 直接对 RGB 噪声做线性偏移，没有复用 Fan 已实现的 `vibrantColorDelta`，也没有 HeavyPaint Lasso Tex 的整笔 `cjS` 色偏，更没有用户可调的 Jitter 和 Color Stroke。

HeavyPaint 中这两个参数职责不同：

- `clM / Jitter`：截图紧凑界面中的彩虹滑杆，是全局颜色变化乘数，同时缩放 `dC`、`cjS`、`txC` 等颜色通道。
- `cjS / Color Stroke`：工具高级参数，专门控制每次落笔的整体随机色偏；Lasso Tex 预设值为 `1.0`。

因此不能只开放一个笼统的 Color Variation，也不能把 `cjS` 写死后只让用户调 Jitter。

### 2.4 资产只匹配全局统计，没有匹配空间结构

当前程序化 alpha 图虽然大致匹配均值和非零像素比例，但边缘仍有大量均匀颗粒；HeavyPaint 参考图是明显的中心密、边缘快速衰减。只匹配直方图会得到“杂点”，不能得到相同的径向 wash。

### 2.5 验证覆盖错误

现有测试覆盖了函数调用和独立的 `pointercancel/lostpointercapture`，没有覆盖真实的：

```text
pointerdown -> 多次 pointermove -> pointerup -> releasePointerCapture -> lostpointercapture
```

也没有把“选区仍存在、纯色像素存在、Texture 像素持久存在”放进同一端到端回归矩阵。

### 2.6 Fan 的“纹理列表”本身是错误实现

当前 `FAN_BRUSH_TEXTURES` 的 `charcoal-taper`、`dry-fibers`、`wide-rake` 三项全部引用同一张 `fan-charcoal-bristles.png` 和同一张彩色噪声图，只改变 `scaleX/scaleY/cursorFadeStrength`。下拉菜单虽然显示三个名称和三个预览，实际并没有三张不同纹理。

这不是合理的纹理复用，而是把“纹理资产”和“Fan 专属采样参数”错误地混进同一个定义。此前据此判断 Lasso 不应共享 Fan texture list 是错误结论。

HeavyPaint 的真实模型相反：`state.js` 中的 `textures` 和 `toolTexturesInventory.js` 是所有工具共享的纹理目录，Fan/Lasso 只通过各自 preset 的 `tx` 选择默认项；形状、UV 缩放、repeat 和滤镜等仍由工具设置解释。同一张纹理可以被不同几何工具使用，并产生不同结果。

## 3. 不可破坏的行为契约

### 3.1 三种结果模式

| 模式 | 抬笔结果                                 | Selection 状态                           | 历史                             |
| ---- | ---------------------------------------- | ---------------------------------------- | -------------------------------- |
| 选区 | 生成原有选区和蚂蚁线                     | 使用原有 new/add/subtract/intersect 语义 | 原有 Selection history           |
| 纯色 | 使用原有 selection mask 自动填充活动图层 | 保留原有选区结果                         | 一次原有 fill/selection 历史语义 |
| 纹理 | 提交一次实时 Texture 绘画笔画            | 恢复到起笔前状态，不创建新选区           | 一次 stroke history              |

“选区”和“纯色”必须继续走当前 `HEAD` 中已经稳定的 Selection commit 与 auto-fill 路径。Texture 不能改变这两条路径的结束函数、等待顺序、快照恢复或 history 行为。

### 3.2 输入与终止事件

- 输入仍只经过现有统一 Pointer/原生输入入口，不新增 window 级绘画旁路。
- 每个 pointer session 只有一个终止事件能改变状态。
- 正常 `pointerup` 后的 `lostpointercapture` 必须是幂等空操作。
- `pointercancel` 和“没有先收到 pointerup 的 lost capture”只取消仍处于 active 状态的 Texture 会话。
- 不把 Texture 专用的 cancel 函数接入公共 Selection cancel。

### 3.3 GPU 与性能

- 实时阶段不生成整画布 Selection mask，不做 GPU→CPU readback。
- 同一时刻最多一个待绘制帧，只保留最新完整路径，不追赶 pointermove backlog。
- 一帧最多一次轮廓剖分、一次 mesh upload、一次 accumulator draw。
- 抬笔前后 GPU 像素保持一致；CPU 同步失败不能删除已经提交的 GPU 结果。

## 4. Phase 0：撤销错误实现并建立可信基线

这是实现前置条件，不是清理收尾。

### 4.1 撤销范围

执行时先按 `git diff` 逐文件归类，只撤销本轮未提交的 Lasso Tex 实现，不覆盖用户无关修改。目标包括：

- 恢复所有被修改的 Selection pointer、commit、auto-fill、GPU accumulator 公共文件到当前 `HEAD`。
- 删除本轮新增的 Lasso Texture session、bridge、pipeline、生成资产、libtess wrapper 和诊断文件。
- 移除仅为错误实现加入的依赖和 Vite/Vitest 配置。
- 保留研究文档与新的重建方案；旧方案标记为“已否决”，不得作为实现依据。

禁止保留兼容层、隐藏开关或未使用的旧代码。

### 4.2 基线门禁

撤销后、任何新功能代码开始前必须得到以下证据：

1. `git diff` 中不再包含错误实现文件或公共输入链路改动。
2. 原有 Selection 单测和自动填充测试通过。
3. 内置浏览器分别验证：自由套索选区、Alt 多边形、纯色自动填充、撤销/重做。
4. 明确触发 `pointerup -> lostpointercapture`，确认选区和纯色结果不消失。
5. 保存基线截图、事件日志和像素采样到 `artifacts/lasso-tex-rebuild/baseline/`。

Phase 0 未通过时只修复或定位基线问题，不允许开始 Texture。

## 5. 产品与 UX 设计

### 5.1 结果模式改为下拉菜单

Lasso 顶栏使用一个紧凑下拉菜单：

```text
结果  [选区 ▾]
```

选项：

- 选区
- 纯色
- 纹理

直接复用吸管/渐变工具的 `blend-mode-select`、trigger、dropdown、option 样式和可访问性模式，不再创建三个并排按钮，也不另造菜单组件。

### 5.2 各模式显示的设置

| 模式 | 顶栏设置                                             |
| ---- | ---------------------------------------------------- |
| 选区 | 羽化                                                 |
| 纯色 | 不透明度                                             |
| 纹理 | 共享纹理选择器、大小、Jitter、Color Stroke、不透明度 |

Texture 的默认值锁定为 HeavyPaint Lasso Tex 参考值：size `200px`、Jitter `44%`、Color Stroke `100%`、opacity `100%`。Texture size 使用独立设置，不借用普通 Brush size，避免切工具时互相污染。

`Jitter` 与截图中的 HeavyPaint 主控一致；`Color Stroke` 使用 HeavyPaint 的高级参数名称和独立滑杆。两者均为 0–100%、支持直接编辑数值，并在 pointerdown 时锁存。本阶段不额外开放 `Color Noise`、`Tex Saturation` 和 `Color Vibrancy`，它们保持 Lasso Tex 预设值，避免顶栏继续膨胀。

Texture 模式必须显示与 Fan 完全相同的工具纹理选择器和选项集合。两个工具从同一个 `TOOL_TEXTURE_IDS` 枚举菜单，不允许复制数组、按工具隐藏选项或用相同图片伪造不同纹理。

Fan 和 Lasso 只保持各自独立的“当前选中纹理”：Fan 默认 `Charcoal Taper`，Lasso Tex 默认 `Radial Grain`。选择状态独立符合 HeavyPaint 的工具 preset 语义，但可选目录完全一致。

### 5.3 设置隔离

- `selectionAutoFillEnabled` 继续只服务现有 Select/旧自动填充，不用它编码 Lasso 三态。
- 新增独立的 `lassoResultMode`、`lassoTextureId`、`lassoTextureSize`、`lassoTextureJitter`、`lassoTextureColorStroke`。
- Fan 和 Lasso 不共享 Zustand 状态；切换其中一个工具的颜色变化设置不改变另一个工具。
- Fan 与 Lasso 的 `textureId` 类型和合法值来自同一个共享目录；各自保存选中值，不共享当前选择。
- 设置只保存当前正式字段，不增加旧错误字段的 migration 或 fallback。

## 6. 架构：三条输出路径隔离

### 6.1 保留一个手势来源

现有 Lasso 手势状态机仍然唯一负责：自由手绘、Alt 多边形、混合段、长按 Spline、点清理和最终路径。它只增加一个被动的、模式无关的生命周期通知：

```text
started(firstPoint)
updated(acceptedPathSnapshot)
finished(finalPathSnapshot, terminalReason)
suspended(reason)
```

通知不得：

- 改写 Pointer session 状态；
- 等待 GPU Promise；
- 调用 Selection snapshot restore；
- 决定公共 pointerup 是否结束；
- 自己监听 DOM 事件。

### 6.2 输出策略在 Canvas runtime 选择

`useCanvasSelectionToolRuntime` 根据锁存的起笔模式选择一个输出策略：

- `selection`：不订阅绘画通知，原 Selection 路径原样执行。
- `solid`：原 Selection 路径原样执行，仅启用现有 auto-fill 回调。
- `texture`：订阅路径通知并启动独立 Texture stroke；手势结束时只清理创建态，不进入 Selection commit。

模式在 pointerdown 时锁存。拖动期间切换下拉菜单只影响下一笔，并取消当前 Texture 笔画；不能让同一手势从 Selection 途中变成 Texture。

### 6.3 Texture 的独立状态机

Texture session 使用明确状态，所有终止事件都经过一次 CAS 式状态转换：

```text
idle -> starting -> active -> committing -> committed
                    \-> cancelling -> cancelled
```

规则：

- `pointerup` 只能把 `starting/active` 推进到 `committing`。
- `pointercancel` 只能把 `starting/active` 推进到 `cancelling`。
- `committing/committed/cancelling/cancelled` 收到任何尾随终止事件均为空操作。
- 贴图预热、起笔快照、最终 drain 都绑定 session id；旧 Promise 完成后不能操作新会话。
- `finish()` 返回结果只影响 Texture history，不回落到 Selection 或 Solid。

### 6.4 不修改公共 pointer completion 语义

禁止再次向 `pointerToolDispatch`、`pointerUpOrchestrator` 和 `useSelectionHandler` 的公共取消路径注入 `cancelSelectionCreation`。

如果 Texture 需要区分 terminal reason，只通过已有 completion prefix 向 Texture adapter 传递只读原因；原 Selection 的调用顺序和参数保持不变。实现评审时对这些文件做逐行 diff，任何超出“转发只读原因”的变化都必须撤回。

## 7. HeavyPaint 一致的实时绘制模型

### 7.1 几何与 UV

- 当前完整路径每个接受帧用 `libtess` NONZERO 规则剖分。
- 执行与 HeavyPaint 相同的 Delaunay edge refinement。
- UV 原点为当前末点。
- 方向为最后最多 5 个点中有效线段的单位向量平均。
- 基础尺度为 `size * 10`。
- shader 应用 `txX=-2.21`、`txY=-3` 和 distortion scale。
- 自交、凹形、重复点、退化末段都有固定 fixture。

几何模块是纯函数，不依赖 React、Selection store、Canvas2D 或 GPU。

### 7.2 accumulate

- 每个 RAF 取最新完整轮廓并重新剖分。
- 当前完整 mesh 以预乘 alpha `ONE / ONE_MINUS_SRC_ALPHA` 叠加到同一 persistent stroke accumulator。
- 不从起笔快照恢复上一帧；连续接受帧真实增加颗粒密度。
- pointerup drain 最新路径后，把 accumulator 一次提交到活动图层。
- 提交成功后 GPU 显示所有权继续有效，直到活动层同步完成，避免抬笔闪烁或消失。
- 一笔只产生一条 history；undo/redo 必须恢复完全相同的像素 hash。

### 7.3 帧调度与性能

- pointermove 只更新最新 path ref 和 dirty 标记。
- RAF 已挂起时不再创建 Promise 或第二个 RAF。
- GPU 初始化尚未完成时只保存最新路径；初始化完成后只画最新状态。
- pointerup 不追赶中间帧，只 drain 最终状态。
- 记录 path points、accepted frames、dropped frames、tessellation/draw/composite p50/p95。

如果完整剖分达不到性能门禁，先分析 path 采样密度和剖分成本；不允许退回整画布 mask、降低最终分辨率或跳过最终点来掩盖问题。

## 8. Jitter 与 Color Stroke：复用 Fan 的真实共性

### 8.1 复用内容

从 Fan 提取一个小型共享颜色变化模块，作为 Fan 与 Lasso 的单一算法来源：

- 0–100% Jitter UI 值到 HeavyPaint `clM * 0.5` 的映射。
- `vibrantColorDelta`：亮度分量与 RGB 色度的 vibrancy 混合。
- 稳定 stroke seed/hash 规则。
- 彩色噪声纹理的加载、sampler 与缓存基础设施。

Fan 的 shader 改为引用同一 WGSL 片段/生成源，并用现有 Fan golden test 证明输出没有改变。

### 8.2 Lasso 专属部分

Lasso Texture 在共享算法上应用自己的 HeavyPaint 参数。`Jitter` 是全局乘数，`Color Stroke` 是整笔色偏的独立强度：

```text
jitter = jitterUI / 100
colorStroke = colorStrokeUI / 100
scale = jitter * 0.5
dC = 0.29 * scale       // 低频像素色云，shader 内 ×6
cjS = colorStroke * scale // 整笔统一色偏
txC = 1.0 * scale       // 贴图 RGB 调制
cjV = 2.0               // 增强色度而不变灰
cjP = 0                 // 不做逐顶点随机色
```

HeavyPaint Lasso Tex 默认 `jitter=0.44`、`colorStroke=1.0`，所以有效 `cjS=0.22`。这就是此前所说的“少量色偏”的来源；“少量”来自 Jitter 的乘法结果，不代表 Color Stroke 参数不可调。

低频噪声 `RGB` 同时控制彩色色云，`RG` 控制纹理形变，使颜色与形变空间相关；采样频率为 Lasso 专属的 `dX=0.022`、`dY=0.026`，不能照搬 Fan 的高频值。

整笔 `cjS` 的强度、Jitter 和稳定随机结果都在 pointerdown 时锁存，预览、最终提交、undo/redo 使用同一结果。

### 8.3 不复用内容

- 不共享 Fan store 或 preset state。
- 不复用 Fan 的 bristle mask、fan geometry、progress decay、压力频率和 cursor fade。
- 不复用当前错误的 `FAN_BRUSH_TEXTURES` 数据结构；先把资产目录与 Fan 专属参数拆开，再让 Fan/Lasso 使用同一个真实目录。
- 不为了抽象而重写两条 pipeline；只抽取已证明相同的颜色数学和资源生命周期。

## 9. 共享工具纹理目录与资产策略

### 9.1 数据模型

建立唯一的共享目录，结构只描述纹理资产本身：

```text
ToolTextureDefinition
  id
  alpha/color asset URL
  preview URL
  wrap/filter/premultiply metadata
  i18n label key
```

以下内容不得放进共享纹理定义：Fan 的 `scaleX/scaleY/centerV/cursorFadeStrength`、Lasso 的 `txX/txY/dA/dX/dY`、几何类型和 accumulate 行为。这些属于各工具 preset/render settings。

提供一个通用 `ToolTexturePicker`，Fan Toolbar 与 Lasso Texture Toolbar 传入各自的 `selectedId/onSelect`，但菜单项始终直接来自同一个共享目录。

### 9.2 首批目录内容

首批至少包含四张真实且互不相同的资产，两边菜单同时显示：

| 目录项         | 参考语义                                | 默认工具  |
| -------------- | --------------------------------------- | --------- |
| Charcoal Taper | `oil_taper` 等效长丝/炭笔遮罩           | Fan       |
| Dry Fibers     | `fiber` 等效干纤维遮罩                  | —         |
| Wide Rake      | `rake` 等效宽排刷遮罩                   | —         |
| Radial Grain   | `radialGradientGrainy` 等效径向颗粒遮罩 | Lasso Tex |

当前三个 Fan 选项共用同一位图的做法必须删除。每个目录项的内容 hash、预览和固定 UV 采样必须不同；如果某项没有合格资产，就不允许只改名称或缩放参数后放进菜单。

同一纹理在 Fan 与 Lasso 中呈现不同是预期行为：纹理资产相同，几何、UV 和 accumulate 语义不同。验证必须证明“选项集合一致”和“各工具解释正确”，而不是要求两个工具画出相同形状。

### 9.3 默认路线

HeavyPaint 原始 `radialGradientGrainy.webp` 与 `noise_color_blur.webp` 只作为本地逆向参考，不直接提交，除非用户另行确认拥有可发布授权。

产品资产使用确定性程序化原创生成。Yunwu 生图不作为默认路线，因为它无法稳定保证 alpha 直方图、径向密度、无缝边界、固定 seed 和可重建性。

### 9.4 资产验收不再只看均值

径向颗粒 alpha 必须同时比较：

- 中心至边缘的分环密度曲线；
- alpha 直方图与非零比例；
- 颗粒连通域面积、长宽比和最近邻距离分布；
- 中心偏移、椭圆度和低频密度云；
- 固定 UV 区域的放大图。

彩色噪声必须比较：

- RGB 均值、方差和通道相关性；
- 多尺度功率谱；
- mirror-repeat 边界连续性；
- 经 Lasso shader 后的形变/色云相关性。

只有“单张资产统计 + 最终渲染对照”同时通过才可提交。若原创资产无法达到视觉基线，停止交付并报告差异；不靠提高 opacity 或额外撒点伪装。

## 10. 模块与预计文件

### 10.1 新增的独立模块

| 模块                                                           | 职责                                                            |
| -------------------------------------------------------------- | --------------------------------------------------------------- |
| `src/gpu/toolTextures/` / `src/stores/toolTextures.ts`         | Fan/Lasso 共用的真实纹理目录、元数据、加载缓存与 sampler        |
| `src/components/Toolbar/ToolTexturePicker.tsx`                 | 两个工具共用的纹理下拉菜单                                      |
| `src/gpu/colorVariation/`                                      | Fan/Lasso 共用的映射、稳定随机、WGSL 颜色函数和噪声资源生命周期 |
| `src/gpu/lassoTexture/lassoGeometry.ts`                        | 清理路径、NONZERO tessellation、Delaunay refinement、UV、bounds |
| `src/gpu/lassoTexture/LassoTexturePipeline.ts`                 | 持久 GPU 资源、一次 mesh draw、专用 shader                      |
| `src/components/Canvas/lassoTexture/useLassoTextureSession.ts` | latest-only 调度和独立终止状态机                                |
| `scripts/generate-lasso-textures.mjs`                          | 可重建的原创资产生成及统计报告                                  |

### 10.2 允许的小范围接入

- `SelectionToolbar.tsx`、`Toolbar.css`：结果下拉和按模式显示设置。
- settings schema/defaults/normalizers/store 与中英文 i18n。
- Canvas runtime：锁存模式，选择原有 Selection/Solid 或独立 Texture strategy。
- GPU accumulator/renderer：仅新增通用的 mesh draw/commit seam；不得改变普通 brush 和 Fan 的现有生命周期。
- Lasso gesture handler：只允许发出被动路径通知和 Texture 模式的“跳过 Selection commit”决策；原提交代码保持原顺序。

### 10.3 明确禁止修改

除非先提供独立缺陷证据并重新评审，实施不得改变：

- Unified input router/gate。
- 公共 pointer capture 的释放规则。
- Selection mask worker 和原有 selection commit 算法。
- Solid fill GPU shader/合成算法。
- Fan geometry 和 Fan preset 数值。

## 11. 分阶段实施与停线门禁

### Phase 0：恢复基线

完成第 4 节全部事项。产物：基线截图、日志、测试报告。

### Phase 1：离线一致性核心

1. 拆分当前 Fan 的假纹理列表，建立共享目录和真实的独立资产。
2. 完成 geometry 纯函数和 fixture。
3. 提取 Jitter/颜色变化的共用数学，证明 Fan golden 不变。
4. 在离屏 GPU target 分别用 Fan/Lasso 渲染共享目录的每张纹理，不接 Canvas 输入。

门禁：Fan/Lasso 菜单选项集合完全相同；四张资产确实不同；方向、UV、Jitter、accumulate 像素测试和参考视觉对照通过。

### Phase 2：独立 Texture session

1. 完成显式状态机和 latest-only scheduler。
2. 接 persistent accumulator、preview、commit、cancel、history。
3. 用合成输入直接驱动 session，验证 pointerup 后保留、取消恢复、一次 undo。

门禁：不修改 Selection pointer completion；抬笔前后 hash 一致；尾随 lost capture 不改变结果。

### Phase 3：Lasso 手势接入

1. 增加被动路径通知和起笔模式锁存。
2. Texture 模式跳过 Selection commit；Selection/Solid 走原路径。
3. 接入 freehand、Alt polygonal、混合段、Spline、工具切换和窗口失焦。

门禁：三模式回归矩阵全部通过，任一旧功能失败立即撤销本阶段接入，不在公共路径继续补丁。

### Phase 4：Toolbar 与最终校准

1. 用现有样式实现结果下拉菜单。
2. 显示模式相关设置，补齐 i18n 和持久化测试。
3. 完成 HeavyPaint 对照视频、像素统计和 4K 性能测试。

门禁：视觉、正确性、性能和项目级验证全部通过后才可报告完成。

## 12. 验证矩阵

### 12.1 旧功能零回归

三种设备事件序列都验证 Selection 与 Solid：

1. `pointerup`。
2. `pointerup -> lostpointercapture`。
3. `pointercancel` 与未先 pointerup 的 `lostpointercapture`。

每种序列覆盖 freehand、Alt polygonal、Spline、new/add/subtract/intersect、undo/redo。断言必须包含 store 状态、蚂蚁线、活动层像素和历史条目数，不能只断言回调被调用。

### 12.2 Texture 正确性

- 起笔后拖动中出现像素。
- 改变最后 5 点方向后，纹理局部坐标确实旋转。
- 1/5/10 个接受帧的 alpha 单调增加。
- Jitter 0% 时无色云和整笔色偏；44% 匹配 HeavyPaint 默认；100% 仍稳定且不产生 NaN。
- Color Stroke 0% 时同一笔没有整体色偏但仍保留 Jitter 驱动的低频色云；100% 匹配 HeavyPaint Lasso Tex 预设。
- 同一路径、颜色、设置、seed 得到相同像素 hash。
- pointerup 前后 hash 一致；等待 CPU sync 后仍一致。
- pointercancel 恢复起笔前 hash。
- 一次 undo 清除整笔，一次 redo 精确恢复。
- 纹理加载/GPU draw 失败不产生 Selection、Solid 或半条历史。
- Fan 与 Lasso 的 texture picker 读取同一个 ID 集合；新增一个目录项后两边同时出现。
- 每个共享纹理在 Fan 和 Lasso 中都能绘制、提交、撤销，且不会套用另一个工具的 UV/几何参数。
- 首批四个纹理的资源 hash、预览 hash和固定 UV 样本均不同，禁止同图换名。

### 12.3 视觉基线

固定 2048×2048、透明和有色底各一组，使用相同颜色、size=200、opacity=100%、Jitter=44%、Color Stroke=100%，录制凸形、凹形、自交、方向转弯和重复叠画：

- HeavyPaint 原始帧序列；
- Sutu 帧序列；
- alpha/color 差分、径向密度曲线和直方图；
- Jitter 0/44/100 与 Color Stroke 0/50/100 的正交对照。

产物保存到 `artifacts/lasso-tex-rebuild/parity/`。

### 12.4 性能基线

在 4096×4096 画布、至少 5 秒长路径下记录：

- pointer event 到 preview present 的 p50/p95；
- tessellation、GPU draw、composite p50/p95；
- accepted/dropped frame 数；
- 抬笔到 commit 完成时间；
- pending frame/Promise 数峰值。

硬约束：pending frame 上限 1、无实时 readback、抬笔后不追赶旧帧、交互过程中无秒级停顿。具体毫秒阈值以 Phase 0 的同机 Fan/普通笔刷基线和项目 `<12ms` 输入目标共同确定并写入验证报告，不能在结果出来后放宽。

### 12.5 项目验证

- 代码修改按 `code-change-verification` 执行一次适用的最高 profile。
- 内置浏览器验证实际 UI、真实 pointer capture 序列和视觉结果。
- 保存测试日志、截图、视频、像素统计与性能 JSON。
- 结束后关闭开发服务器和调试进程。

## 13. 失败处理与回滚边界

- Phase 0 失败：停止 Texture 工作，先恢复可信基线。
- Fan golden 因共享目录或 Color Variation 重构而意外改变：撤销抽取方式；除“原来三个假纹理被替换成真实不同资产”这一明确产品修正外，不接受 Fan 几何与默认笔触漂移。
- 资产不达标：继续校准或停止，不把当前杂点资产作为占位交付。
- Texture session 需要修改公共 pointer completion 才能工作：判定架构不合格，返回 Phase 2 重设 seam。
- Selection/Solid 任一回归：完整撤销 Phase 3 接入，不继续追加条件分支。
- 性能不达标：先优化调度、路径采样和资源复用；不退回 mask fill，不牺牲最终像素。
- 纹理加载失败：阻止起笔并明确报错，不静默回落到其他模式。
- CPU 同步失败：保留 GPU 真相并标记待同步，不让笔画消失。

## 14. 开放问题与当前决策

1. **是否直接提交 HeavyPaint 原贴图？** 当前决策：否；只作本地参考。拥有明确发布授权后才可另行改变。
2. **是否共用 Fan texture list？** 当前决策：Fan 与 Lasso 共用一个新的真实工具纹理目录和同一个 picker；当前 `FAN_BRUSH_TEXTURES` 因三个选项共用同图而删除。两工具各自保存选中项和渲染参数。
3. **Texture 是否留下选区？** 当前决策：否；它是绘画 stroke，Selection 状态恢复为起笔前。Selection/Solid 模式分别承担选区需求。
4. **是否给 Texture 增加更多高级参数？** 当前决策：第一版提供 size、Jitter、Color Stroke、opacity；`Color Noise`、`Tex Saturation`、`Color Vibrancy` 等其他参数锁定 HeavyPaint preset。
5. **是否使用 Yunwu 生图？** 当前决策：否；除非确定性生成长期无法达到自然度，且生成结果仍须经过通道重建和全部统计门禁。

## 15. 方案反向审查记录

本方案写完后按“会不会再次破坏旧功能、是否真的复刻 HeavyPaint、能否用证据验收”重新审查，发现并修正了以下风险：

1. **风险：只说回滚，没有把回滚设为阻塞门禁。** 修正：增加 Phase 0，必须先得到真实浏览器基线和尾随 lost capture 证据。
2. **风险：Texture cancel 再次侵入公共 Selection。** 修正：明确禁止把 Texture cancel 接到公共 dispatch；Texture 用独立单终止状态机。
3. **风险：所谓“复用 Fan”变成共享状态或改变 Fan 视觉。** 修正：只抽取颜色数学与资源生命周期；Fan golden 不变是 Phase 1 门禁。
4. **风险：Jitter 仍只实现噪声色云，Color Stroke 被写死。** 修正：独立开放 `Jitter/clM` 和 `Color Stroke/cjS`，把 `dC + cjS + txC + cjV` 与起笔锁存 seed 全部纳入规格和正交像素测试。
5. **风险：继续用全局统计相似的杂点资产。** 修正：加入径向曲线、连通域、最近邻、功率谱和最终渲染双重验收。
6. **风险：模式切换时同一手势行为漂移。** 修正：结果模式在 pointerdown 锁存，只影响下一笔。
7. **风险：单测继续漏掉真实浏览器终止序列。** 修正：把 `pointerup -> lostpointercapture` 放入三模式强制回归矩阵，并断言最终像素和状态。
8. **风险：性能优化改变 accumulate 语义。** 修正：只丢显示帧、不丢路径点，最终帧必须 drain；禁止以 mask fill 或最终降质兜底。
9. **风险：把当前 Fan 的假纹理列表当成合理抽象，继续让 Lasso 使用另一套目录。** 修正：核对 HeavyPaint 的共享 `textures/toolTexturesInventory` 后，改为单一真实目录、通用 picker、独立工具 preset，并增加同图换名检测。

审查结论：在 Phase 0、独立 Texture 状态机和三模式端到端门禁真正执行的前提下，该方案可以进入实施；如果实施者跳过任一门禁，则不得声称按本方案完成。
