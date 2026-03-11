# 选区裁切回归（GPU/CPU 预览与提交不一致）复盘（2026-03-11）

**日期**：2026-03-11  
**状态**：已修复

## 1. 直接结论

这次是一个“同一能力在多条链路实现不一致”的回归：

1. GPU 提交链路使用了选区 mask 裁切，表现正常。  
2. CPU 提交链路最初未做选区裁切，导致越界写入。  
3. 修复 CPU 提交后，CPU 预览链路仍未裁切，出现“画的时候出界、抬笔后恢复”的视觉不一致。  
4. 最终通过统一 CPU 预览与提交两处的选区采样逻辑，恢复“预览即结果”。

## 2. 用户可见现象

1. 有选区时，GPU 模式绘制正常受限于选区。
2. CPU 模式绘制时，笔触预览会暂时画到选区外。
3. 停止绘制（抬笔）后，最终落盘结果又会回到选区内，形成明显跳变。

## 3. 根因分析

### 3.1 CPU 提交路径与 GPU 提交路径能力不对齐

`GPUStrokeAccumulator` / `GpuCanvasRenderer` 在提交时会读取 selection mask。  
`StrokeAccumulator.endStroke()` 早期版本没有等价的逐像素选区裁切，直接把 stroke 区域合成到图层。

### 3.2 CPU 预览路径未共享提交路径的选区裁切逻辑

`StrokeAccumulator.syncPendingToCanvas()` 负责实时预览，它在这次修复前没有对预览 alpha 做 selection mask 过滤。  
因此出现：

1. 预览阶段看到越界像素；
2. 提交阶段（修复后）被裁掉；
3. 产生“画面闪回”的感知问题。

### 3.3 mask pending 窗口的软边泄露

当 `selectionMaskPending=true` 时，仅用 dab 中心点命中会漏掉软边覆盖，导致边缘出界。  
该问题在 `useBrushRenderer` 中增加 pending 阻断后得到约束。

## 4. 修复落地

### 4.1 CPU 提交阶段增加选区逐像素裁切

文件：`src/utils/strokeBuffer.ts`

1. 在 `endStroke()` 中读取 `selectionMask`。
2. 对 dirty rect 内每个像素按 mask alpha 计算 `selectionWeight`。
3. `selectionWeight=0` 直接跳过；`(0,1)` 作为抗锯齿边缘混合权重。
4. 在 mask 暂不可用但仍有选区时，使用 `selectionPath` 命中作为 fallback。

### 4.2 CPU 预览阶段同步增加选区裁切

文件：`src/utils/strokeBuffer.ts`

1. 在 `syncPendingToCanvas()` 写回 preview 前，对预览 alpha 做同样的 selection 权重处理。
2. 保证 CPU 预览与最终提交遵循同一裁切规则。

### 4.3 逻辑收敛（Code Simplifier）

文件：`src/utils/strokeBuffer.ts`

1. 新增 `resolveSelectionWeightAt(...)` 私有函数。
2. 预览与提交共用同一选区采样逻辑，减少重复与分叉风险。

### 4.4 pending 窗口防泄露

文件：`src/components/Canvas/useBrushRenderer.ts`

1. 当存在选区且 `selectionMaskPending=true` 时，暂不发射 dab。
2. 避免异步 mask 未就绪时的软边越界写入。

## 5. 验证结果

### 5.1 自动化

通过以下检查：

1. `pnpm -s typecheck`
2. `pnpm -s vitest run src/utils/__tests__/strokeAccumulator.test.ts`
3. `pnpm -s vitest run src/stores/__tests__/selection.commit.test.ts`
4. `pnpm -s eslint src/utils/strokeBuffer.ts src/utils/__tests__/strokeAccumulator.test.ts`

### 5.2 回归行为

1. GPU：有选区时不再越界（已验证）。
2. CPU：预览阶段不越界，抬笔后结果与预览一致（已验证）。

## 6. 经验沉淀

1. 同一业务约束（选区裁切）必须在“预览链路 + 提交链路”同时成立，缺一不可。
2. GPU/CPU 双路径功能要保持行为对齐，不能只修一条路径。
3. 对 soft-edge 画笔，中心点命中不等于面积裁切，必须按像素 alpha mask 裁切。
4. 异步状态（如 selection mask pending）要显式门控写入路径，避免短窗口写脏数据。

## 7. 防回归约束

1. 新增/修改任何绘制路径时，必须回答并验证两个问题：
   - 预览阶段是否受选区约束？
   - 提交阶段是否受选区约束？
2. 预览与提交涉及相同规则时，优先抽共享函数，避免重复实现。
3. 选区相关改动必须包含至少一条“预览不越界 + 提交不越界”的回归测试。
