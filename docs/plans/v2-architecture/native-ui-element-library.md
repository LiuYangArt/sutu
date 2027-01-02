# Sutu 原生 UI 元素库与 Dev Mode 展厅

2027-01-01：新版 Rust + Slint UI 首先归纳现有 Sutu 的控件和样式，再由面板组合统一控件。不要每迁一个面板就重新实现按钮、滑条或交互。此文为实施设计与首轮源码盘点，不宣称 UI 已迁移。

## 分类原则

- 区分设计变量（颜色、字体、圆角、尺寸、间距、描边、层级）、通用元素、特定业务组合。以现有 `src/styles/global.css` 和 `docs/ui-guidelines.md` 为迁移参考，在 Slint 库中产生唯一原生 token 来源；不在各面板重复写常量，不保留两套需要人工同步的原生主题。
- 同样的外观和行为应有同一个实现。不同用途使用可读名称及明确变体（例如 `Button` 的 primary/secondary/danger，`Slider` 的 compact/regular），而不是 Button1、Button2 各自复制一份。不先造大量没有现有需求的变体。
- 控件负责样式、输入/焦点状态、基本交互和可访问性；应用面板只声明属性、组合布局、订阅事件与发出宿主命令。通用元素不读画布、全局 brush store、文件或 GPU；专用色盘、图层行、笔刷缩略图由普通元素与业务数据构成。保持绘画宿主独立；不要引入 WebView 或新 UI 框架。

## 首轮现有元素归类

| 元素族（暂定名） | 当前源码参照 | 归并方向 |
|---|---|---|
| Button / IconButton / ToggleButton | `src/components/SidePanel/LeftToolbar.tsx`、`src/components/BrushPanel/BrushPanelComponents.tsx` 的 P toggle、`src/components/Toolbar/BrushToolbar.tsx` | 文本/图标、工具选中、普通/强调/危险；hover、pressed、selected、disabled、focus；图标统一资源和 18px 工具栏基准 |
| Slider / NumericField / SliderRow | `Toolbar/BrushToolbar.tsx` Size、Flow、Opacity；`Toolbar/EditableNumericValue.tsx`；`BrushPanel/BrushPanelComponents.tsx` 的 SliderRow；`LayerPanel/index.tsx` opacity | 共用数值、范围、步进、线性/非线性映射、单位、编辑、禁用、拖拽开始/更新/提交/取消；compact 与 regular 是布局变体，可选压感 toggle；不复制数值解析或映射算法 |
| Select / Menu / MenuItem | `Toolbar/ToolbarSelect.tsx`、`Toolbar/AppMenu.tsx`、`Canvas/SelectionContextMenu.tsx`、BrushPanel SelectRow | 同一菜单项选中、禁用、子菜单、键盘导航与 Esc 关闭；下拉表与弹出菜单语义分开 |
| FloatingPanel / PanelHeader / ScrollArea / Dialog | `UI/FloatingPanel/index.tsx`、`ConfirmUnsavedChangesDialog/ConfirmUnsavedChangesDialog.tsx`、`UI/PanelLayer.tsx`、`UI/ToastLayer.tsx` | 统一标题栏、关闭、焦点、遮罩、滚动与拖拽；遵守当前浮动面板默认无最小化规范 |
| ColorSwatch / HueSlider / SaturationSquare | `ColorPanel/index.tsx`、`ColorPanel/VerticalHueSlider.tsx`、`ColorPanel/SaturationSquare.tsx` | 共享焦点、拖拽、尺寸和颜色格式，独特的颜色映射允许专用实现 |
| ListRow / Thumbnail / SectionHeader | `LayerPanel/index.tsx`、`BrushPanel/VirtualizedTipGrid.tsx`、`BrushPanel/BrushPresetThumbnail.tsx`、`HistoryPanel` | 选中、图标、缩略图、分组、虚拟列表；图层/历史/笔刷的领域操作不塞进通用行 |
| Field / Tabs / Checkbox / Tooltip / Divider / Toast | `SettingsPanel`、`NewFilePanel`、`UI/ToastLayer.tsx`、`Toolbar/AppMenu.tsx` 等 | 待逐面板实际比对后确定变体，仅在有真实使用点时加入库 |

上表是起点；完整迁移前逐面板核对具体视觉和行为，去除同义重复，补齐漏项。不把所有面板或绘画工具本身强行变成一个万能控件。

## Dev Mode → UI Element Library

- 在新版应用菜单仅当 Dev Mode 开启时提供 `UI Element Library`（中文可用 `UI 元素库`），打开独立 Slint 展厅/面板，不进入文档历史、不影响未保存画布。展示页面一定引用与正式 UI 完全相同的组件，不允许展示专用的复制版。关闭 Dev Mode 时隐藏入口，不暴露生产调试路由；不需要新网页或独立框架。
- 页面按元素族分组，显示名称、用途、可用变体和选中/悬停/按下/焦点/禁用等状态示例。真实交互可操作，尤其滑条数值点击编辑、键盘、边界、单位、非线性、拖离控件仍连续。用本地假状态和回调，不写真实文档、用户偏好或 GPU。提供可复制的最小 Slint 使用示例（如果已经有真实组件接口）；没有对应实现的项目标待迁移，不展示伪完成示例。
- `brush.size` 的常规 toolbar、Brush 面板与未来右键画布下方尺寸 slider 使用同一控件和同一数值映射（尺寸/范围、非线性、单位）。右键交互的锚定位置/捕获由原生画布宿主负责，滑条显示不能抢走绘画输入，单一配置提交所有者；两者通过现有独立 UI/宿主协议协调。不得用 Slint overlay 渲染画布或要求绘画热路径等待面板。
- 同一个 UI 库应支持 DPI 与缩放、深色主题和现有 Mica 风格的可移植等效，平台差异先记证据。图标来源与许可证沿用项目规范。按 `docs/standards/pointer-drag-session-model.md` 的会话规则迁移，适配 Slint/原生捕获；不自造每个 slider 的拖动状态机。

## 实施顺序与验收

1. 按实际现版 toolbar、Brush、Layer、Color、菜单/浮动面板逐项盘点，定出最少真变体和 token，先实现 2–3 个高频元素（Button/IconButton、Slider+NumericField）。
2. 建原生 `ui/slint-panel/ui/components/` 及同库展厅引用；Dev Mode 菜单与展厅入口接真实原生 UI，先验证 demo 使用同一组件定义。现有离屏 `panel.slint` 仅宿主隔离试验，不当成完整产品。
3. 真实迁移 Brush toolbar 等面板后再逐个扩充库；新功能优先引用现有元素，确需新元素时先加入库与展厅。把样式与行为回归放在库里，禁止新增同义手写控件和面板直接硬编码主题。尺寸/布局差异允许面板组合，不强制同尺寸。
4. 验证展厅独立显示；组件状态和边界、键盘、失焦、禁用 mid-drag、数位板连续拖拽；真机前先跑离屏与协议自动测试，手动窗口/实笔只在自动完成后由用户验收。确保修改 UI 元素只重编面板，不重编 GPU/绘画宿主，Dev Mode 不增加正式 UI 的依赖或二进制无必要体积。所有控件共享同一实现时再记录完成。

## HTML 审阅稿

[UI Element Library · 可交互视觉草案](native-ui-element-library.html)，独立 HTML，离线打开。12 类元素提供实际可试用的按钮状态、滑条数值、下拉/色彩/列表及画布尺寸浮层示例；保留现版主题变量作为基准，非 Slint 实现，不读写真实文档。

## 第二轮审阅：渐变与曲线专用元素（2027-01-01）

- **GradientRamp / GradientStop / Midpoint**：复用 `src/components/GradientEditor/GradientBar.tsx` 的色标、透明度标记、中点、顺序约束与采样语义；`StopEditor.tsx` 使用普通 Select/NumericField/ColorSwatch/Button，`PresetGrid.tsx` 使用 ListRow + GradientPreview。视觉优化先分离上透明度轨、下颜色轨，明确百分比、蓝色选中外框、菱形中点、端点可见性与稳定命中区。不要在迁移中偷偷更改原有渐变数学及透明度合成；点和中点拖离视觉区域的捕获、最小点数及相邻约束要做回归。
- **CurveGraph / CurveAnchor**：建议纳入。现版 `CurvesPanel` 与 `SettingsPanel/PressureCurveEditor.tsx` 已共同依赖 `CurveEditor/singleChannelCore.ts`、`useSingleChannelCurveEditor.ts`。原生迁移保留共同坐标转换、网格、控制点命中/选择、拖动边界、添加/删除点、数值框及通道显示。直方图、其他通道参考线为可选绘制数据；色彩调整、压感响应的曲线插值、端点规则与文档/配置写入由各自业务维护，不创建一个万能算法。
- 用户截图显示旧版 Curves GPU 预览 `SESSION_INVALID`（Curves session is no longer active）。这是会话生命周期问题，不是元素美观问题；新架构的验收须覆盖开始/结束、Preview 切换、拖动、Cancel/OK、切换文档/面板重连及旧回调不覆盖新会话，不借此次 HTML 设计预览修旧版或宣称已修复。
- HTML Draft 02 补充独立渐变轨道（含色标、中点、预设）及 RGB/压感两个使用共同图表交互的预览。布局、颜色、标记位置可先审；HTML 插值为视觉原型，真实数位板捕获、GPU 预览及原生性能都未测。
## 第三轮审阅：曲线算法与拖出删除是保留门禁

- 用户确认现版 Sutu 曲线数学已经对齐 Photoshop，**新架构必须保真迁移，不再设计替代曲线**。依据 src/utils/curvesRenderer.ts 的 natural cubic spline、节点归一化/控制点端点外推及最终 0–255 输出裁剪、LUT 量化；src/components/CurveEditor/singleChannelCore.ts 的 buildSingleChannelCurvePath 使用 natural + control_points，图像曲线 2048 采样、压感图 128 采样。原 native 实现需重用数学并移植仓库已有 Photoshop 输出样本/逐 LUT 比较、叠加 RGB 与各通道顺序、边界和端点，不只做视觉近似。截图示例：(0,0)、(50,172)、(255,255) 应出现自然三次曲线上冲后在顶部裁平，不能强制单调或逐段 y 范围裁剪。
- **拖出删除**：现版 useSingleChannelCurveEditor 对内部点计算未裁剪指针坐标、相邻点允许范围与实际 CSS 像素，任一方向 overshoot ≥36px 立即删除并结束此次节点编辑；端点不允许删除，8px 图像曲线/12px 压感命中半径、同一 x 1 单位选择容差。原生迁移保留其语义，DPI 适配后实测；拖动过程中禁用/重启面板需终止会话一次，仍按住的指针不能被透传为画布新笔画，必须新 Down 才开始。Delete 键和删除按钮亦应覆盖。
- Draft 03 将现版两个 TS 源模块通过 TypeScript transpile 直接内联（scripts/v2/refresh-native-ui-curve-reference.mjs），离线展厅 RGB/压感均调用同一个真实 buildSingleChannelCurvePath 与命中/范围 helper，不另造算法。HTML 的拖动新增实际 36px 规则；真实 GPU LUT/压感输入与 Slint 行为仍需后续原生验证。
- Curves SESSION_INVALID 回归：在 A 文档排入预览后切到 B 或更换 panel lease 再完成，禁止 A 的结果影响 B 的画布/历史或静默重新开启到错误目标；新 B session 正常后才验收。截图不证明旧问题具体原因，先用该独立失败用例定位。
- 本轮 HTML 实测：截图点 (50,172) 的 2048 点 SVG 路径与现版源码生成字符串完全一致；256 项 LUT 中 168 项达到 255 的顶部裁平。验证 34px 未删、38px 删除、继续保持按下不会新建点、端点不删、重新 Down 和 Delete 键；现版相关 curvesRenderer、CurvesPanel 和 PressureCurveEditor 三组 36 项测试通过。原生实现仍需同一 LUT 和真实输入/预览验收。

## 第四轮审阅：Submenu 安全三角形（2027-01-01）

- 用户参考 [Akash 的 Safe Triangle 演示](https://x.com/a1x45h/status/2115805964725367180)；当前 AppMenu 的 `onMouseEnter/onMouseLeave` 立即开关子菜单，`AppMenu.css` 用 `right:-8px; width:12px` 伪元素桥接，不能保护从 Open Recent 斜向子菜单后半段经过 Restore Checkpoint 等兄弟项的轨迹。新 UI 不使用菜单视觉重叠或扩大不可见命中区来绕过此问题。
- 共用 Menu / MenuItem 实现采用动态安全三角形（参考 [Floating UI safePolygon](https://floating-ui.com/docs/usehover#safepolygon)，仅借鉴交互，不引入 React 或外部运行库）：由指针最后位于激活父项的位置和实际已布局子菜单靠近父项一侧的两角形成；鼠标向目标移动且在三角形内时保持原子菜单与高亮，禁止路过兄弟项自动切换；离开三角形、反向或停止后恢复普通 hover。建议初始小间距 4–6 逻辑像素、短上限约 250–350ms（需交互验收，不是确定参数）。点击、键盘导航、Esc、屏外关闭不受延时限制。靠右屏边时翻转向左并重新计算几何；不得覆盖父菜单、鼠标点击或画布输入路由。
- 原生验证覆盖斜向上下穿越兄弟项、直接纵向切换、停顿/撤回、空/长子菜单、左开及 DPI/缩放、Esc/键盘/笔作为离散点击输入。安全区不是真实控件和全局遮罩，仅影响菜单 hover 切换。避免引入每帧轮询、画布线程或自定义绘画相关依赖。Dev Mode 展厅与实际菜单共享这一交互；现版 Tauri 暂不改。

## 第五轮审阅：独立 Dockable Panels（2027-01-01）

- 用户希望截图中的 Color / Layers 不被同一侧栏容器绑死，能单独收起、折叠、停靠侧边、拆开或组合。默认布局仍保留现版右侧 Color + Layers；面板自身使用稳定 PanelId 与统一 PanelShell（标题栏、拖动柄、折叠、隐藏、菜单），不持有 Dock 逻辑。
- 建议轻量 DockLayout：描述左右停靠区、水平/垂直 split 比例、tab group + active tab、collapsed / floating / hidden；布局变更以 Move / Split / Group / Collapse / Float / Hide / Reset 等明确事件作用于单一状态模型。独立布局配置版本化、启动恢复和非法/缺失 panel ID 的默认回退，不写入绘画文档或 Undo 历史，不产生第二份面板业务状态。隐藏/重新挂载后当前文档、色值、图层选择与笔刷状态不丢失。
- 第一版在主窗口同窗完成：标题栏拖动、目标边缘预览、上下组合或标签组合、分隔条调整、折叠、显示/隐藏、同窗悬浮、恢复默认布局。跨 OS 窗口与多显示器停靠以后单独验证，不为 Dock 引入其他 UI 框架。Slint 使用已有布局和 pointer 事件（[布局](https://docs.slint.dev/latest/docs/slint/guide/language/coding/positioning-and-layouts/)、[自定义控件](https://docs.slint.dev/latest/docs/slint/guide/development/custom-controls/)），不先做万能窗口管理器。
- 仅改 UI 布局及带 layout version、DPI 的热区/视口；调整面板不得重建文档、清理 GPU 权威瓦片、阻塞笔采样或产生绘画历史。拖动从 Down 到 Up/Cancel 始终由 UI session 拥有；布局改变/面板关闭/失焦时 fence，仍按住的 pointer 不得穿透画布。原生验收包括组合/拆分/折叠/停靠、取消拖拽、保存恢复、小窗口和 DPI、绘画时布局变更、无额外笔画/画布像素不变。Dev Mode 展厅引用同一 PanelShell 与 Dock 组件。

## 第六轮审阅：全工具 UI 查漏，画布 Gizmo 和专项控件（2027-01-01）

用户要求补齐 Free Transform/Warp、笔触长按 Curve Mode 等，并检查其余遗漏。源码盘点覆盖 src/stores/tool/schema.ts 的 brush/eraser/fan-brush/dodge/burn/eyedropper/gradient/transform/move/select/lasso/texture-lasso/zoom，以及 CanvasSurface、Toolbar 子工具、各业务面板、设置、命令和库。不是所有功能都做成独立 UI 元素：把现有相同外观/交互归并；复杂绘画行为由宿主/领域算法拥有。下表是查漏后的原生展示/实现清单，不代表当前已实现。

| 元素族 / 组合 | 源码依据 | 建议库边界 |
|---|---|---|
| TransformFrame / TransformHandle / PivotMarker | Canvas/TransformOverlay.tsx、transformHitTest.ts、Toolbar/TransformToolbar.tsx、freeTransform/useFreeTransformSessionController.ts | 蓝色边框 2px、8px 角/边柄、pivot、旋转命中及 cursor；X/Y/W/H/Angle、比例锁、局部 Undo/Redo、Apply/Cancel 用已有普通控件。移动/旋转/缩放/目标冻结、变换矩阵、GPU preview/commit 及局部历史独立于 UI |
| WarpMeshGuide / TangentHandle | Canvas/TransformOverlay.tsx、transformMath.ts、warpSurface.ts、warpMesh.ts、warpRasterizer.ts | 曲面边界、1/3 与 2/3 网格、角点/切线线段、平滑/折点状态、warp 模式切换；复用 frame 与圆形 handle 外观，不造新曲面算法、不将 debug soft-field 作为正式控件 |
| SplinePathOverlay / SplineAnchor / TangentLink / ToolActionBar | Canvas/StrokeSplineOverlay.tsx、strokeSplineOverlayUtils.ts、splineStroke/splineAnchorEditing.ts、LassoSplineAnchorContextMenu.tsx、useCanvasSplineSession.tsx、useCanvasLassoSplineSession.tsx | 笔触与 Lasso 共用 frame、节点（端点/turn/support）视觉、命中区别、切线柄、拖拽/节点菜单、闭合、圆/多边形转换、转笔触、提交/取消。调色 CurveGraph 的显示 token 可共享，但 natural spline 色彩曲线与几何 Bézier/笔触拟合数学各自保留。现版支持条件/节点删除约束不变 |
| HoldProgress / ActiveToolSession（行为，不是通用动画） | splineStroke/holdDetector.ts、useLastStrokeHoldBridge.ts、useLastStrokeSplineSession.ts | 笔刷/橡皮静止 held 触发，当前桥接默认约 1000ms，使用物理抖动半径与冻结输入。长按触发后一段 pointer 必须终止原笔会话，再进入 spline session；不能有双重笔画、取消时误提交或同一 Down 穿透。若未来提示长按进度，提示为只读 HUD，不修改触发阈值 |
| SelectionOutline / MaskPreview / FeatherField | Canvas/SelectionOverlay.tsx、SelectionContextMenu.tsx、SelectionFeatherDialog.tsx、Toolbar/SelectionToolbar.tsx、TextureLassoToolbar.tsx、stores/selection.ts | 蚂蚁线/可切换、填充预览、羽化对话框、选择形状、lasso 结果模式/纹理约束、布尔模式状态；像素遮罩和布尔算法不进 UI 库。Texture picker 复用 AssetGrid |
| BrushCursor / EyedropperSampleRing / PanZoomHUD / TilingFrame | Canvas/canvasUi/CanvasSurface.tsx、Toolbar/EyedropperToolbar.tsx、ZoomToolOptions.tsx | 笔刷大小/椭圆角度与压力视觉、吸管环/取样尺寸、视口 zoom/canvas 导引。只读 HUD 透明命中，不抢笔输入；实际采样、色彩管理、渲染纹理不进 Slint |
| AnchoredPopover / QuickPanel / AssetPicker | Canvas/BrushQuickPanel.tsx、ColorQuickPanel.tsx、BrushPanel/VirtualizedTipGrid.tsx、BrushLibrary、PatternLibrary、Toolbar/ToolTexturePicker.tsx、FanBrushTexturePicker.tsx、GradientToolbar.tsx | 统一弹出锚定、屏边翻转、关闭、输入归属、分组与 recent/favorite、已选缩略图网格/虚拟化、空/加载/失败。ColorQuickPanel 已直接使用 ColorPanel，原生亦同源；资产 ID 与导入工作由业务维护 |
| ToolPropertyRow / SegmentedControl / PreviewSelect | Toolbar/BrushToolbar.tsx、FanBrushToolbar.tsx、ToneOptions.tsx、GradientToolbar.tsx、SelectionToolbar.tsx、TransformToolbar.tsx、EyedropperToolbar.tsx、ZoomToolOptions.tsx、BrushPanel/settings | brush/eraser/fan/tone/渐变/移动/变换/选区/套索/缩放属性组合使用共享数值框、Slider、压力开关、图标分段、预览下拉；不同 brush math/工具参数只是 schema，不复制控件。Brush 直尺模式同样为 option/toggle |
| LinkedSizeFields / AnchorGrid / ResampleSelector | CanvasSizePanel/CanvasSizePanel.tsx、NewFilePanel/NewFilePanel.tsx、Toolbar/TransformToolbar.tsx | 宽高比锁/联动和单位、裁切/扩展与缩放模式，3×3 anchor 九宫格是专用元素；填充、resample、尺寸运算留文档层 |
| SearchableList / KeyChordField / KeyboardConflictState | CommandPalette/index.tsx、SettingsPanel/ShortcutKeysSettings.tsx、commands/registry.ts | 搜索、键盘导航、快捷键展示/录入/冲突、确认/重置；共用菜单行和 Field，注册与平台标签继续统一；焦点/Cancel 不触发画布快捷键 |
| AssetRow / ReorderHandle / ProgressState / DiagnosticPad | LayerPanelItem.tsx、LayerPanelPortals.tsx、HistoryPanel、BrushLibrary、PatternLibrary、QuickExportPanel、AppExitOverlay、SettingsPanel/RawTabletInputPad.tsx、DebugPanel | 图层/历史/资源列表拖动及可见/锁定状态；进度、忙态、错误/重试与确认退出防丢失；诊断 pad 与开发调试单独 Dev Mode，不纳入生产绘画路径 |

- **Canvas Gizmo 层与普通 Slint 元素库并列。** 共享颜色/圆角/字号、固定屏幕 px 命中尺寸、焦点态，但操作柄、选区和光标实际由原生宿主 top overlay 画；不要让 Slint 直接消费笔点；实时变形是 GPU/文档会话而不是 UI 动画。各工具共享 CanvasGeometry revision/DPI、Down→Up/Cancel 单属捕获、鼠标/笔命中、模态键盘路由与独立工具局部历史；同一 held pointer 在切换工具/取消/窗口重连时不可开始新笔画。显示/命中一致、DPI/zoom/平移、Esc/Enter、拖拽超出、若当前文档/图层变化则过期会话拒绝，作为迁移门禁。
- Artboard、AI、天空盒、Checkpoint 为之前的独立插件评估候选；保留已有公共控件和最小专业接口，不因为这次盘点而把潜在插件强行搬进核心 UI。旧版 Tauri 不改。
- Draft 04 HTML 新增 09 画布 Gizmos（Transform、Warp、Spline、选区/吸管、快捷面板静态视觉与基础控件）和 13 专项控件（尺寸锚点/连锁输入、命令列表/快捷键录入示例）。视觉样例不重新实现变形、路径拟合或压感，相比 Draft 03 调色/压感真实 curve helper 不变。

- Draft 04 headless 实测：13 分类、4 个 canvas 操作柄视觉样例、九宫格选择、快捷键录入/Esc、命令过滤/键盘选择与 400px 移动布局无横向溢出、无 page error；Draft 03 原内嵌曲线数学源码逐文本相同。截图 `artifacts/v2/native-slint/ui-catalog/gizmos-draft04.png`、`special-draft04.png`、`gizmos-mobile-draft04.png`。现版 `pnpm verify:standard` 2269 passed / 1 skipped / 8 todo，生产源码未改。

### 笔触长按 Curve Mode 的迁移验收

除图形外，复用现版约 1000ms 的 hold bridge 行为。用 fake clock 和真实输入序列模拟 Up 与 hold 同时到达、raw-history 尾包迟到、重复 hold；Up 先赢时普通笔触恰好一次，hold 被接受先赢时仅 spline session 接管，迟到 Up/尾包不得再次写入 raw stroke history。覆盖 Cancel、Apply、文档/图层过期、移动超半径、同一 Down 不穿透。此项是原生行为迁移合同，不是 HTML 原型已经实现的功能。

## 第七轮实施 · Slint 高频原语首批（2027-01-01）
- 实际 Slint 源码 `ui/slint-panel/ui/components/`：`theme.slint` 唯一原生 token（由现版 CSS 深色主题提取）；`button.slint` SutuButton normal/primary/danger、selected/disabled/hover/pressed/focus 与键盘/可访问性；`slider-field.slint` 统一轨道、满区命中、数值框（单位）、线性或指定 midpoint/exponent、键盘及 accessibility action。拖动保持本地 draft，并仅 Up 发送一次 commit；超出轨道 clamp，Escape、禁用、外部 committed 值改变取消，数值 Enter/失焦提交、Escape 取消。
- `Panel` 和 `ElementGallery` 直接引用同一组件定义，不再手写 Action。在测试面板真实命令链中 SliderField 通过宿主 SetBrushSize / config revision 提交，运行时现阶段仅支持 1–512px（不是原版 5000px 的产品覆盖）；展厅组件按旧 `sliderScales.ts` 1–5000、100 在 50%、第二段 exponent 2.5，0/25/50/75/100% 为 1/51/100/966/5000，反向映射误差测试通过。展厅 opacity 是线性假数据，不能写文档。Dev-only `UI Element Library` 开启入口存在且正式模式无 hit target，实际可见 app 的菜单/展厅窗口连接仍待后续独立 panel 运行时接线。
- 实际 Slint software window `--library-probe` 验证按钮变体/disabled、非线性映射、held draft 不提交、拖出右边界松开一次、Escape、禁用中途取消、数字编辑/取消、键盘步进、Dev gate，不显示真实窗口。旧的双 panel process proof 现在先 +8 由16→24，再共享 slider 到100、在途笔的冻结 brush 不变，替换 UI 后 Undo/Redo 恢复 540800 RGBA bytes；Host SHA 与 mtime 不变。两次 panel 编译换代通过，最终重编 B 2507ms。证据 `artifacts/v2/native-slint/ui-library-proof-20270101-172548`、对应 panel-proof summary。strict Slint Clippy、宿主 Clippy、2269 standard tests/1 skipped/8 todo、build audit 通过；root lock177/panel lock524 无新增依赖，累计 target 4478.7MiB 非发布体积。
- 本轮实现仅首批共享原语与真实 offscreen 交互，未迁移其他 13 类，不宣布完整 UI。后续实际独立面板接到 Win32 owner 的异步消息桥、Dev Mode Gallery 窗口及真正菜单，再扩充 IconButton/PanelShell、Dock、Gradient/Curve、Canvas Gizmos；旧算法和输入路径均不改变。

### 图层行/缩略图的 modifier 命中区验收（原版语义）

- 原版 `src/components/LayerPanel/LayerPanelItem.tsx` 与 `LayerPanel/index.tsx` 的 Ctrl/Cmd+primary 有两个不可合并的行为：**缩略图命中、且无 Shift/Alt** 从对应 LayerId 的 alpha 载入画布选区（停止 row action）；**行正文命中** 为图层多选 toggle。普通选择不写像素历史，Shift 范围按完整显示顺序与稳定 anchor LayerId，不按持久化数组或当前 fetched page。当前 native LayerPanel 仅提供普通行选择/单层属性编辑；未完成多选/alpha-selection 不允许 modifier click 退化成普通单选，也不显示尚未可用的 thumbnail alpha action。
- 两页及层序变化夹具：Ctrl/Cmd+正文只作用于该行；Ctrl/Cmd+缩略图只投递该 LayerId 的 alpha-selection intent；Shift 跨页以完整显示顺序稳定 anchor 解析。按下后回收/换页/重排/lease 变化或 doc/view revision 改变时取消旧输入，不能作用于新占位者；held stroke 不因 UI 选择/页重连而重定向。共享 Button/Slider 与 thumbnail 展示，但域 action 分开。

## Draft 05 · 2027-01-01 19:29 用户图稿反馈（新 UI 合同）

- 主题颜色本来可调，青色只是图稿示例，不把具体色值当产品硬约束。采用中性实心背景层级，删除纯装饰描边（普通按钮/数字框/面板/下拉/列表都优先底色区分）。仅保留有语义的轮廓，例如键盘焦点、渐变 marker 的明暗可读性、画布 gizmo/选区、直方图坐标网格。主按钮、选中 toggle 用主题 accent，danger 用 danger token；文字颜色随对比度调整。
- 圆角按包含关系计算同心：R_inner = max(0, R_outer - inset)。Draft 示例外壳16 logical px，6px内边距，对应子控件10px，子控件再内嵌4px则6px。不是所有元素一律同 radius；对紧贴外角的元素按实际边距算，DPI统一由逻辑坐标转换。
- 文本/数字框不显示浏览器原生上下 spinner（键盘数字编辑和明确快捷键仍可用）；Select popup 的当前已选项不另铺色，只有当前 hover（键盘焦点等价）一项高亮，触发器显示已选值，关闭后恢复。不同于有持久选中语义的图层或 toggle。
- SliderField 统一成 Blender 式整条实心进度填充 + 居中数值/单位，取消独立右侧数值框和细轨圆形 knob。单击进入数字编辑、不改数值；按下移动超过小阈值（示例4 logical px）进入相对拖拽，冻结起点数值/映射，实时 preview 不写业务，松开唯一 commit；边界 clamp，Escape/失焦捕获取消、禁用、值/identity/lease变化撤销旧 draft；Enter或完成编辑失焦提交，Escape恢复值。普通线性/原尺寸非线性映射保持，右键 brush-size HUD仍按激活值所在位置对齐初始 cursor，见 #250。
- GradientRamp 参照用户画稿与 Photoshop：上轨 opacity marker 黑=100% 不透明度、白=0%，中间值按反向灰度；下轨 marker 为实际颜色。marker尖端朝向渐变条，透明预览显示棋盘；中点圆形小标记与 stop 区别清楚。上/下空白轨**单击**添加对应 stop（从现有梯度取样起点）；拖动 marker 横向移动，越过**整个渐变设置 UI block**外边界即删除并终止该拖拽，不在迟到 up 重新新增。沿原 gradient store 保证每轨至少两个 stop，满足数量时端点也可删，位置排序按 stable ID；中点只修改插值，不当 stop 删除。仅高亮当前选中的 stop/中点，另轨数值行禁用；用户可切换激活轨。保持生产现有 gradient 插值/色彩空间与原 curve 数学，HTML只是可交互视觉原型。
- Draft05 HTML 实际隐藏 Edge 浏览器验证12个 Blender slider 的单击编辑、相对拖拽 release commit、Escape、spinner消失、Select仅hover、opacity黑/白、上下轨单击新增/越出 block删除、原 curve reference hash 保持及 400px 手机宽度无横溢。截图与脚本证据 artifacts/v2/native-slint/ui-catalog/draft05/。原生实际 Slint Button/SliderField 将按此合同更新；Gradient/Select尚待真实迁移，不把HTML当产品完成。

### Draft05 实际 Slint 首批控件落地（19:38）

- SutuTheme 改为可调整的中性色/强调色 token，外壳16px、inset6px、control radius10px，图层面板外壳使用同一半径；SutuButton 普通/选中/primary/danger 实心底，只有键盘焦点描边。SliderField 共用圆角填充、居中值及单位，点击进入 TextInput（无 spinner、自动全选），相对位移超过4px阈值才 preview，Up仅commit一次；外部 value/config revision/document/lease/identity 和禁用变化取消旧 session，Escape及捕获/focus退出取消拖拽，文本 Enter/失焦提交。当前真实 panel brush size上限512，展厅/HTML示例为原尺寸 1–5000、中点100、exponent2.5；同一 piecewise mapping，HUD初始 fill 锚定示例。
- 实际 offscreen Slint gallery 验证 press 不跳值、drag outside clamp/Up一次、Escape/disabled、单击文本与外部值取消、键盘步进、Dev gate；实际7条 LayerPanel命令+held身份门禁，opacity 相对拖拽至50%，brush单击编辑100；隐藏独立 peer+实际GPU/SQLite layer rev4 与普通 rev2通过、两次面板进程替换画布/undo-redo 540800 RGBA bytes不丢。native-window build/test与default/native strict Clippy、build audit通过，证据 artifacts/v2/native-slint/slint-draft05-proof-20270101-1938。没有新依赖，Slint继续独立无engine依赖，master未动。Gradient/Select仍为HTML交互参考，真实Slint迁移时实现该规范，暂不改旧产品或绘画热路径。

## Draft 06 · 19:43–19:44 用户连续细化

- **所有菜单同一组 token**：Select trigger / popup / App Menu / Context Menu / submenu / Command Palette 外圆角与 Normal 框一致（本稿10 logical px），内边距4px，菜单项圆角6px；不继承16px大面板圆角。Mouse hover 和键盘当前导航项统一中性灰，只有一个当前指向高亮，不把已选值、可执行命令/Dev入口当持久激活；真正已激活的工具/图层/按钮仍用主题激活色。Safe Triangle、左右翻向和间隙行为继续沿前述规则。
- HTML 所有4个原生 select（Free Transform mode、Gradient source、Curves channel、Canvas Size extension fill）用同一个可见 Select/Popup，原 select 仅隐式值模型，原工具 change handler、禁用与值同步保留；不会再出现系统蓝色 option。加入同样样式的画布右键菜单示意，Command Palette键盘/鼠标当前项统一灰色。实际 Slint theme 补 menu-radius/inset/item/hover token，等待真实菜单控件接入。
- Gradient marker 改真实圆角 SVG 路径，尖顶、肩部与底角小圆弧，保留尖端方向、必要明暗轮廓；中点圆形位置离 ramp 约11 logical px，不贴条边。与 Draft05 同一 marker stable ID/点击添加/拖出整个编辑区删除/至少两个 stop，原曲线与梯度计算不变。
- Dialog Cancel 不再 ghost，secondary 用与背景明确区分的中性实心灰（当前示例 #3d3d3d / 容器 #242424）；primary/danger 仍分级。真实 Slint新增 ButtonVariant.secondary 并加入共享展厅验证，主题色值仍为可调变量。
- Draft06 实际隐藏 Edge 验证12条滑条与先前行为、四个统一Select（系统原生控件不可见）、菜单trigger/popup/行R10/10/6、右键与命令面板灰hover、圆角marker与≥8px中点间隙、取消底色、原曲线hash、400px无横溢。证据 artifacts/v2/native-slint/ui-catalog/draft06/。实际 Slint secondary & theme native-window build/strict Clippy/gallery probe通过，尚未实现真正原生菜单/渐变工具。


## Draft 07 · 浮动面板与滑条标签（19:56–19:57）

- FloatingPanel/PanelShell：外框实心无描边，标题栏与外框同色。Layers / Color 等可组合标签从左排列；活动页签使用与内容区完全相同的底色，底边直接连通内容，无分割线；非活动页签低对比中性色文字，无持久底色。内圆角仍由外圆角减内边距确定；右侧统一菜单和关闭 X，X 普通状态无底色，只有 hover（键盘焦点可见）才显示圆形灰底，不使用主题激活色。图标、文字和命中区随逻辑 DPI 缩放。
- SliderRow 左侧标签使用同组固定宽度（或由同组最长标签确定），**文字右对齐**；有压感切换时统一对齐到切换按钮前，无切换则对齐到 slider 前，保留固定间距，数值仍在 slider 内居中。Compact/Regular/HUD 一致，不修改任何滑条算法。
- HTML 展厅实现标签切换、键盘方向导航、面板菜单折叠/展开与关闭后恢复；保留独立 DockLayout 中的拖动、停靠、组合及拆分合同，暂不冒充原生 Dock 已完成。原生 PanelShell/SliderRow 迁移时引用同一规则。

- Draft07 隐藏 Edge 验证：活动页签与内容同色、非活动透明、X 默认无底色/悬停圆形灰底、方向键切换、菜单折叠/展开、关闭/恢复、全部 12 个 SliderRow 标签右对齐；Draft06 原交互与 400px 宽度回归全通过。证据 artifacts/v2/native-slint/ui-catalog/draft07/。

## Draft 08 · 滑条拖动不描边（19:59）

- SliderField 鼠标按下、相对拖动及松开后的鼠标焦点不显示外框，只更新填充和居中数值；数字编辑仍显示焦点提示，通过键盘导航或调整时保留可见焦点。拖拽中断、Escape、禁用、值/身份变化仍沿既定事务模型；不改变值映射、拖拽阈值和提交时机。HTML 和共享 Slint 一致。

- PanelShell 生命周期验收：普通有效数字编辑的 Enter / 控件间正常失焦仅提交一次；显式切换标签、关闭、隐藏、停靠/拆分、身份或 lease 失效先取消未提交数字 draft 和 held drag，再移除或转移焦点，不能让 teardown 的 blur 意外应用；恢复焦点到可见活动标签或重新打开入口，仍按住 pointer 不穿透画布。原生 PanelShell 落地时对真实 SliderField 增加上述测试。
- Draft08 隐藏 Edge 在 press、held drag、release 断言无描边，数字编辑和键盘调整有提示，全部 Draft07 回归通过；实际 Slint gallery 同类断言、native-window build 与 strict Clippy 通过。证据 artifacts/v2/native-slint/ui-catalog/draft08/。

## Draft 09 · Panel tabs 连接圆角与 hover（20:02）

- 活动标签和内容区同色连接处用内凹圆弧过渡（逻辑半径与内容圆角共用 token），去掉硬直角；首个活动标签与内容左边缘自然连通无需左侧圆弧，其他活动标签两边均有圆弧。非第一个标签激活时，内容区左上恢复自身圆角。折叠后无内容连接，不绘制内凹角。
- 未激活标签 hover 显示独立四面圆角的中性灰实心底，底缘与内容区留 5 logical px 空隙；普通状态透明，保持低调文字；活动标签仍与下方内容相连。标签切换、键盘焦点与关闭/折叠行为不变，原生 PanelShell 迁移时使用相同几何规则。

- 标题文字由 15px 调整到 13 logical px，正常字重，保留舒适水平留白和同等点击区。

- Draft09 实际隐藏 Edge 回归验证两种 active tab 的内凹圆弧、首个标签左角、折叠不出圆弧、非活动 hover 四角和底部空隙、实际 13px 字号、400px 宽度及 Draft08 全交互通过；证据 artifacts/v2/native-slint/ui-catalog/draft09/。

## Draft 10 · 有限范围数值统一可编辑 SliderField（20:10）

- 明确上下限且通常微调的数值（opacity/location/flow/hardness/spacing/angle、曲线 input/output、压感 0–1 等）统一用共享 SliderField：点击直接输入，拖动时显示 draft、松手唯一提交，不另造独立输入框和数值算法。文本、ID、跨很大范围以精确输入为主的画布宽高仍使用 Field；保留合法范围与键盘输入。
- 渐变两轨位置和透明度、图像与压感曲线坐标复用同一 HTML SliderField，支持整数/小数步进，值随选中 marker/控制点实时同步；另一轨及中点选中时 stop 数值禁用。外部值/identity/disabled 变动先取消 draft，避免向错误 marker/点提交；业务校验决定最终坐标，保留现有曲线数学、端点规则、拖出删除逻辑。真实原生阶段沿这一合同迁移，当前仅 HTML 专用工具 UI。

- Draft10 实际隐藏 Edge 19 个共享滑条；已验证渐变透明度键入/拖动预览与释放提交/Escape、位置移动和 inactive/midpoint 禁用、曲线坐标精确输入与另一轴保持、压感 0.01 键盘步进、删除点后禁用、原曲线 source hash 及此前交互、400px 宽度；截图证据 artifacts/v2/native-slint/ui-catalog/draft10/。

## 实际 Slint Select · Round 62

- Draft06 菜单 token 实际迁移共享 SutuSelect：trigger/popup 同 R10、4px inset、row R6、灰 #414141 唯一 hover 或键盘导航项，无已选色块；trigger 显示权威值。PopupWindow 支持上下布局、外部点击/Esc 取消、键盘上下与 Enter/Space 提交、可访问 combobox/list。菜单仅在 host enabled 且 identity 仍匹配时提交；值/选项/身份更新或 disabled 取消，不另存应用状态。LayerPanel 与 Dev Mode ElementGallery 引用同一组件，展厅假数据不进文档。
- 真实 Slint 软件窗口像素快照验证当前 Screen 已选时，Multiply hover 为 RGB(65,65,65)，Screen 行为容器 RGB(36,36,36)，无重复选中高亮；四种菜单项真实点击、keyboard/Esc、外部点击、禁用中断均通过。实际独立 panel 进程 held menu item 期间修改 identity 后 release 不产生错误请求。生产 LayerPanel 只公开已验证的 Normal/Multiply/Screen/Overlay，owner revision/lease 与历史/恢复见 Round62。其他 Menu / Context Menu / Safe Triangle、Dock/PanelShell 与专用工具仍待落地。

- Round 63：LayerPanel Select 已开放十种原版支持的图层混合模式，十项实际点击和共享样式/取消验证通过；更多模式需要统一滚动与键盘定位，并保留选中语义。不扩展笔刷颜料混合，亦不修改旧版 UI。

- Round64：共享 Select 长列表有固定可见行上限（默认10）、稳定绝对索引窗口、滚轮和同主题 R4/R3 scroll track/thumb；thumb 拖动保留抓取偏移，不在按下时跳跃。重新打开显示当前选项所在页，Home/End/PageUp/PageDown/上下键保证导航可见但不改值，Enter/Space 唯一提交；滚动中退役旧 row press（generation + absolute index gate），焦点/身份失效仍取消。Dev Mode 增加 24 条假数据长菜单，六行可见，实际 Slint 软件窗口验证滚轮、拖动、键盘跳转、Escape、滚动中 held row release 不误选、新位置真实点击，原十项和 single gray hover 也通过。不能把长列表滚动当成尚未实现的通用嵌套 Menu/Safe Triangle。

- Round65：产品图层下拉现有19种模式，复用长列表与单灰 hover，键盘可以从首项导航并揭示末项，真实 Slint End/Enter 选择 Divide 走既有 owner，未新增颜料混合。

- Round67：旧产品27种既有图层混合模式均可在共享 Select 中访问，长列表支持实际 Dev Mode/生产同控件导航。后续正式面板可按原 Photoshop 式分组优化顺序与分隔线；仍不表示颜料混合功能已实现。

## 实际 Slint HSVColorPicker · Round68

- 原 ColorPanel 默认 HSV 方块与垂直 hue rail 现由共享 SutuHSVPicker 实现，Dev Mode gallery 与 RoundBrush 的前景色 swatch popover 共用；采用原 colorUtils 的 HSVA→RGB 公式、左白右色/上亮下黑、0到360色相、RGB 预览。按下与拖动只更新本地连续 HSV draft，不把已量化 RGB 反馈扰动拖动；松开一次完整 RGB 版本化命令，Escape/焦点/身份或 disabled 取消。外部灰与关闭/重开弹窗时保留最后 hue；不声称已完成完整 ColorPanel、背景色/Hex、历史收藏、独立可停靠面板或 #255 感知色盘。不同色盘今后沿同一 RGB owner 接口，#256 颜料混色仍待选方案。
- 实际 software-rendered Slint 颜色像素验证梯度方向，原 TS 10 个 HSV→HEX 样本逐个一致；灰色状态换 hue 不发无效命令、popup 关闭重开 blue 记忆、绿→外部 #808080→饱和返回 #008000、慢速跨重复字节、拖动出控件后再进入及松手、禁用/Escape/旧身份均真实 offscreen 通过。真实 GPU 窗口流程从 swatch 点开、SV 拖动得 red180 再沿原数值行得到 RGB180/60/30，配置 revision 数不增加；两笔/橡皮/SQLite 重开回归通过，仍是合成输入；真人 Wacom 笔离开再进入/手感最终单列验收。

## 主题自定义 · 2027-01-02 调研

用户希望用少量统一参数自定义主题：基础颜色和交互状态、圆角与内边距的同心派生、描边/投影/内发光、快速 Snappy 动效。统一的版本化 JSON 设计、状态推导、Slint 实现边界及验收见 [native-theme-design.md](native-theme-design.md)。目前仅调研与设计，不提前实现主题编辑器或更改渲染器，继续保持 Draft10 已确认外观和交互行为。

- Round89：产品 Brush/Eraser 独立切换复用 SutuButton、RoundBrushControls、SliderField 与现有状态 token；独立橡皮禁用无意义的颜色/擦除开关，矩形选区独立，按 B/E 不重建画布或历史。真实 Slint offscreen 控件合约与 GPU owner 分别验证；并非已完成最终工具栏、背景色橡皮或完整笔刷预设库。


### 原生渐变控件接入（R107）
共享 Slint GradientEditor/GradientRamp 首次用于 live G 工具与 Dev Mode Gallery。两条 marker 轨、中点圆形、棋盘色带、拖出完整 block 立即删除并终止旧拖拽、最少两点、标记位置和透明度 SliderField、来源 Select 和 HSV Popover、共用旧数学，已覆盖真实 Slint 点击/拖拽/迟到 Up 测试。当前 UI 编辑不反转标记轨，Reverse 只改变应用方向；当前背景默认白，旧预设管理/持久化和更多颜色状态后续迁移。HTML gallery 样式仍是审阅合同，正式 dock 与视觉密度待实际界面验收。

### 原生图层行交互（R122）
实际 LayerPanel 和 Slint Dev Mode Gallery 采用共享 ReorderGrip 六点拖拽手柄，配合主题中性 hover；移动超过4px才显示插入线，释放后一次 MoveTo、点击不误选；当前页内从显示 top-to-bottom 换算 owner bottom-to-top，其余用 Move up/down 和分页，不在拖动中直接改文档。Name… 内联 TextInput 选中原完整可见名，Enter/失焦提交、Esc取消；有界显示名若可能截断/净化，显示 Full replacement name 提示及空初稿，拒绝误将省略名当作真实名称保存。所有命令冻结 view identity、禁用/换文档/换分页取消，使用原有版本化 layer owner，实际 GUI 和独立进程9操作回归通过。正式 Dock/Tab 容器、跨页拖动、多选、缩略图和长名称按需读取仍待；HTML审阅页不宣称这些实际业务操作已接入。


### 原生标签框（R123）
`PanelTabFrame` 为共享轻量双标签容器，正式 Tool/Layers 与 Dev Mode 展厅 Layers/Color 同用。选中 tab 与面板相接，内侧凹圆角由主题 radius 和 tab-gap 派生；非选中 hover 中性实心灰，四角圆滑，鼠标点击无额外描边，键盘焦点仍可见。两页改为 300×650 logical px，固定顶部工具与历史栏、切换不触碰业务状态；150% DPI 软件渲染和实际交互、独立进程以及 hidden GPU 工作流通过。任意可停靠/分组/拖出/折叠、布局持久化、跨屏仍按 DockLayout 后续实现，不将此小型框架视为完整 docking。


### 原生 Free Transform（R126–R130）
正式 Tool 弹层与实际 Slint Dev Mode 展厅共享 TransformEditor：X/Y、比例、Link、角度用统一 SliderField，取消实心灰/主操作强调色，右对齐标签，画布原生轮廓8缩放点和1旋转点采用固定逻辑尺寸。R127/R128 同一工具可变换矩形、套索和羽化选区，图像与覆盖原子提交；标题统一 Free Transform，明确区分 Selected region 与 Whole layer（R130实际 GPU 冷归约精确非透明内容框，准备中禁止编辑/可取消；选区直接使用覆盖范围）；R129 通过共用按钮 Flip H/V 复用旧按照文档X/Y轴绕中心翻转行为，几何手柄不另外复制，不改原 UI token。数值/拖动与owner同一会话并最终一次提交；Warp/透视UI、任意大图层及最终gizmo样式未迁。基于真实 offscreen 渲染与hidden GPU frame/事务验证，仍待物理可见和实际绘画验收。

- **R131** Free Transform 共享 Slint TransformEditor / 画布 guide 新增 Free、Distort、Perspective、Skew 显式模式；分别绘制原8缩放/旋转、4角、4角反向对角、4边中点手柄。模式选中颜色与禁用状态沿用 SutuButton，准备中不可编辑；真实 owner 模式切换不丢已有四边形，仍用单会话 Apply/Cancel。Warp 曲面及自动 modifier 模式待迁。

- **R132** Warp 边界工具使用 Free Transform 共享模式选择与 Apply/Cancel，画布 4×4 Coons 网格、4角/8 Bézier tangent 复用同一 owner 捕获；弯曲形状能随后平移/缩放/旋转/反射。内部 push/pull 与 smooth/Alt 自动模式待迁，非新增一套 UI。

- **R133** Warp 网格内部 push/pull 接入同一画布捕获；旧默认 Gaussian 衰减和固定边界、24 项软场预算，焦点取消回退完整 draft；共享 Slint 提示已改为 corners / Bézier handles / inside-grid push-pull。参数调节、smooth tangent、自动 modifier 待迁。

- **R134** Brush/Eraser 静态 tip geometry：紧凑 Tip/RGB 切换，Roundness 1–100%、Angle 0–360° 共用 SliderField、版本化编辑/持笔冻结，保留静态 ABR asset；当前 cursor 仍按原圆形指示、静态 tip crosshair，下一步处理形状光标，不宣称完整 Shape Dynamics。

- **R135** Round/eraser 圆度与角度同步 OS brush cursor，保留 2048 physical px 界限、静态纹理 crosshair fallback；移动无重新创建，参数变更/zoom/DPI 更新。圆笔原样，资源像素验证通过。

- **R136** Rect/Lasso 工具页共享 Selection 控件：Select all、Invert，保留 Deselect/Clear，owner revision 双校验；旧 Ctrl+A/Ctrl+Shift+I，未选区反选无效，显式空选区仍可反选。实际 Slint 点击、15K 稀疏覆盖与 GPU soft-mask 通过。

- **R137** Rect/Lasso 共用 Selection modifier：Shift 加选、Ctrl 减选、Shift+Ctrl 交集，Down 冻结、Up 仅一次提交。拖动显示原轮廓及草稿，GPU 像素验证，无 Move 重算覆盖；工具页增加快捷键提示。其他旧编辑模式另迁。

- **R138** Selection Feather radius 0–1000 共用 SliderField、确认/取消、不在数值拖动时重建遮罩；独立可取消 CPU 冷任务，pending 禁用冲突操作，完成一次选择历史。实际 Slint 与隐藏 HWND/GPU recovery 验证通过；大 radius 预算限制有提示。

- **R140** 原生 Move (V) 独立工具按钮，系统移动光标、整层 Up commit、带选择的浮动偏移/Apply/Cancel，Ctrl+T 交接共用 TransformEditor；切换画笔单次锚定。未迁 Ctrl 点击选层与其他外部操作自动锚定，GPU/Slint 已验证核心路径。

- **R141** Move Ctrl+click 通过现有 Pick owner 冻结 Down 坐标，异步取每个候选层单像素 alpha，从顶层找可见非透明命中（允许锁定层）；同一图层选择入口，无 raster/history mutation。Tool页提示先 Apply 浮动选区再 Ctrl 选层；真实GPU与隐藏窗口合成输入验证通过。

- **R142** 控制面板退出/复连与 Canvas Move 所有者解耦：不取消已接受的拖动或浮动选区，重连只更新 lease，旧面板请求拒绝。Free Transform/Curves/Feather 面板模态退役语义不变；CPU 和 RTX5090 hidden owner 验证通过。

- **R143** 画布浮动 Move 的 Ctrl+S / Ctrl+Shift+S 自动锚定。等待准确的 GPU 文档版本才打开现有 Save As，Esc/Close 可取消等待的文件动作而不丢已接纳移动；已保存 clean root 上的浮动 Move 也能保存。新目标、旧目标保护、exact F16/选区回读均实际隐藏应用验证通过。

- **R144** Move idle floating 阶段按 Ctrl+D / Ctrl+A / Ctrl+Shift+I 锚定同一个冻结源，最终选区一次发布，Undo 一次恢复原像素及原覆盖；工具栏 Deselect 同一交互，不在 held/pending 可用。实际 Slint 点击及隐藏 GPU 三种选区命令验证通过。

- **R145** 浮动 Move 直接切到 Layers 面板另一行时先提交旧图层，再选新层；其他 layer mutations 仍在 pending 禁用。Ctrl+Z 只撤销当前浮动 Move，保留 redo；Ctrl+Y 在浮动时先锚定，旧 redo 清除。实际 Slint row/Undo/Redo 点击、CPU/隐藏 GPU 和 panel reconnect 验证通过。

- **R146** 原生全局 Pressure Curve 使用同一 CurveGraph/Draft，在 Brush/Eraser Tip 页打开：0–100% normalized、Linear/Soft/Hard/S/custom、拖出内部点删除、端点保护、OK/Cancel。实际鼠标操作与1025项旧 Float32 LUT 逐位对照通过，GPU Hard/Soft 响应不同且匹配CPU；不接图像调整预览或文档历史。当前仅应用会话配置，跨重启持久化及旧设置导入待迁，几何长按Spline独立。
