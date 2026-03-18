# 最近一次知识库自动化运行

## 运行摘要

- 运行时间：2026-03-19 CST（本地自动化运行）
- 运行类型：增量巡检（基于上次成功运行后的提交）
- 上次成功运行时间（调度器）：2026-03-17T19:22:14.968Z
- 结论：识别到 1 项用户可感知新增能力（桌面 Workspace Checkpoint 恢复）；已新增功能文档并更新目录

## 本次取证范围与结果

1. Git 提交与变更文件（`git log --since='2026-03-17T19:22:14Z'`）
- 命中高相关提交：`868813f feat: add desktop workspace checkpoint recovery (#227)`
- 同窗口其它提交：
  - `496b873 refactor: 清理 spline 开笔触拟合并补充复盘`
  - `b4056d4 docs: refresh codebase index for lasso spline modules`
  - `dfabbe1 docs(knowledge): update lasso spline selection guidance`
- 判断：`868813f` 包含清晰的用户入口和可操作行为；其余提交未发现需要改写 artist 功能手册的新增入口

2. UI / 文案 / 状态管理 / 测试核对（围绕 #227）
- UI 入口：
  - 菜单新增桌面子菜单：`toolbar.menu.restoreCheckpoint`
  - 新子菜单文案：`loadingCheckpoints`、`noCheckpoints`、`checkpointUntitled`
  - 设置新增桌面项：`settings.general.desktopWorkspaceCheckpointLimit`
  - 启动描述更新：`settings.general.openLastFileOnStartupDesktopDesc`
- 状态与行为：
  - 桌面自动保存会写入 workspace checkpoint
  - `restoreOnStartup` 启动恢复优先尝试 workspace recovery
  - 允许从菜单列出 checkpoint 并按 id 打开
  - checkpoint 保留数由设置控制，范围被 clamp 在 `1~10`
- 相关测试：
  - `file.autosave.test.ts` 覆盖“先恢复 workspace recovery”“列出并打开 checkpoint”“开关关闭时不恢复”
  - `settings.test.ts` 覆盖新增 general 字段的加载与持久化

3. README 与既有知识库核对
- `README.md` 在本次时间窗内未提供 checkpoint 新入口说明
- 现有 `docs/knowledge/features` 中无专门“桌面 checkpoint 恢复”文档，需新增

## 本次文档变更

- 新增 [`docs/knowledge/features/desktop-workspace-checkpoint-recovery.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/features/desktop-workspace-checkpoint-recovery.md)
- 更新 [`docs/knowledge/index.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/index.md)
- 更新 [`docs/knowledge/_automation/last-run.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/_automation/last-run.md)
- 未改动其余 `docs/knowledge/features/*.md`

## 未改写项（原因）

- `496b873` 主要为样条拟合链路重构与测试整理；本轮未发现新的 artist 可见入口或新操作步骤，暂不改写功能文档
- 其它功能文档在本次提交窗口内无足够证据表明发生用户可见变更

## 验证

- 变更范围：`docs/knowledge/**`
- 本轮未改动 `src/**`、`src-tauri/**`、`scripts/**`、`.github/workflows/**`
- 按仓库规则可跳过重型代码验证；已做文档结构与引用路径人工复核

## Needs Human Review

- 当前环境无法连接 `api.github.com`，未能独立拉取 merged PR 标题与 closed issue 明细；本轮仅依据提交标题确认 `#227` 线索，建议联网后补跑 `gh pr list --search` 与 `gh issue list --search` 做对账。
