# 2026-03-15 Lasso 长按进入 Spline 选区编辑设计（含 Polygon 按钮补充）

## 1. 直接结论

可行，且建议做为复用型改造。

当前仓库已有可复用的 spline 能力与选区链路边界：

1. spline 编辑能力：`StrokeSplineOverlay.tsx`、`useLastStrokeSplineSession.ts`、`splineTransformUtils.ts`、`holdDetector.ts`。
2. lasso 选区链路：`useSelectionHandler.ts`、`selection.ts`、`selectionGeometry.ts`。

因此目标不是新建第二套系统，而是抽取共享会话能力并做 `lasso` 适配。

## 2. 目标与边界

### 2.1 本次目标

1. 当工具为 `lasso` 且满足长按条件时，进入 `Lasso Spline` 编辑模式。
2. 编辑模式支持控制点/handle 编辑与外框缩放、旋转、平移。
3. 编辑模式提供浮动面板，按钮能力如下：
1. `Commit`
2. `Cancel`
3. `Circle`（始终可见）
4. `Polygon`（始终可见，位于 Circle 旁）
5. `To Stroke Spline`（新增）
4. 提交后回写选区：`selectionPath + selectionMask + bounds`。

### 2.2 新增硬约束（本次补充）

1. `lasso` 天然闭合，不提供 `Closed` 选项，内部路径始终 `closed=true`。
2. `Circle` 按钮复用现有 stroke spline 的按钮样式与图标。
3. `Shift + 点击 Circle` 时，生成正圆 spline。
4. 新增 `To Stroke Spline` 按钮，一键转入 stroke spline 编辑会话。
5. 转入 stroke spline 时，强制套用当前画笔配置（`brush/color/size/flow/opacity` 及当前可用 brush snapshot 字段）。
6. lasso/selection 现有自动填充能力在 `Lasso Spline` 编辑阶段必须同步刷新，不可只在最终提交时刷新。
7. `Lasso Spline` 编辑阶段的自动填充刷新率上限为 30Hz（与 stroke spline 预览节流策略一致）。
8. lasso 长按进入 spline 的时长参数必须与 brush spline 共用同一设置项（同一个 settings 面板参数，单一数据源）。
9. `Shift + 点击 Polygon` 必须转换为正多边形 spline。
10. 按住 `Polygon` 按钮并左右拖拽时，可实时调整当前选区 spline 的多边形边数。
11. 多边形边数范围固定为 `3..32`。
12. `Polygon` 普通点击使用“当前多边形边数”进行转换；若无历史值则默认 6 边。
13. `To Stroke Spline` 按钮图标固定使用 Lucide `Spline`：`https://lucide.dev/icons/spline`。
14. `Polygon` 按钮图标固定使用 Lucide `Hexagon`：`https://lucide.dev/icons/hexagon`。

### 2.3 非目标（本轮不做）

1. 不处理多轮廓并行编辑（先支持单轮廓 lasso）。
2. 不改动 `UnifiedSessionRouterV3 + Gate` 输入主链不变量。
3. 不引入 legacy/hybrid 快捷键分发路径。

## 3. 方案对比

### 方案 A：Lasso 单独实现一套 Spline（不推荐）

1. 效果：可较快交付初版。
2. 问题：控制点、命中、外框、按钮、状态机重复实现，维护成本高。

### 方案 B：共享 Spline 内核 + 双适配（推荐）

1. 效果：lasso 与 stroke spline 交互一致，复用率高。
2. 优点：一次抽象，后续演进与跨端复用收益高。
3. 代价：初期需要做会话层解耦与迁移接口。

### 方案 C：先做外框变换，控制点后补（不推荐）

1. 效果：短期可见。
2. 问题：与目标不匹配，后续补齐会返工。

## 4. 推荐架构（方案 B）

### 4.1 总体思路

1. 抽取共享 spline 编辑内核（几何编辑、外框变换、局部撤销重做、overlay 交互）。
2. 提供两套适配器：
1. `StrokeAdapter`：输出 synthetic stroke。
2. `LassoAdapter`：输出 selection contour。
3. 增加会话桥接器，支持 `lasso spline -> stroke spline` 的无损迁移。

### 4.2 关键数据流

1. `lasso` 正常创建路径（`creationPoints`）。
2. 长按触发后冻结路径快照，进入 `LassoSplineSession`。
3. `StrokeSplineOverlay` 以 lasso 能力集渲染（无 closed，有 circle、polygon、to-stroke）。
4. 编辑过程更新向量预览，并驱动自动填充预览同步刷新（节流到 <=30Hz）。
5. 点击 `Commit`：
1. spline 采样为闭合 contour。
2. `resolveSelectionGeometryFromContours` 生成 mask/path/bounds。
3. 按现有协议写一次 selection 历史。
6. 点击 `To Stroke Spline`：
1. 导出当前 spline 几何。
2. 读取当前 `getBrushConfig()` 快照。
3. 关闭 lasso 会话并打开 stroke spline 会话（不直接 apply）。
7. 点击 `Polygon`：
1. 普通点击：转换为多边形 spline。
2. `Shift + 点击`：转换为正多边形 spline。
3. 按住按钮左右拖拽：实时调整边数（3..32）并刷新当前选区。

### 4.3 模块拆分建议

新增文件（建议）：

1. `src/components/Canvas/splineStroke/useLassoSplineSession.ts`
2. `src/components/Canvas/splineStroke/lassoSplineAdapter.ts`
3. `src/components/Canvas/splineStroke/lassoSplineSampling.ts`
4. `src/components/Canvas/splineStroke/useLassoHoldBridge.ts`
5. `src/components/Canvas/splineStroke/splineSessionBridge.ts`
6. `src/components/Canvas/splineStroke/polygonSplineUtils.ts`

修改文件（建议）：

1. `src/components/Canvas/StrokeSplineOverlay.tsx`（能力裁剪：隐藏 closed，增加 polygon/to-stroke 按钮与 shift-click 事件；`To Stroke Spline` 使用 Lucide `Spline`，`Polygon` 使用 Lucide `Hexagon`）
2. `src/components/Canvas/useSelectionHandler.ts`
3. `src/components/Canvas/usePointerHandlers.ts`
4. `src/components/Canvas/splineStroke/useCanvasSplineSession.tsx`（通用化接入）
5. `src/components/Canvas/index.tsx`
6. `src/components/Canvas/SelectionOverlay.tsx`（编辑态显示策略可选优化）
7. `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
8. `src/components/Canvas/__tests__/usePointerHandlers.test.ts`
9. 新增 lasso spline、polygon spline 与 session bridge 测试文件

## 5. 交互与状态机约束

1. 仅在 `currentTool === 'lasso' && creationPoints.length >= 3` 时允许长按转 spline。
2. lasso spline 编辑态下，普通 lasso 写点通道暂停。
3. lasso spline 强制闭合，不显示 `Closed`。
4. `Circle` 按钮行为：
1. 普通点击：复用当前圆/椭圆转换逻辑。
2. `Shift + 点击`：强制正圆。
5. `Polygon` 按钮行为：
1. 普通点击：转换为多边形 spline。
2. `Shift + 点击`：转换为正多边形 spline。
3. 按住 `Polygon` 按钮左右拖拽：实时调整边数并刷新当前选区。
4. 边数限制：`3..32`。
5. 普通点击边数来源：使用当前边数状态；未初始化时回退到 6。
6. `To Stroke Spline` 行为：
1. 仅在 lasso spline 编辑态可点。
2. 点击后切入 stroke spline 编辑态。
3. 迁移后使用当前 brush snapshot（brush/color/size/flow/opacity 等）。
7. 自动填充刷新行为：
1. 每次 spline 形变后触发选区自动填充预览刷新。
2. 刷新频率上限 30Hz，超过频率的输入按最新状态合并。
3. 会话结束（commit/cancel/切换）时清理刷新调度器，避免残留任务。
8. 工具切换策略：
1. 切出 lasso 默认自动提交（遵循现有 spline 约定）。
2. 临时吸管等短暂态沿用已有挂起规则。
9. 长按触发时长策略：
1. lasso 与 brush spline 读取同一个 hold duration 配置值。
2. settings 改动后两者实时生效，不允许出现双参数漂移。
10. 历史策略：拖拽编辑不落历史，提交时落一次。

## 6. 分阶段任务清单

### Phase 0：设计冻结（0.5 天）

1. 冻结 lasso spline 状态机与提交/取消语义。
2. 冻结 overlay 能力矩阵（无 closed，含 circle/polygon/to-stroke）。
3. 冻结 `Shift + circle`、`Shift + polygon` 与 `To Stroke Spline` 的交互定义。
4. 冻结 `Polygon` 按住拖拽的边数映射规则（阈值、步进、灵敏度）。

### Phase 1：最小可运行链路（1 天）

1. 接入 lasso 长按检测桥（复用 `holdDetector`）。
2. 打通 `SelectionPoint[] -> SplinePathModel`。
3. 跑通控制点/外框编辑与 lasso 浮动面板（去 closed）。
4. 接通 lasso spline 编辑态自动填充刷新调度（先打通链路，再做 30Hz 节流）。
5. 跑通 `Polygon` 按钮与边数钳制（3..32）。

### Phase 2：提交写回与 circle 增强（1 天）

1. 打通 `SplinePathModel -> SelectionPoint[]` 提交回写。
2. 校准 selection 历史只写一次。
3. 实现并验证 `Shift + circle => perfect circle`。
4. 完成自动填充刷新 30Hz 节流与末帧合并策略。
5. 实现并验证 `Shift + polygon => regular polygon`。
6. 实现并验证“按住 Polygon 按钮左右拖拽调边数”的实时更新链路。

### Phase 3：会话迁移与收尾（0.5-1 天）

1. 新增 `To Stroke Spline` 按钮。
2. 打通 lasso->stroke 会话迁移。
3. 校验迁移后 brush 属性继承与编辑连续性。
4. 校验 lasso/brush 共用同一 hold duration 设置项（含设置页回写与热更新）。
5. 调整 Polygon 拖拽交互细节（边数显示、拖拽阈值、体验收敛）。

## 7. 验证计划

### 7.1 自动化测试

1. `useSelectionHandler`：
1. 长按触发进入 spline。
2. 取消后恢复 lasso 创建路径。
3. 提交后 path/mask/bounds 正确。
2. `usePointerHandlers`：
1. lasso spline 编辑态阻断普通写点。
2. 与 stroke spline 编辑态互斥。
3. `StrokeSplineOverlay` / 会话测试：
1. lasso 模式不渲染 `Closed` 控件。
2. lasso 模式渲染 `Circle`、`Polygon` 与 `To Stroke Spline` 按钮。
3. `Shift + circle` 传入 perfect circle 参数。
4. `Shift + polygon` 传入 regular polygon 参数。
5. 按住 Polygon 按钮拖拽会触发边数变化，且边数钳制在 `3..32`。
4. `splineSessionBridge`：
1. lasso -> stroke 会话迁移成功。
2. 迁移后 brush snapshot 来自当前工具状态。
5. `polygonSplineUtils`：
1. 多边形与正多边形生成正确。
2. 边数映射与钳制规则正确（3..32）。
5. 自动填充刷新：
1. spline 编辑过程中自动填充预览会连续刷新。
2. 统计窗口内刷新频率不超过 30Hz。
3. 高频拖拽时末帧状态不丢失（停止后预览与几何一致）。
6. 长按参数一致性：
1. lasso 与 brush 读取同一设置键。
2. 调整设置后两条链路触发时长一致。

### 7.2 手动回归

1. lasso 长按进入 spline，拖控制点、拖外框后提交。
2. 点击 `Circle` 与 `Shift + Circle`，验证椭圆/正圆差异。
3. 点击 `Polygon` 与 `Shift + Polygon`，验证多边形/正多边形差异。
4. 按住 `Polygon` 按钮左右拖拽，验证边数 3..32 连续可调且实时更新选区。
5. 点击 `To Stroke Spline`，验证进入 stroke spline 且笔刷属性继承正确。
6. 验证 Esc、Enter、切工具、Alt/Shift 组合键。
7. Wacom 与鼠标各跑一轮。
8. 拖拽控制点连续修改时，观察自动填充预览同步刷新且无明显超频抖动。
9. 修改设置面板中的 spline 长按时长后，分别验证 brush 与 lasso 的进入时长一致。

## 8. 风险与应对

1. `selectionMask` 提交重建开销高。
1. 应对：编辑时仅向量预览，提交时一次性重建。
2. 历史重复写入。
1. 应对：继续走 `onSelectionCommitted` 单点提交协议。
3. lasso Alt 多段模式与 spline 编辑冲突。
1. 应对：进入 spline 后冻结 Alt 多段写点路径。
4. 会话并存冲突（stroke spline / lasso spline / free transform）。
1. 应对：统一单活动编辑会话门禁。
5. lasso->stroke 迁移时拿到旧 brush 快照。
1. 应对：迁移瞬间读取 `getBrushConfig()` 最新值。
6. 自动填充刷新过于频繁导致卡顿。
1. 应对：固定 30Hz 上限 + 最新帧合并 + 会话结束清理调度器。
7. lasso/brush 长按参数出现双写或漂移。
1. 应对：统一 settings key，移除 lasso 独立配置入口。
8. Polygon 拖拽过敏感导致边数跳变或误触。
1. 应对：拖拽阈值 + 步进映射 + 边数 HUD 反馈。
9. 高边数（接近 32）下实时更新造成预览抖动。
1. 应对：沿用 30Hz 节流并在边数变化路径加轻量去抖。

## 9. 里程碑验收标准

1. lasso 长按可稳定进入 spline 编辑。
2. lasso spline 面板不含 `Closed`，且始终包含 `Circle`、`Polygon` 与 `To Stroke Spline`。
3. `Shift + Circle` 可稳定生成正圆 spline。
4. `Polygon` 可生成多边形 spline，`Shift + Polygon` 可稳定生成正多边形 spline。
5. 按住 `Polygon` 按钮左右拖拽可调边数，范围固定为 3..32，且实时更新当前选区。
6. `To Stroke Spline` 能进入 stroke spline 编辑态并继承当前笔刷属性。
7. 提交后选区几何正确，且只有一条 selection 历史。
8. 不破坏现有 last-stroke spline 与 free transform 主链路。
9. spline 编辑时自动填充预览同步刷新，且刷新率不超过 30Hz。
10. lasso 与 brush 的长按进入时长始终一致，且来自同一设置项。
