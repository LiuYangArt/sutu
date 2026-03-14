# 最近一次知识库自动化运行

## 运行摘要

- 运行时间：2026-03-15 04:57 CST
- 运行类型：增量巡检 + 知识库增量更新
- 上次成功运行时间（调度器）：2026-03-13T20:22:11.976Z
- 扫描范围：上次运行后 git 提交、变更文件、合并提交标题、关闭 issue 线索；并复核现有知识库
- 结果：发现“最近笔触样条编辑”相关的用户可见功能新增与设置项新增，已增量更新知识库

## 本次证据

- `git pull --no-rebase --stat`
  - 拉取到远端新增改动（含 `src/**`、`src/locales/**`、`src/stores/**`、测试文件）
  - 关键提交主题集中在 `feat(spline)`、`feat(canvas)`、样条编辑稳定性修复
- `git log --since='2026-03-13T20:22:11.976Z' --date=iso --pretty=format:'%h|%ad|%s' --name-only --no-merges`
  - 识别到与用户可见行为直接相关的改动：`src/components/Canvas/StrokeSplineOverlay.tsx`、`src/components/Canvas/usePointerHandlers.ts`、`src/components/SettingsPanel/index.tsx`、`src/locales/en-US.json`、`src/locales/zh-CN.json`、`src/stores/settings.ts` 及对应测试
- 入口与文案证据
  - 设置页新增 `settings.brush.splineHoldToEditDuration.*` 文案，入口位于 Brush 设置
  - 画布样条浮层包含 `确认/取消/闭合/转换为圆` 操作
  - 指针处理测试覆盖“长按触发样条编辑”和“读取设置中的长按时长”
- 合并提交线索
  - `git log --since='2026-03-13T20:22:11.976Z' --merges` 命中 2 个 merge 提交，但标题未提供额外 PR 语义信息
- 关闭 issue 线索
  - `git log --since='2026-03-13T20:22:11.976Z' --grep='(close|closes|closed|fix|fixes) #[0-9]+' -i` 无命中

## 本次变更

- 新增 [`docs/knowledge/features/last-stroke-spline-edit.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/features/last-stroke-spline-edit.md)
- 更新 [`docs/knowledge/index.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/index.md)
  - 新增目录项 `last-stroke-spline-edit`
  - 功能基线数量从 12 调整为 13
- 更新 [`docs/knowledge/features/brush-tool.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/features/brush-tool.md)
  - 在“相关功能”中补充“最近笔触样条编辑”
- 更新本文件 [`docs/knowledge/_automation/last-run.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/_automation/last-run.md)

## 验证

- 变更范围仅 `docs/knowledge/**`
- 按约定跳过重型代码验证（本次自动化仅做知识库文档更新，未新增代码改动）

## Needs Human Review

- 当前未通过 GitHub API 直接读取 PR 标题与关闭 issue 元数据，仅基于本地 git 证据判断；若需要客服侧“PR/Issue 映射说明”，建议在下次运行补充 `gh` 侧取证。
