# Move → Free Transform GPU 交接竞态 Postmortem

> 日期：2026-07-15
> 状态：已修复并由用户复测确认
> 关联提交：`79aa989e`、`31e3d413`、`52241cbb`

## 症状

1. Lasso 建立选区并用 Move 工具移动内容。
2. 保持选区，立即进入 Free Transform。
3. 变换框出现，但选区内容在首帧消失。
4. 调整变换框后内容重新显示。
5. 未移动选区直接进入 Free Transform 时不复现。

修复过程中还暴露过两个相关问题：套索自动闭合段的蚂蚁线丢失，以及 Move → Free Transform 后 undo/redo 无法完整恢复。

## 根因

这是跨工具、跨帧、跨 GPU 所有权的交接问题，不是单纯的变换采样错误。

Move 工具持有浮动选区的 GPU source、selection mask、preview presentation 和 history transaction。进入 Free Transform 时需要复用这些资源；若重新从 CPU 图层取源，会取到尚未包含浮动内容的底图，从而导致内容丢失、重复或历史错误。

最终首帧消失的直接原因是帧顺序竞态：

```text
Move 已排队的 RAF preview
→ 同步提交 Free Transform 首帧
→ 旧 Move RAF 随后执行并覆盖 presentation
→ 用户调整变换框
→ 新 Free Transform RAF 再次提交，内容恢复
```

因此“调整后恢复”是关键证据：变换数据和 source 本身有效，错误发生在首次 presentation 被旧帧覆盖。

## 修复

- Move → Free Transform handoff 复用原 `sourceId`、浮动 canvas、mask 和 history entry。
- GPU preview/commit 显式上传 selection mask，并在 source 坐标采样。
- Transform commit 继续完成同一笔 Move history transaction，保证 undo/redo 是一个原子操作。
- handoff + GPU 路径进入 Free Transform 时，不再同步提交首帧；改为使用 Free Transform 的 RAF 调度器排到已有 Move 帧之后，确保最后呈现的是 Transform preview。
- 未移动选区与 CPU fallback 仍保持同步预览，避免扩大行为变化。

## 为什么前两次修复不充分

前两次主要修正了数据所有权、mask、source origin 和 history。一旦用户调整变换框，正确内容能够出现，说明这些修复是必要且有效的；但它们没有覆盖“工具切换当下仍有旧 Move RAF 排队”的时间维度。

只断言 `renderGpuTransformPreview()` 被调用并不够。GPU UI 的正确性还取决于最后提交到 presentation 的帧属于谁。

## 回归验证

自动化验证覆盖：

- handoff 首帧走 Free Transform RAF，而不是同步 preview；
- 复用 Move 的 GPU source 和 selection mask；
- 套索自动闭合边界；
- Move → Free Transform commit、cancel、undo、redo；
- CPU fallback 和未移动选区路径不受影响。

最终验证：`pnpm typecheck` 和全量 `pnpm test` 通过，用户按原始步骤复测确认修复。

## 长期经验

1. 跨工具的浮动内容必须显式转移所有权，不能只传像素或 bounds。
2. GPU 交互状态至少包含 source、mask、base、preview presentation、history 五部分；交接必须整体审计。
3. “下一次交互后恢复”优先排查 RAF/异步提交顺序，而不是继续修改采样算法。
4. 回归测试应验证首帧和最终帧的调度语义，不能只验证 render 函数曾经被调用。
5. 清理旧 preview 时不能顺带释放借用的 source/history；资源释放和 presentation 切换应是不同操作。
6. 多工具连续操作应以一个用户事务设计 undo/redo，不能在工具边界强行拆成多个历史项。

## 排查入口

- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/components/Canvas/freeTransform/useFreeTransformPreviewController.ts`
- `src/components/Canvas/moveTool/floatingSelectionTransformHandoff.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuTransformPipeline.ts`
- `src/components/Canvas/useMoveTool.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.test.tsx`