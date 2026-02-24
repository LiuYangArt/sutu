# FreeTransform + Move 共享浮层会话重做方案（Implementation Plan）

**日期**: 2026-02-22  
**状态**: Plan / 待实施  
**结论**: 采用方案2（共享 `FloatingSelectionSession`），不采用方案3（全量 PS 化）作为本轮止血方案。

---

## 1. 直接结论

当前“FreeTransform 确认后切 Move 仍挖空底图”的回归，继续在方案1（handoff）上补丁，可靠性不足。  
本轮应直接切换到 **方案2：Transform/Move 共享同一份浮层会话**，并把“真正合并回图层”的时机统一到会话结束事件（如取消选区、切层、显式落盘）。

原因：

1. 方案1依赖跨工具一次性交接，天然怕时序、引用、失效条件分叉。
2. 该问题本质是“状态模型错误”，不是单点条件判断错误。
3. 方案2与既有 postmortem 的双层模型结论一致：`anchor base + floating content` 必须持续存在，不可在工具切换时丢失。

---

## 2. 为什么选方案2，不选方案3

### 2.1 方案2（本轮选择）

效果：

1. FreeTransform 完成后，不会立即把浮层“烙回”当前图层。
2. 紧接 Move 时直接复用同一浮层会话，行为接近 PS：不会把底图额外挖空。
3. 在“未取消选区、未切到其他图层”期间可跨工具连续编辑。

代价：

1. 需要调整会话生命周期与历史记录时机。
2. 涉及 `useFreeTransformTool/useMoveTool/index/history/selection` 多模块联动。

### 2.2 方案3（本轮不选）

效果：

1. 把“选区浮层”升级为一等渲染实体，长期最干净。

代价：

1. 影响范围过大（渲染、导出、历史、图层语义、GPU 路径统一重构）。
2. 本轮目标是先恢复 PS 对齐行为，方案3不适合作为当前止血路径。

结论：**先做方案2把行为拉齐，再评估是否演进到方案3。**

---

## 3. 根因复盘（第一性原理）

问题不是“某个 if 写错”，而是“会话边界错误”：

1. Transform 确认后，像素过早合回 layer。
2. Move 开始时只能基于“当前 layer + 当前 selection mask”重新切片。
3. 由于当前 layer 已包含 transform 结果与底图混合语义，Move 的 `destination-out` 会把不该被切走的内容一起挖掉。

要解决，必须保证：

1. 在选区仍有效期间，编辑对象始终是同一份 floating 会话。
2. base/floating 的职责在跨工具期间保持不变。
3. merge 只在会话结束条件触发时发生一次。

---

## 4. 目标与验收标准

### 4.1 产品行为目标（对齐 PS）

在同一图层上：

1. 先建立选区。
2. 做 FreeTransform（含 warp）并确认。
3. 立即切 Move 连续拖动多次。

预期：

1. 不会出现“整块挖走底图”的现象。
2. 只移动浮层内容，底图非选区像素保持不变。
3. 直到取消选区或触发会话结束，才发生真正 merge。

### 4.2 工程验收标准

1. 不再依赖“一次性 handoff”作为唯一正确路径。
2. Transform/Move 使用同一份浮层会话数据。
3. 会话结束事件有统一出口（单点 finalize）。
4. 自动化测试覆盖跨工具连续编辑路径（Transform -> Move -> Move）。

---

## 5. 目标架构（方案2）

新增共享会话实体：`FloatingSelectionSession`（全局 store，单实例）。

建议字段：

1. `sessionId`
2. `layerId`
3. `selectionMask`（或 digest + mask）
4. `baseImage`（anchor base）
5. `floatingImage`（当前浮层像素）
6. `offsetX/offsetY`
7. `ownerTool`（`transform | move`）
8. `revision`（文档修改版本，用于失效判断）
9. `status`（`active | finalizing | closed`）

核心规则：

1. **Transform 打开选区会话时创建/更新 session**，预览与提交都作用于 session 的 floating/base，而非直接销毁会话。
2. **Move pointerdown 时优先绑定 active session**，不再从 layer 重切。
3. **会话结束再 merge**：`deselectAll`、切换 active layer、删除/合并图层、显式 finalize 操作。

---

## 6. 生命周期设计

### 6.1 创建

触发：有选区时进入 Transform，或 Move 首次从普通选区进入浮层编辑。  
行为：建立 `baseImage + floatingImage + mask`。

### 6.2 复用

触发：Transform 与 Move 之间切换，且 `layerId + selection` 仍兼容。  
行为：直接复用，不做重切。

### 6.3 失效

任一条件触发即失效：

1. 取消选区。
2. 活动图层切换到其他图层。
3. 当前图层被删除/合并/替换尺寸。
4. 文档尺寸变化。
5. 显式执行“提交浮层并结束会话”。

### 6.4 合并（Finalize）

统一出口：

1. 将 `base + floating(offset)` 合并回 layer。
2. 写入历史（一次文档级记录或按既有语义拆分，见第8节）。
3. 清理 session。

---

## 7. 代码落点与改造范围

### 7.1 新增

1. `src/stores/floatingSelectionSession.ts`  
   负责会话创建、读取、更新、失效、finalize。

### 7.2 修改

1. `src/components/Canvas/useFreeTransformTool.ts`
   - 提交时不再“立即合回并清语义”。
   - 改为更新共享 session 的 floating 状态。

2. `src/components/Canvas/useMoveTool.ts`
   - pointerdown 优先绑定共享 session。
   - 移除对一次性交接的硬依赖路径。

3. `src/components/Canvas/index.tsx`
   - 将会话失效/合并收敛到统一钩子。
   - 在 `onBeforeCanvasMutation/onBeforeSelectionMutation` 中按规则 finalize 或 invalidate。

4. `src/stores/history.ts`（必要时）
   - 明确会话期间与 finalize 时的入栈语义，避免重复或漏记。

5. `src/stores/selection.ts`（必要时）
   - 对 `deselectAll` 等入口提供会话结束回调挂点（或由 Canvas 侧前置统一处理）。

### 7.3 清理（方案1遗留）

1. 下线 `floatingSelectionHandoff` 及其分支逻辑。
2. 移除“从 transform history 兜底还原 base/floating”的补丁路径。
3. 相关测试改为以共享 session 语义为主。

---

## 8. 历史语义方案（必须先冻结）

本次推荐采用 **H2 语义**：

1. Transform 确认：记录一次 transform 历史（会话仍 active）。
2. Move 拖动：记录 move 历史（会话仍 active）。
3. 会话 finalize：不额外新增“重复像素历史”，仅做状态闭环与资源清理。

优点：

1. 与用户当前撤销直觉一致（Transform 与 Move 仍可逐步撤销）。
2. 不引入新的历史类型，风险可控。

风险：

1. 需要避免 finalize 时重复写历史。

---

## 9. Task List（分阶段执行）

## P0 - 设计冻结（必须先完成）

1. [ ] 冻结 `FloatingSelectionSession` 字段与状态机。
2. [ ] 冻结失效/merge 触发矩阵。
3. [ ] 冻结历史语义 H2（Transform/Move 入栈，finalize 不重复入栈）。

## P1 - 架构改造

1. [ ] 新增 `floatingSelectionSession` store（create/update/consume/finalize/invalidate）。
2. [ ] `useFreeTransformTool` 改为写 session，不再依赖一次性交接。
3. [ ] `useMoveTool` 改为读写 session，移除重切主路径。
4. [ ] `index.tsx` 增加统一 finalize/invalidate 调度。

## P2 - 清理旧补丁

1. [ ] 删除 `floatingSelectionHandoff` 及引用。
2. [ ] 删除 transform-history 恢复兜底分支。
3. [ ] 保持行为一致后再清理死代码与无效测试。

## P3 - 测试与验收

1. [ ] 单测：Transform->Move 首拖不挖空。
2. [ ] 单测：Transform(warp)->Move 多次拖动不挖空。
3. [ ] 单测：切层/取消选区触发 finalize 后会话关闭。
4. [ ] 手测：与 PS 行为比对（你给的复现路径 + 边界路径）。
5. [ ] 回归测试：`useMoveTool / useFreeTransformTool / history / selection` 相关集全绿。

---

## 10. 验证清单（实施完成后）

建议命令：

```bash
pnpm -s vitest run src/components/Canvas/__tests__/useMoveTool.test.ts src/components/Canvas/__tests__/useFreeTransformTool.test.ts src/components/Canvas/__tests__/transformMath.test.ts
pnpm -s vitest run src/components/Canvas/__tests__/movePreviewGpuSync.test.ts src/utils/__tests__/layerRenderer.movePreviewBlend.test.ts
pnpm -s typecheck
```

手测步骤（关键）：

1. 选区 -> FreeTransform 变形并确认 -> Move 拖动多次（同层，不取消选区）。
2. 同流程但包含 warp。
3. 中途切换图层，再切回；确认会话失效行为符合预期且不脏写。
4. `Esc`、`Undo/Redo`、`deselectAll` 路径分别验证。

---

## 11. 风险与缓解

风险：

1. 历史语义混乱（重复入栈或漏入栈）。
2. 会话失效条件不全导致脏状态复用。
3. GPU/CPU 预览路径在会话复用时出现帧差异。

缓解：

1. 先落状态机与触发表，再写代码。
2. 先补失败测试再改实现（尤其是你给的真实复现链路）。
3. 为 session 生命周期加调试日志（仅 dev）便于快速定位分支。

---

## 12. 置信度与疑虑

**方案置信度**: 0.82

疑虑点（已知）：

1. 现有历史系统对“会话持续但多工具编辑”的边界行为需要严格校验。
2. 若后续要做更完整 PS 多工具浮层工作流，仍可能演进到方案3；但不影响本轮先恢复正确行为。

---

## 13. 本文档后的执行顺序

1. 你确认该方案后，进入 Code 模式按 `P0 -> P1 -> P2 -> P3` 执行。
2. 每个阶段提交一次可运行状态，避免大批量不可回滚改动。
3. 先通过自动化与手测，再决定是否继续推进方案3方向的长期重构。

