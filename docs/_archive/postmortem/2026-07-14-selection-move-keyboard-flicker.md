# 选区移动键盘取消与首次移动闪烁

Date: 2026-07-14

## 症状

- 移动选区后，按住 `Ctrl` 单键会让浮动内容短暂消失。
- `Ctrl+D` / `Ctrl+Z` 锚定或撤销时，目标像素会先透明一帧再恢复。
- 一次键盘取消选区后，下一次新选区第一次移动结束，内容和蚂蚁线可能一起消失。

## 根因

- 键盘修饰键触发了通用 GPU frame render，但该路径只渲染 layer stack，没有渲染 active/finalizing floating move overlay。
- `Ctrl+D` / undo 期间 floating session 太早从 `active` 变为 closed，提交帧之间没有可复用的 overlay 状态。
- move 结束后仍可能用旧 CPU canvas 同步 GPU layer tile；GPU 已经提交了移动结果，但 CPU readback 尚未完成，旧 CPU 图像覆盖了 GPU 权威内容。
- idle move preview 一度关闭 selection mask，局部 mask 被 1x1 white mask 替代，导致 local-source 选区采样错误。

## 修复

- `useShiftLineMode` 避免 `Ctrl` 单键无意义触发重绘。
- `useCanvasGpuStrokeRuntime` 在 floating move active/finalizing 时把通用 render 转到 `compositeAndRender()`，保证 overlay 参与显示。
- `floatingSelectionSession` 增加 `finalizing` 生命周期，`finalizeMoveFloatingSelectionSession` 在 anchor/rollback 后再关闭。
- idle move transform preview 保持 selection mask，finalizing 期间也可渲染。
- `movePreviewGpuSync` 对 pending GPU->CPU sync 的 layer 跳过 CPU canvas 上传，避免旧 CPU tile 覆盖 GPU 权威结果。
- GPU texture / selection mask 销毁改为 deferred，避免同一帧仍在使用的 view 被提前释放。

## 经验

- 浮动选区期间，任何 render path 都必须回答一个问题：当前是否需要 overlay。不要只看“有没有 stroke”。
- GPU-first 链路里，CPU canvas 可能是旧副本；pending readback 存在时，禁止把 CPU canvas 当权威源回灌 GPU。
- 本地 selection source 已经是裁切后的 floating canvas，但 transform shader 仍需要 local mask 来保持采样语义一致。
- 键盘快捷键和 UI 菜单路径要分别测；这次 UI deselect 正常，键盘路径才触发无效重绘。

## 回归验证

- `pnpm typecheck`
- `pnpm vitest run src/components/Canvas/__tests__/movePreviewGpuSync.test.ts src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/components/Canvas/canvasRuntime/useCanvasGpuStrokeRuntime.test.tsx src/components/Canvas/__tests__/useShiftLineMode.test.ts src/components/Canvas/__tests__/CanvasTransformGpuSync.test.ts src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/components/Canvas/canvasRuntime/useCanvasMoveRuntime.test.tsx`
- `pnpm test:e2e -- e2e/move-tool.spec.ts -g "Ctrl key alone keeps floating move pixels visible|first move after keyboard deselect keeps pixels visible|anchor keeps moved pixels visible during the commit frame"`
- `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json`

## 排查入口

- `src/components/Canvas/useMoveTool.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuStrokeRuntime.ts`
- `src/components/Canvas/canvasRuntime/gpuIdleTransformPreview.ts`
- `src/components/Canvas/movePreviewGpuSync.ts`
- `src/stores/floatingSelectionSession.ts`
- `e2e/move-tool.spec.ts`