# Issue #237 后续修复：选区二次移动错误挖洞（GPU selection mask 未同步）

> 日期: 2026-07-10
> 状态: 待实施
> 前置: `docs/plans/2026-07-10-issue-237-lasso-selection-move-performance-plan.md`（Phase 2 性能实现已在工作区完成但未提交，性能达标）
> 用途: 自包含 handoff 修复方案。实施者无需读完整性能计划即可按本文修复；涉及 GPU shader 掩码语义，禁止凭直觉改动本文未列出的路径。

## 1. 症状与期望行为

- 复现：套索选中内容 → 移动一次并松手（commit 成功）→ 再次拖动同一选区。
- 症状：第二次移动会在错误位置再次从图层"挖走"内容，产生重复内容 + 多余的洞。
- 期望（Photoshop 语义）：每次 commit 都是终态；第二次移动应从选区**当前位置**、图层**当前内容**提取像素，洞只出现在当前位置。

## 2. 根因（已核实，实现 bug，非设计问题）

**Move 的 GPU 链路声明了 `useSelectionMask: true`，但从未把本次会话的选区 mask 上传到 GPU。** shader 的"挖源洞 + 贴目标"步骤（`moveSourceSelectionAndHole`）采样的是 renderer 全局共享的 `selectionMask` 纹理——其内容是上一次 Fill/Gradient/Curves 碰巧留下的 mask，或从未初始化时的 `whiteMaskView`（= bbox 内全选）。与本次移动的选区没有位置关系，于是二次移动时挖洞位置/形状错乱。

证据链（当前工作区）：

1. `src/components/Canvas/transformGpuBridge.ts:296-299` — `buildTranslationGpuTransformParams` 硬编码 `useSelectionMask: true` + `moveSourceSelectionAndHole: true`。**这与原计划 Task 1 的明确设计相反**（原文："`useSelectionMask=false`，因为 source canvas 已经是 masked floating pixels"）。
2. `src/gpu/layers/GpuCanvasRenderer.ts:1177-1179`（commit）与 `:969-971`（preview）— `useSelectionMask=true` 时绑定 `this.selectionMask.getTextureView() ?? this.whiteMaskView`。`this.selectionMask` 是 renderer 级单例，只能通过 `setSelectionMask()`（`:639`）更新。
3. 全仓 `setSelectionMask(` 调用点只有 Fill/Gradient（`useCanvasGpuFillAndGradientCommit.ts:121`）和 Curves（`useCanvasCurvesRuntime.ts:166,171,434`）。**Move pipeline（`useCanvasGpuMovePreviewPipeline.ts`）从不调用。**
4. GPU-authoritative 模式下 source 捕获走 `captureLayerTransformSource`（`src/gpu/layers/gpuCanvasRendererTransform.ts:25-92`），直接 `copyTextureToTexture` 整个矩形 bbox，**不做任何掩码**；同时 CPU 侧 `extractPixels` 被 `!gpuAuthoritative` 门控关闭（`moveToolSelectionPreview.ts:163-168`）。即：两种掩码机制（预掩码 source 纹理 / GPU mask 纹理）**一个都没接**。

为什么第一次移动看起来对：首次移动前若恰好有全选/近似 mask 残留，或 bbox 恰为凸形，错误不明显；且共享 `FloatingSelectionSession` 的复用门（`sessionId+layerId+revision`）与 `commitMoveByOffset` 的 revision bump 都实现正确，commit 后也正确 `clearFloatingSelectionSession()`——这些**不是**根因，不要动。

## 3. 修复方案（推荐 Option B：会话内同步 GPU mask）

保持 `useSelectionMask: true` 不变，把本次会话的 mask 显式推给 GPU：

### Task 1: prepare 时上传会话 mask

在 `src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.ts` 的 `prepareMoveSelectionGpuPreview`（约 :135-201）中，在 `captureLayerTransformSource` / 首次 `renderTransform` **之前**调用：

```ts
gpuRenderer.setSelectionMask(sessionSelectionMask);
```

- `sessionSelectionMask` 必须是**本次 pointerdown 时捕获**的 mask（来自 move session / selection store 的当前 `selectionMask`），通过 prepare 参数显式传入，不得在 pipeline 内部临时从 store 读取（避免拖动中 store 变化引入竞态）。
- prepare 参数 interface 增加 `selectionMask: ImageData` 字段，由 `useMoveTool` 传入。

### Task 2: commit 前再次上传

在 `commitMoveSelectionGpu`（约 :231-270）调用 `commitTransform` 之前重复同一调用，防止拖动期间被 Fill/Curves 等其他特性覆写。用同一个会话捕获的 mask 对象。

### Task 3: 会话结束清理

commit / cancel / cleanup 路径调用 `gpuRenderer.setSelectionMask(selectionStore 当前 mask ?? null)` 或至少 `null`，避免 Move 的会话 mask 泄漏给后续 Fill/Curves。与现有 cleanup（`clearMoveSelectionGpuPreview`）放在同一处，保持幂等。

### 为什么不选 Option A（`useSelectionMask=false` + 预掩码 source）

原计划的 Option A 要求 source 纹理本身已按 lasso 掩码。但当前 GPU-authoritative 实现的 `captureLayerTransformSource` 从 GPU tiles 直接矩形拷贝，改成预掩码需要新增"拷贝后在 GPU 上做 mask apply"的 pass 或退回 CPU 掩码上传——改动面和风险都大于 Option B。若未来做 GPU-native mask apply pass，可再迁移；本次不做。

## 4. 必须一并处理的次生风险

1. **共享 mask 单例无 owner 语义**：Fill/Curves/Move 现在都会写 `GpuCanvasRenderer.selectionMask`。本方案通过"每次使用前重新 set"使覆写无害化；不要求本次引入 owner 标签，但需在 `GpuCanvasRenderer.setSelectionMask` 的 doc comment 中写明"调用方约定：每个消费 pass 前必须自行 set，不得依赖残留值"。
2. **Free Transform 同型缺陷审计（必做，允许结论为"无问题"）**：检查 `useFreeTransformSessionController.ts` / `useFreeTransformPreviewController.ts` 传给 `buildProjectiveGpuTransformParams`/`buildWarpGpuTransformParams` 的 `useSelectionMask`，若为 true 且同样未 set mask，用相同模式修复并补测试。
3. **Undo/Redo 后再移动**：`GpuStrokeHistoryStore` 恢复 tiles 不会触碰 mask 纹理。Task 1 的"prepare 时必 set"天然覆盖此场景，但测试矩阵必须包含"move → undo → move"用例。

## 5. 测试要求（先写测试再修）

1. `src/gpu/layers/GpuCanvasRenderer.transform.test.ts`：
   - `moveSourceSelectionAndHole: true` + 事先 `setSelectionMask(凹形 lasso mask)` → 挖洞/贴合形状与 mask 一致（像素断言）。
   - 不 set mask（残留旧 mask）时结果错误——作为反例锁定本 bug 语义，防止回归为"碰巧对"。
2. `useCanvasGpuMovePreviewPipeline.test.tsx`：prepare 和 commit 各调用一次 `setSelectionMask`，且传入的是会话捕获的 mask 引用；cleanup 后不残留。
3. `e2e/move-tool.spec.ts` 新增场景（当前完全缺失，正是漏出本 bug 的缺口）：
   - **连续两次移动**：lasso 选择 → 移动 commit → 再移动 commit → 截图像素比对 CPU reference（洞只在最终源位置，无重复内容）。
   - **凹形 lasso 单次移动**：验证首次移动即按形状而非 bbox 挖洞（§2 第 4 点的 `whiteMaskView` 退化路径）。
   - **move → undo → move**。
4. 全部通过后跑：

```bash
pnpm -s vitest src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/components/Canvas/__tests__/useMoveTool.test.ts --run
pnpm -s playwright test e2e/move-tool.spec.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

## 6. 禁止项

- 不得改回 CPU commit 路径来"绕过"掩码问题（会退回性能问题）。
- 不得动 `FloatingSelectionSession` 复用门、`commitMoveByOffset`、commit 后的 `clearFloatingSelectionSession()`——已核实正确。
- 不得引入 silent fallback：mask 上传失败时取消本次会话并恢复画面，不得用 `whiteMaskView` 静默继续。
- 修复期间不得回退工作区内已有的 Phase 2 性能实现（大量未提交改动，先 `git status` 确认现场）。

## 7. 交付格式

- `status`: completed / partial / blocked
- `summary`: 修复点 + Free Transform 审计结论
- `verification`: §5 每条命令与结果
- `correctness`: 两次移动 / 凹形 / undo-再移动 三个场景的像素结果
- `next_action`: 真实遗留（如 Option A 迁移、mask owner 语义）
- `retry_command`: 失败检查的精确复现命令
