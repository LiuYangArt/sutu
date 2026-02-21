# Free Transform（对齐 Photoshop）设计文档

**日期**: 2026-02-21  
**关联 Issue**: #130  
**状态**: In Progress（设计+实现跟踪）  
**最近更新**: 2026-02-21

## 0. 实施任务清单与完成状态（Task List）

说明：以下状态按当前分支代码实际落地情况更新。  
标记含义：`✅ 完成` / `🟡 部分完成` / `❌ 未完成`。

| ID | 任务 | 状态 | 完成情况 |
| --- | --- | --- | --- |
| T1 | 类型与公共接口（`ToolType='transform'`、transform types、导出） | ✅ | 已落地：`src/types/transform.ts`、`src/stores/tool.ts`、相关 `ToolType` 白名单同步。 |
| T2 | 会话状态机与目标解析（进入/提交/取消/本地历史） | ✅ | 已落地：`useFreeTransformTool` 支持会话、本地 undo/redo、Enter/Esc、自动提交。 |
| T3 | Overlay 与属性栏（PS 风格控制框、8 点、pivot、模式显示） | 🟡 | 属性栏已完成；控制框与控制点已改为 `SVG overlay` 绘制，需继续做手工验收稳定性。 |
| T4 | 指针/键盘路由（`Ctrl/Cmd+T`、transform 专用 pointer 分发） | ✅ | 已接入 `useKeyboardShortcuts` + `usePointerHandlers` + Canvas 全局 undo/redo 路由。 |
| T5 | 文档历史单条提交（`Free Transform`）+ undo/redo | ✅ | 已落地 `TransformEntry`、`pushTransform`、timeline 标签与历史回放分支。 |
| T6 | 选区跟随变形（提交时 selection before/after） | 🟡 | 已实现“提交后选区快照跟随”，当前基于 affine 路径；尚未切换为 GPU 变形 mask 主路径。 |
| T7 | GPU 全链路（预览/提交/selection transform 真正走 transform shader） | ❌ | 仅完成 API 与 shader 占位接线；`GpuCanvasRenderer` 的 transform preview/commit 仍为 staged/stub。 |
| T8 | 右键模式菜单（Auto + 六模式） | ❌ | 尚未落地。当前以属性栏模式切换为主。 |
| T9 | i18n 文案补齐（en-US/zh-CN） | ✅ | transform 模式、属性、动作、toast、history 文案已补齐。 |
| T10 | 自动化测试（math、hook、history、timeline、shader） | ✅ | 已补齐并通过相关测试；全量测试通过。 |

### 0.1 当前里程碑判断

1. 用户可进入 `Ctrl/Cmd+T` 会话并进行基础变换编辑。
2. 历史模型与提交语义已经成型（会话内本地历史 + 提交后单条文档历史）。
3. 距离“按计划一次完成 A+B+C 的全 GPU Free Transform”仍有关键缺口：GPU 真实提交链路与右键模式菜单。

## 1. 结论（先说怎么做）

本方案将 `Free Transform` 设计为一个独立的“变形会话工具”，交互与 Photoshop `Ctrl+T` 语义对齐，覆盖：

1. 对单图层与多图层联合变形。
2. 有选区时仅变形选区像素；无选区时变形目标图层完整内容。
3. 统一提供 `Scale / Rotate / Skew / Distort / Perspective / Warp` 六类变形能力。
4. 统一提供提交/取消语义：`Enter` 提交、`Esc` 取消，并作为一次历史记录写入撤销栈。

该文档只定义功能、交互和视觉表现，不定义代码结构与实现算法。

## 2. 目标与非目标

### 2.1 目标

1. 形成与 Photoshop 一致的高频操作闭环（进入、编辑、提交、取消）。
2. 同一套边框/控制点承载多种模式切换，减少模式跳转成本。
3. 将“实时预览”与“最终提交”分离，保证编辑过程可回退、可取消。
4. 提供可测试的验收标准，避免只做“看起来像”。

### 2.2 非目标（本阶段不做）

1. 不做 `Content-Aware Scale`。
2. 不做 `Puppet Warp`。
3. 不做复杂网格编辑器（高级 Warp split 的完整 PS 全能力可放后续迭代）。

## 3. 对齐基线（Photoshop 行为基线）

以下作为产品行为基线：

1. 进入自由变形后，显示包围框和控制点，可拖拽控制点改变几何形态。
2. 支持模式切换：缩放、旋转、倾斜、扭曲、透视、变形（warp）。
3. `Enter/Return` 为提交，`Esc` 为取消。
4. 变形时支持常见辅助键语义（如比例约束、中心缩放、角度约束等）。

注：不同 Photoshop 版本在个别修饰键上存在差异，本设计采用“用户可预期且与主流版本一致”的交互优先策略，并在验收中以行为结果为准。
补充：本设计以 Photoshop 官方文档（2024-09 与 2025-10 更新口径）为主，同时允许用“兼容模式”承接 legacy 手势差异。

## 4. 用户可见功能清单

## 4.1 入口

1. 快捷键：`Ctrl+T`（macOS: `Cmd+T`）。
2. 菜单入口：`Edit > Free Transform`（后续可补）。
3. 右键菜单入口（进入会话后）：`Scale / Rotate / Skew / Distort / Perspective / Warp`。

## 4.2 作用对象

1. 单图层：对当前活动图层作用。
2. 多图层：对当前选中的多个图层做联合变形（共享一个外接包围框）。
3. 选区优先：若有选区，只处理选区内像素内容；选区外保持不变。
4. `Ctrl/Cmd+T` 进入后，基于当前作用对象（选区优先，否则目标图层内容）的包围盒生成操纵框。
5. 操纵框固定 `8` 个操作点：`4` 个角点 + `4` 个边中点（top/right/bottom/left center）。

## 4.3 模式能力

1. `Scale`: 角点/边点拖拽缩放，支持等比与非等比。
2. `Rotate`: 包围框外拖拽旋转，支持角度约束（如 15° 步进）。
3. `Skew`: 边中点拖拽产生平行四边形倾斜。
4. `Distort`: 角点可独立移动，形成任意四边形。
5. `Perspective`: 角点联动，形成近大远小透视效果。
6. `Warp`: 网格控制点驱动的曲面变形（先提供基础网格与控制点拖拽）。

## 5. 交互与状态机

## 5.1 状态定义

1. `Idle`: 未进入变形会话。
2. `TransformSession.Active`: 已进入会话，等待手势或命令。
3. `TransformSession.Dragging`: 正在拖拽控制点/边/旋转柄。
4. `TransformSession.Preview`: 释放拖拽后，保持预览结果，等待下一步。
5. `TransformSession.Committed`: 提交，写入历史记录并退出。
6. `TransformSession.Cancelled`: 取消，恢复进入前状态并退出。

## 5.2 主流程

1. 用户触发 `Ctrl/Cmd+T` -> 进入 `Active`，按当前包围盒生成操纵框并显示 `8` 个操作点。
2. 用户拖拽 -> `Dragging`，画布实时预览变形结果。
3. 鼠标释放 -> `Preview`，可继续二次编辑或切换模式。
4. `Enter` -> `Committed`；`Esc` -> `Cancelled`。
5. 退出后恢复普通选择/编辑态。

## 5.3 模式切换与优先级

1. 会话内右键菜单切换模式，切换后保持当前预览结果继续编辑。
2. 模式切换不自动提交。
3. 若切换到 `Warp`，显示网格与控制柄；切回几何模式时隐藏网格但保留预览态。
4. 交互优先级：`显式模式锁定` > `快捷手势覆写` > `默认 Free Transform 手势`。
5. 仅在“默认 Free Transform 手势”下，`Ctrl/Cmd` 相关快捷手势生效；显式锁定到某模式后，不再被 `Ctrl/Cmd` 临时改写（避免误触）。

## 6. 具体交互规则（按模式）

## 6.1 Scale

1. 拖拽角点：双轴缩放。
2. 拖拽边点：单轴缩放。
3. 修饰键：
   - `Shift`: 比例行为切换键（与 `Link` 锁定按钮互为 toggle）。
   - `Alt/Option`: 以中心为锚点对称缩放。
   - `Ctrl/Cmd`: 临时改为手势覆写模式（角点=Distort；边中点进入 skew-family）。
4. 比例默认值不硬编码为“始终等比”或“始终非等比”，由 `Link` 锁定按钮决定，保持与 PS 近代版本行为一致。

## 6.2 Rotate

1. 光标在包围框外拖动：围绕参考点旋转。
2. 修饰键：
   - `Shift`: 角度步进约束（15°）。
3. 表现：
   - 旋转时显示当前角度（浮层或属性栏）。

## 6.3 Skew

1. 拖拽边中点沿边方向偏移，形成倾斜。
2. 角点保持边界拓扑连续，不允许出现断裂。
3. 快捷手势：在默认 Free Transform 状态下，`Ctrl/Cmd+拖拽边中点` 进入 Skew，自由拖拽（中点位移不加方向约束）。
4. 约束快捷手势：`Ctrl/Cmd+Shift+拖拽边中点` 进入受限 Skew，中点位移被限制在该边的方向上。

## 6.4 Distort

1. 角点独立移动。
2. 非拖拽角点不做强联动。
3. 结果允许非平行边形态。
4. 快捷手势：在默认 Free Transform（Scale）状态下，`Ctrl/Cmd+拖拽角点` 直接进入 Distort（不需要先切菜单）。

## 6.5 Perspective

1. 拖动某一角点时，对侧角点按透视关系联动。
2. 上下边或左右边呈透视收敛/发散。
3. 限制非法退化：避免四边形自交。
4. 兼容快捷手势：`Ctrl/Cmd+Alt/Option+Shift+拖拽角点` 进入 Perspective（对齐 PS 组合键口径）。

## 6.6 Warp

1. 默认显示规则网格（建议 3x3 控制格）。
2. 可拖拽网格交点与边控制柄，进行局部曲面拉伸。
3. 实时预览平滑曲线变形。
4. 先不实现完整 PS 的 split/anchor convert 菜单全量行为；保留扩展位。

## 6.7 手势判定与锁定规则（防歧义）

1. 手势模式在 `pointerdown` 时锁定，本次拖拽过程中即使修饰键变化也不切换模式。
2. 同一帧存在多个修饰键时按优先级判定：`Perspective` > `Skew` > `Distort` > `Scale`。
3. 拖拽结束（`pointerup`）后才重新计算下一次手势模式。

## 7. 视觉表现规范

1. 选中轮廓：浅蓝描边，虚线或细实线与现有系统风格统一。
2. 控制点：固定 `8` 点，方形角点 + 方形边中点，可见 hover 高亮。
3. 活动模式提示：顶部属性栏或画布浮层显示 `Scale/Rotate/...` 当前模式。
4. 拖拽反馈：
   - 实时更新包围框形态；
   - 光标形状与操作匹配（旋转、缩放、倾斜）。
5. 参考线/吸附（若后续接入）：仅作为辅助，不改变会话主语义。

## 8. 提交、取消与历史语义（双层历史）

### 8.1 历史分层模型

1. `Tool History`（工具内历史）: 仅在 Free Transform 会话内生效，记录控制点拖拽、参数调整、模式内编辑步骤。
2. `Document History`（文档历史）: 面向整张文档的全局历史，记录“已应用”的最终结果。
3. 会话打开期间，用户的撤销/重做优先作用于 `Tool History`，不污染 `Document History`。

### 8.2 会话内撤销重做（对齐 PS 体感）

1. 会话期间按 `Ctrl/Cmd+Z`：回退最近一次工具内编辑步骤（如一次控制点拖拽或一次参数改动）。
2. 会话期间按 `Ctrl/Cmd+Shift+Z` 或 `Ctrl/Cmd+Y`：重做工具内步骤。
3. 当 `Tool History` 已回退到起点后，再次 `Ctrl/Cmd+Z` 不应误触文档全局历史（避免跨层串扰）。

### 8.3 提交与合并规则

1. `Enter` / `Return`、明确点击顶部 `Commit/Done` 按钮、或在控制框内双击，都会提交，并在 `Document History` 里写入一条记录（`Free Transform`）。
2. 会话内多少次拖拽/参数改动，提交后都只合并为文档历史中的一条。
3. `Esc` / `Cancel`：丢弃整个会话的工具内编辑，文档历史不新增记录，画布恢复到会话开始前。
4. 点击控制框外部不自动提交；会话外点击只用于取消当前选择焦点或保持会话，不改变提交状态。

### 8.4 对齐现有工具约束

1. 行为与当前图层 `Curves` 调整工具保持一致：会话内本地 undo/redo，最终应用时写入一条文档历史。
2. Free Transform 的历史路由与键盘拦截策略，按同类“参数编辑会话工具”统一规范，避免出现一个工具内撤销、另一个工具全局撤销的体验割裂。

## 9. 多图层与选区规则

1. 多图层联合变形时，预览包围框以整体外接矩形为准。
2. 提交时各图层按同一会话矩阵/形变场进行一致更新。
3. 若存在选区：
   - 仅选区内像素参与变形；
   - 选区外像素保持原样；
   - 选区边缘遵循当前插值质量策略。
4. 锁定图层、隐藏图层、不可编辑图层不进入目标集合。

## 10. 参数与控制栏（用户可见）

1. 顶部显示：`W/H`（尺寸）、`Angle`（角度）、`X/Y`（位置）、模式名。
2. 提供 `Link` 比例锁定按钮，决定角点拖拽默认等比/非等比；`Shift` 为临时 toggle。
3. 显示并可编辑变换参考点（pivot/reference point），默认中心点，可拖拽到包围盒内外。
4. 可输入数值进行精确变形（后续实现时可逐步开放）。
5. 提供 `Commit` 与 `Cancel` 明确按钮（与 Enter/Esc 对应）。

## 11. 性能与体验要求（产品口径）

1. 拖拽过程中保持连续实时预览，不出现明显“停顿后跳变”。
2. 大图层/多图层场景下，优先保证交互连续性，再追求最终采样质量。
3. 预览可采用快速插值，提交时可切换到高质量插值（具体算法在实现文档定义）。

## 12. 验收用例（对齐 PS 的最小集合）

1. 单图层缩放：角点拖拽 + `Link` 比例锁定生效 + `Shift` 可临时切换比例行为 + `Alt/Option` 中心缩放，结果符合预期。
2. 旋转：包围框外旋转 + Shift 15°步进，角度显示正确。
3. 进入会话后操纵框正确生成：基于包围盒显示 `8` 个操作点（4 角 + 4 边中）。
4. 倾斜：`Ctrl/Cmd+拖拽边中点` 进入自由 Skew，中点可自由位移并形成平行四边形。
5. 扭曲：`Ctrl/Cmd+拖拽角点` 进入 Distort，四角可独立拖拽并可提交。
6. 倾斜约束：`Ctrl/Cmd+Shift+拖拽边中点` 进入受限 Skew，中点位移仅允许沿该边方向。
7. 透视：`Ctrl/Cmd+Alt/Option+Shift+拖拽角点` 进入 Perspective，角点联动产生透视收敛。
8. Warp：网格点拖拽后出现平滑曲面变形，提交后像素固化。
9. 选区内变形：仅选区内容变化，选区外保持不变。
10. 多图层联合：一次会话提交后多图层同步变化。
11. 取消：任意模式下 `Esc` 完全回退。
12. 撤销：提交后 `Undo/Redo` 一次即可完整回退/重做该会话。
13. 双层历史：会话中连续三次控制点操作，`Ctrl+Z` 可逐步回退这三次；`Enter` 后文档历史仅新增一条 `Free Transform`。
14. 手势锁定：一次拖拽中途按下/释放修饰键不改变当前拖拽模式，仅影响下一次拖拽。
15. 提交门禁：点击控制框外部不会自动应用；`Enter/Return`、`Commit/Done` 按钮、或控制框内双击会提交。

## 13. 分阶段落地建议（便于后续实现排期）

1. **Phase A（必须）**: Scale + Rotate + 双层历史（会话内 undo/redo + 提交后单条文档历史）+ Commit/Cancel + 选区内变形。
2. **Phase B（高优先）**: Skew + Distort + Perspective + 多图层联合。
3. **Phase C（增强）**: Warp（基础网格）+ 精确数值输入 + 辅助参考线。
4. **Phase D（扩展）**: Warp split/anchor convert、内容识别缩放、木偶变形。

## 14. 风险与决策点

1. `Shift` 比例约束在不同 PS 版本有历史差异。  
   决策：以“当前产品一致性 + 用户预期”为先，必要时在设置中提供“PS legacy behavior”切换。
2. Warp 全能力一次到位风险高。  
   决策：先做基础网格 Warp，确保会话语义和历史语义正确，再扩展高级菜单。
3. 多图层 + 选区叠加场景复杂。  
   决策：验收优先覆盖典型路径，先锁定行为，再优化边缘性能。

## 15. 参考资料

1. Adobe Help: Transform objects - https://helpx.adobe.com/photoshop/using/transforming-objects.html  
2. Adobe Help: Use the Warp transform - https://helpx.adobe.com/photoshop/using/warp-images-shapes-paths.html  
3. Adobe Help: Keyboard shortcuts（提交/取消与变形相关快捷键）- https://helpx.adobe.com/photoshop/using/default-keyboard-shortcuts.html  
4. Issue #130 - https://github.com/LiuYangArt/sutu/issues/130
