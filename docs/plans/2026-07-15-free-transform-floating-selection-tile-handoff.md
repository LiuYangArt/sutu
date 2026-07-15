# Free Transform 浮动选区 handoff：跨 tile 挖空与 Move 事务移交

> 日期：2026-07-15  
> 基线 commit：`dd4292a8`  
> 状态：待实施  
> 用途：本文自包含，可交给没有本次对话上下文的独立实现 session 严格执行。  
> 用户已确认的交互语义：Move → Free Transform 直接移交浮动事务；Free Transform Cancel 回到进入前的未 Apply Move。

## 1. 项目与约束

Sutu 是 React 18 + TypeScript + WebGPU + Zustand 的绘画应用。当前绘画和图层显示采用 GPU-first tile 架构，GPU tile 大小为 512 px。

本任务只修复 Lasso/Move/Free Transform 的两个正确性缺陷，不改变快捷键、不新增 UI 文案、不修改输入链路、不引入依赖。

代码约束：

- 代码、注释、标识符、提交信息使用英文；本文等讨论文档使用中文。
- TypeScript strict，禁止 `any`。
- 单文件不得超过 1000 行；超过 500 行优先拆模块。
- 不得以强制 CPU transform 作为正式修复；GPU selected-content preview/commit 必须保留。
- 不得恢复“进入 Free Transform 前强制 anchor Move”的旧语义。
- 修改 `src/**` 后必须执行项目 `code-change-verification` skill。

## 2. 用户复现与目标行为

### Bug A：Free Transform Apply 后，原 Lasso 位置只挖空一部分

复现：

1. 创建横跨 GPU tile 边界的 Lasso 选区（关键边界是 512 的倍数）。
2. 进入 Free Transform。
3. 将选区内容移动到新位置。
4. Apply。

现象：原位置只有部分内容被挖空；剩余内容沿 tile 边界分块残留。

目标：

- 选区 mask 覆盖的原位置在所有相关 tile 上完整挖空。
- 变换后的内容正确 source-over 到目标位置。
- CPU layer、GPU layer、dirty tile tracking、历史快照对最终受影响 tile 集达成一致。
- Apply 后 undo/redo 像素与选区都正确。

### Bug B：未 Apply 的 Move 进入 Free Transform 会挖掉目标底图

复现：

1. Lasso 选中图层内容。
2. 用 Move 工具（V）将浮动内容移动到新位置。
3. 不 Apply/不锚定 Move。
4. 直接进入 Free Transform。
5. 再将内容从该位置移开或取消。

现象：Move 目标位置下方原本属于图层的像素被当成选区内容一起挖走。

已确认目标语义：

- Move → Free Transform：**直接移交同一个浮动事务，不先锚定**。
- Free Transform 初始控制框位于 Move 后的当前位置。
- 原始 source hole 只创建一次。
- destination underlay 在 Apply 前始终不被改写。
- Free Transform Cancel：恢复进入 Free Transform 前的 pending Move，包括 floating source、Move offset、选区位置、原始 source hole、活动 history entry；用户仍可继续 Move 或 Apply。
- Free Transform Apply：才进行最终合成和文档历史提交；Move + Free Transform 对用户表现为一个原子编辑，不留下中间锚定历史。

## 3. 当前架构与数据流

### 3.1 Free Transform selected-content 拆分

`src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`

- `openSession()` 读取当前 selection mask。
- `sourceBounds` 由 mask alpha bounds 得出。
- `splitImageBySelectionMask(target.beforeImage, mask)` 产生：
  - `baseImage`：原图减去选中 alpha；
  - `floatingImage`：选中内容。
- `TransformLayerSource` 保存 CPU/GPU source/base。

`src/components/Canvas/freeTransform/freeTransformImageUtils.ts`

- `splitImageBySelectionMask()` 是全文档逐像素拆分，不按 GPU tile 分割。
- `createLocalFloatingSelectionOwner()` 将 source/mask 裁到 local bounds。

### 3.2 Free Transform GPU commit

`src/components/Canvas/freeTransform/useFreeTransformPreviewController.ts`

- `resolveGpuTransformLayerPayload()` 生成 `GpuTransformRenderParams` 与 `baseLayerCanvas`。
- selected local source 时 `useSelectionMask=false`；当前 shader 已有明确分支，禁止重新采用 2026-07-14 旧 postmortem 的 stale mask 假设。

`src/components/Canvas/canvasRuntime/useCanvasGpuTransformPipeline.ts`

当前 commit 顺序：

1. 根据 `transform.dirtyRect` 计算一组 tiles。
2. `syncLayerTilesFromCanvas(layerId, baseLayerCanvas, tiles)`，将已经挖空的 base 上传到 GPU。
3. `GpuCanvasRenderer.commitTransform()` 绘制变换内容。
4. 仅对 `commitTransform()` 返回的 `committedTiles` 做 dirty tracking 和 GPU→CPU readback。

`src/gpu/layers/GpuCanvasRenderer.ts`

- `commitTransform()` 根据 dirty rect 列出 tile。
- `bucketTransformCellsByTiles()` 只按 destination cells 分桶（普通 Free Transform 不设置 `moveSourceSelectionAndHole`）。
- 没有 destination cell 的 tile 在 commit loop 中被跳过，也不会加入 `committedTiles`。

### 3.3 Move floating session

`src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.ts`

首次 Move session：

1. 从 GPU layer 捕获 local floating source。
2. `commitGpuMoveInitialPlacement()` 只在原位置挖一次 source hole。
3. 保留活动 GPU history entry。
4. 后续拖动只是 overlay translation，不反复修改 layer。

`src/components/Canvas/moveTool/moveSessionMachine.ts` 与 `src/stores/floatingSelectionSession.ts`

共享状态包含：

- `sourceBounds`：原始局部 source 在 canvas 中的位置；
- `localMask` / `floatingCanvas`；
- `baseCanvas`；
- `gpuSourceId`；
- `accumulatedOffset`；
- `historyEntryId`、snapshot mode、CPU fallback snapshot；
- `selectionBefore`；
- 状态 `floating/dragging/anchoring`。

### 3.4 当前错误的 Move → Free Transform 入口

`src/components/Canvas/canvasRuntime/useCanvasFreeTransformRuntime.ts`

- 发现 floating session 时调用 `onBeforeCanvasMutation('free-transform-open')`。

`src/components/Canvas/canvasRuntime/useCanvasSelectionRuntime.ts`

- 该 hook 转发到 `finalizeFloatingSelectionSessionRef`。

`src/components/Canvas/moveTool/finalizeMoveFloatingSelectionSession.ts`

- 将 floating source 锚定到目标位置；
- 更新 selection；
- push Move history；
- 关闭共享 session。

之后 Free Transform 从已经压平的目标位置重新执行 selection split。由于 source 与 destination underlay 已 source-over 合成，二者已不可区分，Free Transform 会把目标底图一并提取/挖走。

## 4. 已确认根因

### 4.1 Bug A：base/source-hole tile 集与最终 readback tile 集错配

高置信链路：

1. `baseLayerCanvas` 中的 source hole 是完整的。
2. Pipeline 把 base 上传到 `dirtyRect` 覆盖的全部 tiles。
3. `commitTransform()` 只返回 destination cells 实际绘制的 tiles。
4. Pipeline 只 readback 返回值。
5. 如果 source-only tile 没有 destination cell，GPU 上已挖空但 CPU layer 保留旧像素。
6. 后续 history 从 CPU layer 收集，残留被固化。

典型场景：source 横跨 tile A/B，destination 覆盖 A/C。base sync 修改 A/B；renderer 返回 A/C；CPU readback 缺 B，因此 B 内旧 source 残留。

修复不变量：

```text
affectedTiles = base/source-hole tiles UNION transformed-destination tiles
```

同一个 `affectedTiles` 必须用于：

- GPU→CPU readback；
- canvas dirty tracking；
- 后续 CPU history snapshot 可见状态；
- 需要时的 pending GPU/CPU sync 记录。

不得依赖 batched multi-cell destination renderer 自己“顺便”返回 source-only tiles。

### 4.2 Bug B：anchor-first 破坏 floating transaction

当前 `free-transform-open` 先锚定 Move，再由 Free Transform 从目标位置重新 split。锚定把：

```text
floating source + destination underlay -> flattened target pixels
```

变为不可逆合成，Free Transform 不再能知道哪些像素属于目标底图。

正确模型是 ownership handoff：Move session 仍持有原 source hole、local floating source、offset 和活动历史；Free Transform 只是临时成为该事务的编辑 owner。Apply 才锚定最终 transform；Cancel 把 owner/preview 交还 Move。

## 5. 实施任务（严格按顺序）

### Task 1：先建立精确失败信号

先写回归测试并确认修复前能失败。不得用 source-text 断言代替像素/集合行为断言。

#### 1A. 跨 tile source-hole 集合测试

优先在 `useCanvasGpuTransformPipeline` 抽取可纯测的 tile union helper；如果 hook harness 更合适，可直接测 commit orchestration。

测试至少覆盖：

- canvas 宽度 > 1024；
- source bounds 横跨 x=512；
- destination cells 不与其中一个 source tile 相交；
- renderer 返回 destination tiles；
- base sync tiles 包含 source-only tile；
- 最终 readback/dirty tiles 等于二者并集，且去重稳定。

再增加像素级集成测试：pattern image + Lasso mask 横跨 512 边界 + translation Apply；断言 mask 内原位置全部透明/显示底图，没有整 tile 残留。

#### 1B. Move → Free Transform handoff 测试

至少覆盖：

- pending Move session 打开 Free Transform 时不调用 anchor/finalize；
- Free Transform 初始 bounds = `sourceBounds + accumulatedOffset`；
- source 使用原 local floating source，base 使用原 hole/base transaction，而不是从目标位置重新提取；
- Cancel 后 Move session 仍 active，offset/history/sourceId 不变；
- Apply 后 destination underlay 未覆盖区域逐像素保持原值；
- Apply 后共享 Move session 被关闭且历史只出现一个最终编辑条目；
- undo/redo 恢复像素和 selection。

先记录测试红的具体断言，再实施。

### Task 2：修复 Free Transform affected tile 集合

建议新增小型纯函数模块，例如：

`src/components/Canvas/canvasRuntime/gpuTransformAffectedTiles.ts`

职责仅限：

- 按 tile key 对 tile 数组做稳定去重/并集；
- 明确区分 `baseSyncedTiles`、`renderedTiles`、`affectedTiles`。

修改 `commitGpuTransformWithReadback()`：

1. 在上传 base 前保存准确的 `baseSyncedTiles`。
2. 调用 renderer 得到 `renderedTiles`。
3. 失败条件只在没有任何 affected tile 时成立；不要因为 source-only transform tile 没有 renderer draw 就丢弃 base 改动。
4. `affectedTiles = union(baseSyncedTiles, renderedTiles)`。
5. 对 `affectedTiles` 执行 readback 与 `trackCanvasDirtyTiles`。
6. 日志分别输出三组 tile 数量，便于诊断。

注意：preview 不需要 CPU readback，但 base upload 与 destination preview 的 tile 范围仍必须一致且不能污染未覆盖区域。

不要通过让每个 source-only tile伪造 destination cell 来修复，这会耦合两个职责并可能改变 shader 输出。

### Task 3：建立显式 Move → Free Transform handoff contract

不要只删除 `onBeforeCanvasMutation`。新增一个明确、可测试的适配层 contract，推荐放在：

`src/components/Canvas/moveTool/floatingSelectionTransformHandoff.ts`

contract 至少需要表达：

- session identity、layerId、original source bounds；
- current accumulated offset；
- local mask/floating canvas/GPU source identity；
- base/source-hole state；
- active history entry 和 snapshot mode；
- selection-before-Move；
- 当前 selection snapshot；
- ownership/lifecycle token，避免旧 handle 在 session close 后继续使用；
- `commit`、`cancel/restore`、`release` 所需回调或明确的调用方职责。

推荐语义：

```text
Move floating(active)
  --beginTransformHandoff--> Transform owns borrowed transaction
  --cancel--> Move floating(active, same offset/resources)
  --apply--> Final anchor at transform result, close Move transaction, push one history entry
```

必须防止：

- handoff 期间普通 canvas mutation guard 再次 anchor；
- Transform clear/release 把仍由 Move 拥有的 GPU source 提前销毁；
- selection revision 因临时 applySnapshot 导致 bind 失败；
- Cancel 重新从 CPU layer提取 source；
- Apply 将 Move history 与 Transform history重复入栈。

### Task 4：打开 Free Transform 时消费 handoff，而不是 anchor

修改 `useCanvasFreeTransformRuntime.ts` 与 `useFreeTransformSessionController.ts`：

- `free-transform-open` 先尝试 `beginTransformHandoff()`。
- handoff 成功时，不调用通用 `onBeforeCanvasMutation`，也不先 sync/flatten pending Move。
- 普通非-Move floating owner 或无法安全 handoff 的异常状态必须明确失败并保留数据；禁止静默 anchor 作为 fallback。
- Free Transform 的 `sourceBounds` 是当前可见位置：

```text
currentBounds = originalSourceBounds translated by accumulatedOffset
```

- 初始 quad/warp/pivot 由 `currentBounds` 建立。
- GPU source 是原 local `floatingCanvas`，对应的 `sourceTextureOrigin`/bounds space 必须一致；优先统一为 local source 语义，禁止一个 payload 混用 original/current/local 三种坐标。
- base 必须代表原始 hole + 未修改 destination underlay，不能对目标 selection mask 再次调用 `splitImageBySelectionMask(target.beforeImage, movedMask)`。
- selection snapshot 保留进入 Free Transform 时的当前位置，供 transform mask 与 Cancel 恢复使用。

如果当前 GPU-authoritative Move 的 `baseCanvas` 不保证含 hole，不得假设它正确。应由 handoff contract 明确提供权威 base：

- 优先复用 GPU layer 当前的 source-hole state，并提供不会覆盖它的 commit/preview路径；或
- 在首次 Move prepare 时持有可用于 Transform 的权威 hole base；
- 禁止从目标位置重新 split 已压平像素。

### Task 5：实现 Cancel 恢复 pending Move

`cancelSession()` 在 handoff session 上：

1. 取消 Free Transform preview。
2. 不调用普通 `restoreSource()` 将 CPU `beforeImage` 覆盖到 layer。
3. 不 release borrowed Move GPU source/history entry。
4. 恢复进入前的 selection snapshot 与 Move offset。
5. 将 ownership 返回 Move state machine。
6. 重新渲染 pending Move overlay。
7. 返回此前工具/Move 状态。

测试必须断言 sessionId、sourceId、historyEntryId、offset、selection bounds 均与 handoff 前相同。

### Task 6：实现 Apply 的单事务提交

Apply 时：

- 使用 original hole base + borrowed floating source + Free Transform 最终几何进行一次最终 GPU commit。
- dirty/affected tiles 包含 original source hole、进入 Transform 时的 Move preview region、最终 transform destination；相关坐标超出画布时正确裁剪。
- 关闭 Move active history entry，或将它安全升级为最终 transform history；不得泄漏 active stroke。
- 文档历史只出现一个用户可见编辑。实现可选择：
  - 复用现有 Move GPU history entry，并确保 after tiles 覆盖最终 affected 集；或
  - 回滚/关闭 Move entry 后生成完整 Transform CPU snapshot entry。
- 无论选择哪种，undo 一次必须回到 Move 会话开始前；redo 一次回到最终 Free Transform Apply 后。
- selectionAfter 使用最终 transform mask；selectionBefore 使用 Move 会话开始前快照，不能使用中途移动后的 snapshot 覆盖它。
- 成功后关闭 borrowed session、释放 source、更新 thumbnail、mark dirty、稳定 render。

### Task 7：清理旧 anchor-first 测试与防回归

以下旧测试目前只证明进入 Free Transform 前调用了 anchor，它们固化了错误语义，必须替换成行为测试，而不是简单删除：

- `src/components/Canvas/canvasRuntime/useCanvasFreeTransformRuntime.test.tsx` 中 “anchors existing floating selection before syncing pending GPU tiles”。
- `src/components/Canvas/__tests__/useFreeTransformTool.test.ts` 中 “anchors existing floating move before free transform takes selection ownership”。

现有 selected-content GPU tests、Move reuse tests、history tests必须继续通过。

## 6. 禁止事项

- 不允许进入 Free Transform 时先 anchor/flatten Move。
- 不允许用 `clearFloatingSelectionSession()` 假装完成 handoff；它会丢 history/source ownership。
- 不允许从 Move 目标位置的 flattened pixels 重新创建 floating source。
- 不允许把 destination underlay 复制进 floating source。
- 不允许仅扩大 dirty rect，却仍只 readback renderer destination tiles。
- 不允许全画布 readback 作为简单修复；保持 tile-scoped readback。
- 不允许强制 selected-content Free Transform 走 CPU。
- 不允许更改 512px GPU tile size、GPU history budget或输入链路。
- 不允许修改测试期望去接受残留 tile 或 destination hole。
- 不允许引用 `deprecated/` 内容。
- 不做无关重构。

## 7. 机械验收标准

### 7.1 必须新增并先红后绿的测试

1. source selection 横跨 512 tile 边界，destination 不覆盖所有 source tiles；Apply 后原位置完整挖空。
2. affected tile union：base-only + destination-only + overlap，最终 readback/dirty 集合准确去重。
3. pending Move → Free Transform open 不 anchor。
4. pending Move → Free Transform → Cancel 恢复同一 pending Move。
5. pending Move → Free Transform → Apply，destination underlay 保持，最终像素正确。
6. 上述 Apply 一次 undo/redo 对称。
7. source/target 越过画布边缘时无越界与整 tile 丢失。

### 7.2 定向测试

至少运行：

```bash
pnpm -s vitest run src/components/Canvas/__tests__/useFreeTransformTool.test.ts
pnpm -s vitest run src/components/Canvas/canvasRuntime/useCanvasFreeTransformRuntime.test.tsx
pnpm -s vitest run src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx
pnpm -s vitest run src/gpu/layers/GpuCanvasRenderer.transform.test.ts
pnpm -s vitest run src/stores/__tests__/floatingSelectionSession.test.ts
```

根据新增测试文件补充命令。

### 7.3 项目验证

```bash
pnpm check:all
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

并执行项目 `code-change-verification` skill，报告所有命令与结果。

### 7.4 手工行为验收

使用至少 1200×800 文档和明显 pattern 图层：

1. Lasso 跨过 x=512，Free Transform 平移后 Apply；以 400% 缩放检查原位置无 tile 残留。
2. 同场景 undo/redo。
3. Lasso → V 移动到有明显底图的位置 → 不 Apply → Free Transform → 再移开；目标底图必须原样出现。
4. 重复第 3 步但 Cancel Free Transform；应回到进入前的 pending Move，可继续 V 拖动。
5. pending Move → Free Transform → Apply → undo/redo。
6. 覆盖 soft irregular lasso、hard rect、warp、projective、跨两个以上 tile、部分移出画布。

## 8. 诊断与报告格式

可使用现有 GPU transform diag：

```js
window.__gpuTransformDiagSet(true)
window.__gpuTransformDiagReset()
window.__gpuTransformDiagEvents()
```

如增加临时日志，统一使用唯一 `[DEBUG-...]` 前缀，验收前全部删除。永久诊断应沿用 `[move-diag]` 或现有 `logGpuTransformDiag()`。

最终报告必须包含：

- `status`
- `summary`
- `root_cause`
- `changed_files`
- `tests_added`（含先红后绿证据）
- `verification`（逐条命令和结果）
- `manual_verification`
- `remaining_risks`
- `next_action`
- `retry_command`

## 9. 当前置信度与待动态确认项

- Bug A 根因置信度：约 95%。静态路径完整解释 source-only tile GPU 已更新但 CPU 未 readback 的分块残留。
- Bug B 根因置信度：约 95%。anchor-first 明确破坏 source/destination underlay 分离。
- 动态确认要求：实施者必须用新增红测试证明各自症状；如果红测试显示不同根因，先更新本文根因段并报告证据，再调整实现。禁止在没有精确红信号时盲改。
