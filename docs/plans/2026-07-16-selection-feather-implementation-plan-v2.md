# Sutu 选区羽化实现计划（V2）

> 日期：2026-07-16  
> Issue：[LiuYangArt/sutu#132](https://github.com/LiuYangArt/sutu/issues/132)  
> 状态：方案评审稿，尚未实现  
> 本文取代临时交接文档 `sutu-selection-feather-handoff-2026-07-16.md` 中的实施建议。  
> 目标不是“功能能跑”，而是确保羽化只在明确操作点执行、UI 不被异步任务卡住、软遮罩在移动和变换后不丢失。

## 1. 上一版失败症状与本版结论

上一版已经实现后回退，已知症状：

1. 顶部选区工具栏设置羽化后，整个应用持续变慢，表现像一直在重新计算。
2. 右键“羽化选区”对话框点击 OK 或 Cancel 后仍挡在最前面，无法继续操作。

无法从当前 Git 历史中恢复上一版完整代码，因此以下根因是结合症状和当前架构得到的高置信度判断：

- 计算很可能由 React effect / store subscription 间接触发，并同时依赖 `featherRadius` 与 `selectionMask`。羽化输出会产生新的 `ImageData`，再次改变 `selectionMask`，从而形成自触发循环。
- Slider 的连续 `onChange` 可能在每个 pointer move 上直接羽化当前选区。
- 对话框可能同时存在多个 open 状态来源，或把“关闭”放在异步羽化完成之后。只要 Worker 没有结束，modal overlay 就不会卸载。
- 对话框或非画布 pointer lock 没有在所有关闭路径中释放，导致画布输入继续被锁定。

本版必须从接口层禁止这些实现方式，而不是依赖 debounce 掩盖。

## 2. 产品语义

### 2.1 顶部工具栏 Feather

- Feather 单位为 px，表示“下一次创建或组合选区时，新形状使用的羽化半径”。
- 修改 Feather 数值只更新并持久化用户设置。
- 修改数值时不得读取、复制、模糊、上传或重新派生当前 `selectionMask`。
- 新建、添加、减去、相交时，对本次新形状羽化一次，再执行现有布尔组合。
- 工具栏数值不表示当前选区的总羽化程度。
- 第一版只支持非负整数；默认 0。
- 推荐 slider soft range 为 0–100，数值输入 hard max 为 1000。Slider 和数值输入共享同一 clamp 规则。

### 2.2 右键 Feather Selection

- 对当前最终灰度遮罩再羽化一次。
- 不修改工具栏 Feather 数值。
- 每次明确确认都是一次独立操作；重复执行会继续软化。
- 不做实时预览。
- Cancel、Escape、关闭按钮、点击遮罩层只关闭对话框，不触发 Worker、不写历史。
- OK 必须先关闭并卸载对话框，再在下一帧启动异步羽化。
- 异步计算期间不得继续显示 modal overlay；应用其他非选区 UI 应保持可操作。

### 2.3 真实状态

- `selectionMask` 是唯一真实编辑权重。
- `selectionPath` 是从最终 mask 的 Alpha=128 等值线派生的展示数据。
- `bounds` 是最终 mask 中 Alpha>0 的像素范围。
- `hasSelection` 由 mask 是否存在 Alpha>0 决定，不能由 `selectionPath.length` 决定。
- 不保存“当前选区总羽化半径”。

## 3. 计算触发矩阵（硬规则）

| 事件 | 是否运行羽化 | 说明 |
| --- | --- | --- |
| 工具栏 Feather slider 拖动 | 否 | 只更新设置 |
| 工具栏数值输入提交 | 否 | 只更新设置 |
| React render / rerender | 否 | render 必须纯 |
| `selectionMask`、`revision`、`bounds` 更新 | 否 | 禁止订阅后自动羽化 |
| 蚂蚁线动画 | 否 | 只修改动画 offset |
| Zoom / Pan / Resize viewport | 否 | 不改变选区 mask |
| 新建选区 commit | 是，一次 | 使用 commit 时快照的工具栏半径 |
| Add / Subtract / Intersect commit | 是，一次 | 只羽化本次新形状 |
| 右键对话框 OK | 是，一次 | 对当前最终 mask 进一步羽化 |
| 右键对话框 Cancel / Escape | 否 | 零 Worker 请求 |
| 移动选区 | 否 | 平移已有灰度 mask，不重新羽化 |
| 自由变换 / Warp | 否 | 变换已有灰度 mask，不重新羽化 |
| Undo / Redo | 否 | 直接恢复历史 mask |
| GPU upload / export | 否 | 只消费当前 mask |

禁止出现以下代码形态：

```ts
useEffect(() => {
  void featherCurrentSelection(featherRadius);
}, [featherRadius, selectionMask]);
```

禁止任何“监听设置或 mask 变化后自动修正羽化”的 subscription。

## 4. 模块设计

### 4.1 外部 seam

建立一个深模块，调用方只提交明确的选区操作，不自行编排 rasterize、blur、combine、trace 和 bounds：

```ts
type SelectionMaskOperation =
  | {
      kind: 'commit-shape';
      path: SelectionPoint[];
      mode: SelectionMode;
      featherRadiusPx: number;
      baseMask: ImageData | null;
      baseBounds: SelectionBounds | null;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: ImageData;
      sourceBounds: SelectionBounds;
      radiusPx: number;
    };

type SelectionMaskOperationResult = {
  mask: ImageData;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
};

runSelectionMaskOperation(
  operation: SelectionMaskOperation,
  requestId: number
): Promise<SelectionMaskOperationResult>;
```

接口保证：

- 一个调用对应最多一个 Worker job。
- 成功只返回完整且内部一致的 mask/path/bounds。
- 失败抛出带 operation kind、requestId、尺寸和半径上下文的错误。
- 调用方不会观察到半成品。
- 内部实现可以使用 ROI 和 Alpha-only buffer，调用方不需要知道。

### 4.2 派生逻辑收口

`mask -> hasSelection/path/bounds` 只能有一个实现：

- bounds：扫描 Alpha>0。
- hasSelection：`bounds !== null`。
- path：在 Alpha=128 上提取等值线；允许 path 为空但 mask 仍有效。
- 轮廓提取建议改成 ROI 内的 Marching Squares，删除主线程和 Worker 中重复的 Moore tracing。
- 移动、自由变换、球面路径不得自行复制有效性判断。

需要替换的已知重复点包括：

- `src/stores/selectionGeometry.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/stores/skysphereSelectionMask.ts`
- `src/workers/selectionMask.worker.ts`

## 5. 性能设计

### 5.1 只处理有效区域

禁止默认在整张文档上执行多遍 RGBA blur。

内部处理流程：

1. 使用已有 mask bounds 或新形状 bounds。
2. 按算法实际 support radius 扩展 ROI，并裁切到文档。
3. 只提取 ROI 的 Alpha 通道到 `Uint8ClampedArray`。
4. Worker 中使用两个 Alpha-only ping-pong buffer。
5. 只在 ROI 内执行 blur、布尔组合和 contour。
6. 最终 commit 时最多创建一次完整 `ImageData`，把 ROI patch 写入。
7. Add/Subtract/Intersect 根据各自语义缩小需要扫描的区域：
   - Add：旧 bounds 与新 bounds 的 union。
   - Subtract：旧 bounds；ROI 外保持旧值。
   - Intersect：旧 bounds 与新 bounds 的 intersection；其余区域天然为 0。
8. 右键羽化只处理当前 mask bounds 加 support padding。

### 5.2 Worker 约束

- 羽化使用专用 Worker 或可被安全终止的独立 job runner。
- Worker 不可在每次 render、slider change 或 marching-ants frame 中创建。
- 同一时刻只允许一个 active selection mask job。
- 新 selection mutation、Undo、Redo、Deselect、切换文档时：
  - 增加 `selectionMaskBuildId`；
  - 主动终止旧羽化 Worker/job，而不只是丢弃结果；
  - 重新创建空闲 Worker 供下一次使用。
- 仅 stale-result guard 不够：如果旧任务仍占用 Worker CPU，应用仍会表现为“一直在计算”。
- 羽化失败时禁止退回主线程执行大范围同步 blur。
- Worker 不可用或失败时，保持旧选区不变，清除 pending，并显示错误 toast。
- 不允许 `.catch(() => null)` 把羽化异常伪装成普通 fallback。

### 5.3 算法

候选为三次 box blur 近似 Gaussian，每个水平/垂直 pass 使用滑动窗口，复杂度接近 O(ROI pixels)。

实现 UI 前必须先完成算法校准：

- 固定 `radiusPx -> sigma -> box widths -> support padding` 映射。
- 使用 1D step mask、中央方块和圆形 mask 生成 golden fixtures。
- 对比 Krita 的 Gaussian feather 和用户视觉参考。
- 先冻结 1 / 5 / 10 / 50 / 100 px 的预期截面，再接入 Store。
- 不在未校准时宣称完全复刻 Photoshop。

第一版沿用 Sutu 当前 `combineMasks` 的布尔语义，不在本任务内同时修改 Add/Subtract/Intersect 数学模型。必须用逐像素测试锁定当前行为。

## 6. 顶部工具栏数据流

```
Slider / Numeric Input
        |
        v
settings.general.selectionFeatherRadiusPx
        |
        | 仅 debounced settings persistence
        v
无 selectionMask 计算

用户完成一次选区手势
        |
        v
useSelectionHandler 在 commit 时读取一次 radius 快照
        |
        v
runSelectionMaskOperation(commit-shape)
        |
        v
Worker 计算一次
        |
        v
原子提交 mask/path/bounds + 一条 history
```

实现要求：

- `selectionFeatherRadiusPx` 放入 settings schema/defaults/normalizers。
- 复用 settings 当前 500ms debounced persistence。
- 删除或迁移 `useSelectionStore.featherRadius` 占位字段，避免两个来源。
- `commitSelection` 接收显式 `featherRadiusPx`，不要在 Store 内订阅 settings。
- gesture 开始后用户再修改工具栏值，不影响已经提交中的 operation；使用 commit 瞬间快照。

## 7. 右键对话框生命周期

### 7.1 状态所有权

采用当前项目已经验证过的 controlled modal 模式：

- 一个父级状态唯一拥有 `isOpen`。
- Dialog 接收 `isOpen / initialValue / onClose / onConfirm`。
- 所有关闭入口最终调用同一个幂等 `closeDialog()`。
- 推荐复用 `LayerPanelPortals` rename dialog 的 portal、outside click、Enter、Escape 和受控关闭模式。
- 不直接复用 `ConfirmUnsavedChangesDialog` 的异步 action 行为；它会在 Promise pending 时保持 modal 打开，不适合本功能。
- 可以提取小型 `ModalDialogShell`，前提是同时由至少两个 dialog 使用；不要为单个 dialog 建立空洞抽象。

Command 接入：

1. 注册 `selection.feather` command。
2. Command 只负责打开 dialog，不执行羽化。
3. Canvas 注册现有风格的 command bridge，例如 `__canvasOpenSelectionFeatherDialog`。
4. SelectionContextMenu 执行 command 后立即调用自身 `onClose()`。
5. Dialog 的 open state 由 Canvas/Canvas UI 单一位置持有；禁止 command store 和组件 local state 各保存一份。

### 7.2 OK 路径

顺序必须固定：

```ts
function handleConfirm(radiusPx: number): void {
  closeDialog(); // 同步设置 isOpen=false
  requestAnimationFrame(() => {
    void executeFeatherCurrentSelection(radiusPx);
  });
}
```

- 关闭状态不能等待 Worker Promise。
- 点击 OK 的当前帧只做校验和关闭。
- 下一帧启动 Worker，确保 overlay 已卸载并释放 input lock。
- action 层再次检查 `selectionMaskPending`，防止重复任务。
- Dialog 已卸载，所以不需要在计算期间禁用 Cancel 或保持 spinner modal。
- 失败只显示 toast，不自动重新打开 dialog。

### 7.3 Cancel / Escape / Outside / X

四条路径必须完全等价：

- 设置 `isOpen=false`。
- 不修改 draft 以外的状态。
- 不调用 selection action。
- 不 push history。
- 不发送 Worker 消息。
- 释放 modal canvas-input lock。
- 恢复打开前焦点；原元素已卸载时回退到 canvas container。

### 7.4 输入锁

- Dialog 打开时通过 `useUiInteractionStore` 获取一个 mount-scoped canvas input lock。
- effect cleanup 无条件 release。
- 不用布尔值直接解锁，使用现有 ref-count interface。
- Dialog 关闭后，Worker pending 不继续持有 modal lock。
- 选区相关编辑操作由 `selectionMaskPending` 阻止；Pan、Zoom、面板操作等保持响应。

## 8. 异步状态与原子提交

右键羽化开始时：

- 捕获 immutable before snapshot。
- 保留旧 `selectionMask/path/bounds`，只把 pending/job metadata 标为 active。
- Overlay 在 pending 时隐藏旧蚂蚁线，但其他代码不能看到半成品 mask。
- 记录 `requestId`、operation kind、source revision/build id。

成功时：

1. 检查 requestId/buildId 仍是最新。
2. 一次 `setState` 原子替换 mask/path/bounds/hasSelection。
3. 清除 pending。
4. revision 增加一次。
5. 只有结果确实变化时 push 一条 selection history。

失败或 stale 时：

- 旧 selection 保持不变。
- 清除当前任务对应的 pending。
- stale 不写 history、不显示成功反馈。
- 非 stale 错误显示带上下文 toast。
- 任何路径都不得留下 modal overlay 或 canvas input lock。

不要通过固定 2 秒 timeout 推断操作已经完成。History 必须 await 实际 operation Promise，或订阅具有明确 terminal state 的 requestId。

## 9. 移动与变换硬规则

羽化后的 mask 不能从蚂蚁线路径重建。

必须修改：

- `commitMove`：平移真实 `selectionMask`，然后从结果 mask 派生 path/bounds。
- `commitMoveByOffset`：同上；禁止 `createMaskFromContours(translatedPath)`。
- Free Transform / Warp commit：变换真实灰度 mask，统一调用 mask derivation module。
- 变换后最大 Alpha<128 时仍保持有效选区。
- Undo/Redo 恢复 mask snapshot，不重新运行 blur。

## 10. 首版范围

包含：

- Rect、ellipse、freehand lasso、polygonal lasso。
- New/Add/Subtract/Intersect。
- 右键进一步羽化。
- Brush、eraser、delete、fill、gradient、curves、move、free transform 的灰度 mask 一致性。
- Undo/Redo。
- 普通 canvas 文档。

首版建议明确排除 `documentKind === 'skysphere'`：

- Skysphere 需要水平 wrap-aware blur 和接缝轮廓处理。
- 在该文档类型中禁用 Feather UI，并显示明确 tooltip。
- 禁止悄悄使用普通画布 0-padding 算法产生接缝。

## 11. 主要代码落点

算法与 Worker：

- `src/utils/selectionFeather.ts`
- `src/utils/__tests__/selectionFeather.test.ts`
- `src/workers/selectionFeather.worker.ts`
- `src/stores/selectionMaskOperations.ts`
- `src/stores/selectionGeometry.ts`
- `src/utils/selectionAlgorithms.ts`

Store 与历史：

- `src/stores/selection.ts`
- `src/stores/history.ts`
- `src/components/Canvas/useSelectionHandler.ts`
- `src/components/Canvas/layerOperations/useLayerHistoryNavigation.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/components/Canvas/moveTool/*`

设置与工具栏：

- `src/stores/settings/schema.ts`
- `src/stores/settings/defaults.ts`
- `src/stores/settings/normalizers.ts`
- `src/stores/settings.ts`
- `src/components/Toolbar/SelectionToolbar.tsx`

Command 与 UI：

- `src/commands/registry.ts`
- `src/components/Canvas/SelectionContextMenu.tsx`
- `src/components/Canvas/canvasUi/useCanvasUiInteractions.ts`
- `src/components/Canvas/canvasUi/CanvasSurface.tsx`
- 新增受控 `SelectionFeatherDialog.tsx`
- `src/locales/en-US.json`
- `src/locales/zh-CN.json`

## 12. 必须先写的回归测试

### 12.1 “一直计算”防线

使用可计数的 Worker adapter/mock：

1. Toolbar render 20 次：Worker call count = 0。
2. Slider 连续触发 100 次 `onChange`：Worker call count = 0。
3. 修改数值并等待 settings debounce：Worker call count = 0。
4. 蚂蚁线运行 120 animation frames：Worker call count = 0。
5. 创建一次选区：Worker call count = 1。
6. Add/Subtract/Intersect 各提交一次：每次新增恰好 1 个 job。
7. 右键 OK 一次：Worker call count = 1。
8. 右键 Cancel / Escape / outside / X：Worker call count = 0。
9. Undo/Redo：Worker call count = 0。
10. Worker 返回新 mask 后，不会自动启动第二个羽化 job。
11. 同一 OK 事件重复触发/双击：最多一个 active job。
12. stale 任务被真正 terminate，随后新任务能立即开始。

### 12.2 Dialog 关闭防线

使用 deferred Promise，让羽化永远 pending：

- 点击 OK 后，dialog 在 Promise resolve 前已经从 DOM 消失。
- 点击 Cancel 后立即消失。
- Escape、outside click、X 都立即消失。
- OK 后 context menu 与 dialog 都不存在。
- 每条路径后 `canvasInputLockCount` 恢复到打开前值。
- 关闭后可以立即点击 canvas、toolbar 和其他 panel。
- 组件 unmount 时无论处于何种状态都释放 lock。
- operation 失败后 dialog 不重新出现。

### 12.3 Mask 正确性

- Radius 0 与当前硬边行为逐像素一致。
- 中央方块羽化后边缘单调，中心保持接近 255，远处为 0。
- bounds 覆盖所有 Alpha>0 像素。
- Alpha=128 contour 位于过渡中部。
- 最大 Alpha<128 时 hasSelection 仍为 true。
- 多岛、孔洞、画布边缘稳定。
- 二次羽化比一次更宽。
- Move/Transform 后 Alpha profile 保留，不被二值化。
- CPU/GPU 消费者使用 `alpha / 255` 权重。

## 13. 性能验收

硬验收：

- Toolbar Feather 非零但用户不创建选区时，10 秒内 job_started = 0。
- Slider 拖动期间主线程无羽化 long task。
- 羽化期间 modal overlay 不存在。
- UI 主线程不出现由 blur/contour 引起的 >50ms long task。
- Worker 日志包含：requestId、kind、radius、ROI size、duration、completed/cancelled/stale。
- 4096² 文档中的局部 1024² 选区必须按 ROI 处理，日志中的处理像素不能等于整张文档。
- 一次 operation 最多产生一次最终 GPU selection mask upload。
- 连续 10 次右键羽化必须记录内存增长；若历史 full-mask snapshot 导致不可接受增长，则发布前改为 compact Alpha ROI history snapshot。

建议在开发机记录基线而非只写“流畅”：

- 2048² / 4096² 文档。
- 选区覆盖 25% / 100%。
- Radius 1 / 10 / 100 / 500。
- job duration、ROI pixels、transferred bytes、峰值内存、main-thread event delay。

## 14. 实施顺序

1. 写 job-count 和 dialog-close 两组失败测试，复现上一版两个核心问题。
2. 实现纯 Alpha ROI feather 算法并校准半径语义。
3. 建立可终止的 Worker runner 和显式 operation Promise。
4. 收口 mask derivation，修复 hasSelection/bounds/path 判定。
5. 修复 move/free-transform 的 mask-first 路径。
6. 接入创建和布尔选区；Toolbar 此时仍只保存设置。
7. 注册 command，新增受控 dialog，完成先关闭后计算。
8. 审计所有消费者的灰度权重。
9. 跑定向测试、`code-change-verification`、`pnpm check:all`。
10. 用 Codex 内置浏览器验证工具栏、右键、OK/Cancel、蚂蚁线和 UI 响应。
11. 记录性能 artifact；达到门槛后才宣称完成。

## 15. 完成定义

只有同时满足以下条件才算完成：

- 工具栏修改 Feather 数值不会触发任何羽化计算。
- 每次 selection commit 或右键确认只运行一次 job。
- 不存在由 mask 输出再次触发羽化的循环。
- OK/Cancel/Escape/outside/X 都能可靠关闭，且 OK 不等待计算完成。
- Worker pending 不阻塞整个应用。
- stale job 会停止消耗 CPU。
- 移动和变换不丢失软 Alpha。
- 低于 128 的有效软选区不会被错误清空。
- 历史恰好一条且 Undo/Redo 不重算。
- 定向测试、全量检查和内置浏览器视觉验证均通过。
