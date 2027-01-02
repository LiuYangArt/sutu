# Sutu 项目指南

Sutu（速涂）是轻量化数字绘画软件（Windows 为主，兼容 macOS，含 iPad 原生分支 `apps/ipad-native/`）。
栈：React 18 + TypeScript + Vite、Zustand + Immer、`lucide-react`、WebGPU、Tauri 2 + Rust。版本唯一来源：`package.json`；Wacom 输入延迟目标 `< 12ms`。

## 架构与不可退让边界

- **GPU-First 绘画**：实时绘画阶段默认不做 GPU→CPU readback；CPU 仅用于无 WebGPU 时的 fallback 和一致性校验；导出/截图才显式 readback。
- **输入链路单入口**：`wintab/macnative/pointerevent` 必须经 `UnifiedSessionRouterV3 + IngressGateStateV3` 进入笔刷链；`native_pump` 仅用于 debug 兜底，不得成为默认主消费路径；输入改动须附入口回归测试。
- **跨端共享优先**：ABR/PAT/PSD/ORA 与共享数据契约放 `crates/sutu-core-formats/` 或 `src-tauri/src/core/`，严禁引入 Tauri/React/WebGPU/Swift/Metal API；共享数据结构变更须补跨端一致性测试（至少覆盖 path-vs-bytes 或 roundtrip 之一）。
- **代码与错误处理**：代码/注释/提交信息用英文，讨论与文档用中文；开发阶段默认 let it crash（除非产品边界要求恢复，`catch` 应补上下文后 rethrow，不得吞异常或 silent fallback）；Rust 平台专属 `#[cfg(...)]` 在声明与使用点保持同层。

## 工作纪律与 Git

- **请求边界**：回答、分析、评审、诊断和方案请求只读取材料并报告结论，不进入实现。
- **范围克制**：达到完成标准且最小必要验证通过后停止，不为顺手重构或改善措辞扩大范围；验证拉起的进程结束后须清理。
- **Git 协作**：默认在当前分支做本地修改；未经用户明确要求，不新建备份/临时/`codex/*` 分支，也不执行 `git push`。
- **正式发版**：用户说 `publish release` 或明确要求正式发版时，直接运行 `dev\publish_release.bat`。除非另有指定，使用脚本默认选项，保留内置检查，不额外审查、重复验证或逐包下载校验。脚本结束后简报实际结果，区分已触发构建和已正式发布。仅在出错或受阻时排查。
- **验证入口**：前端/脚本改动跑 `pnpm verify:standard`；合并前跑 `pnpm verify:strict`（跑完 strict 不再重复 standard），且合并前 Windows 与 macOS Rust lint 均须通过；修改 `src-tauri/src/input/` 至少补跑 `cargo check --manifest-path src-tauri/Cargo.toml --lib`。

## 规范与运维技能入口

- UI 与拖拽交互：`docs/ui-guidelines.md`、`docs/standards/pointer-drag-session-model.md`
- 统一快捷键规范：`docs/standards/unified-shortcuts.md`（新增命令先注册 `src/commands/registry.ts`，UI 用 `useShortcutLabel`）
- 专项运维技能：原生输入取证 `wintab-trace-triage`、iPad 真机 `ipad-device-deploy`、Web 预览 `web-preview-deploy` / `web-preview-cleanup`、高优缺陷 `p0p1-nightly-autofix`

## 项目决策 Skills

遇到跨方案取舍、目标与验收、需要实验验证的分歧时，分别读取项目内的 `$design-principles`、`$project-goals`、`$empirical-research`（`.agents/skills/<name>/SKILL.md`）。只加载适用的 Skill；长期原生迁移须先对照目标和停止线。它们不覆盖本指南、用户最新指示或授权边界，也不要求每个小改动重做完整研究。
