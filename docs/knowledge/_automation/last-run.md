# 最近一次知识库自动化运行

## 运行摘要

- 运行时间：2026-03-13 04:27 CST
- 运行类型：增量巡检
- 上次运行时间（调度器）：2026-03-11T20:22:04.349Z
- 扫描范围：上次运行后 git 提交、变更文件、合并提交标题、关闭 issue 线索；并复核现有知识库
- 结果：发现多项用户可感知功能变更，已完成知识库增量更新（含 1 个新增功能文档）

## 本次证据

- `git log --since='2026-03-11T20:22:04Z' --pretty=format:'%h %ad %s' --date=iso --reverse`：命中关键提交
  - `d46e5e7`：AI 生成面板交互优化（支持提示词框快捷触发生成）
  - `ccf6518`：GPTGod 默认模型调整为 `gemini-3.1-flash-image-preview`
  - `5da71fe`：平铺预览初始化竞态修复
  - `1ae9d20`：Alt 临时吸管按键兼容加固
  - `b8a909f`：选区创建/移动越界与提交裁切行为修复，并新增 `Space` 平移选框交互
  - `a5a592e`：Web 端 Blender Bridge 入口行为调整（显示不支持提示，关闭连接控制）
- `git log --since='2026-03-11T20:22:04Z' --name-only`：关键改动覆盖 `AIGeneratorPanel`、`Canvas/useSelectionHandler`、`stores/selection`、`SettingsPanel/BridgeSettings`、`locales`
- 测试证据（本次仅用于行为取证）：
  - `src/components/AIGeneratorPanel/AIGeneratorPanel.test.tsx`
  - `src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts`
  - `src/components/Canvas/__tests__/useAltEyedropper.test.ts`
  - `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
  - `src/stores/__tests__/selection.commit.test.ts`
  - `tests/features/web-blender-bridge-websocket.feature.ts`
- `git log --since='2026-03-11T20:22:04Z' --grep='(close|closes|closed|fix|fixes|resolve|resolves) #[0-9]+' -i`：识别到与 `#218/#220` 相关的修复提交线索

## 本次变更

- 更新 `docs/knowledge/index.md`
  - 新增 `selection-tool` 条目，目录总量更新为 12 项
- 更新 `docs/knowledge/features/nano-banana-ai.md`
  - 增补 `Ctrl/Cmd + Enter` 生成快捷操作
  - 增补 GPTGod 默认模型更新说明
- 更新 `docs/knowledge/features/blender-bridge.md`
  - 明确 Web 版当前不支持 Bridge 连接，仅保留提示与插件仓库入口
- 更新 `docs/knowledge/features/brush-tool.md`
  - 增补按住 `Alt` 临时切吸管、松开恢复原工具的使用说明
- 更新 `docs/knowledge/features/tiling-painting.md`
  - 增补大画布下平铺预览可能受设备上限限制的提示
- 新增 `docs/knowledge/features/selection-tool.md`
  - 覆盖选区工具入口、操作步骤、`Space` 平移选框、越界后提交裁切等可见行为
- 更新本文件 `docs/knowledge/_automation/last-run.md`

## 验证

- 变更范围仅 `docs/knowledge/**`
- 按约定跳过重型代码验证（未触发 `src/**`、`src-tauri/**`、`scripts/**`、`.github/workflows/**` 的本次新增改动）

## Needs Human Review

- `selection-tool` 文档中的键位说明按当前实现使用 `Shift/Ctrl/Space/Alt`；若后续快捷键策略统一调整，需要同步修订该文档
- `brush-tool` 中“尺子模式”的最终对外中文命名，仍建议产品统一定稿
