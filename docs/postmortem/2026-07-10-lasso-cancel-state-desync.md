# Lasso 取消后状态不同步

## 症状

Lasso 创建被外部命令取消后，偶发无法正常开始下一次自由套索；使用一次 polygonal 模式后恢复。

## 根因

选区 store 的 `isCreating` 已被 `cancelSelection()` 清除，但 `useSelectionHandler` 内的
`isSelectingRef`、起点和末点等手势状态仍保留。之后的 Alt/polygonal 事件会读取这些过期引用，
导致 store 与手势状态继续错位。

## 修复

监听 `isCreating` 结束，在非 spline 编辑状态下统一调用 `resetGestureRefs()`，确保所有取消入口
都能收敛到同一套清理逻辑。

## 回归验证

新增测试覆盖“自由套索创建中被外部取消，再触发 Alt 并重新创建自由套索”的流程，确认过期路径
不会复活，下一次选区可正常提交。

## 排查入口

- `src/components/Canvas/useSelectionHandler.ts`
- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
