---
name: project-goals
description: Sutu 项目目标、里程碑与停止标准。在选择下一步、定义验收、决定是否继续优化、报告重构进度或判断是否可交付时使用。
---

# Sutu 项目目标

项目是 Windows 优先的轻量绘画软件，兼顾 macOS；当前 `v2/native-slint` 是独立原生重写。以下为验收合同，不是已通过的声明；旧宿主和 iPad 分支按各自规范处理。先读 AGENTS.md，核对最新 GitHub/本机证据和用户决定；分支进度以 `docs/plans/v2-architecture/native-slint-implementation.md` 为准。

| 目标 | 达标判据与取证 |
|---|---|
| 可信绘画体验 | Wacom 输入延迟目标 <12ms；真实压感/倾角、快速连续笔触、工具切换和可见 Present/笔感待实体设备验收。分别报告采样→发布、发布→呈现、真实端到端；不拿隐藏窗口或 GPU 提交时间代替真实延迟。 |
| 原生架构与轻量性 | Rust + Slint；新运行时不依赖 Tauri/Electron/WebView，绘画 owner 不被 UI 重建打断。根 workspace、共享 target、核心默认依赖隔离；`node scripts/v2/native-build-audit.mjs --panel` 不改预算逃避失败，记录真实开销/体积。 |
| 文档正确性与兼容 | 同输入/根下对照可观察像素、选区、图层、撤销重做；保存→关闭→重开，源文件保留、失败不能提前承诺成功。旧格式能力逐项明确；严格对照按既有 fixture/gate 阈值，不自行放宽。 |
| 可使用的工具与 UI | 优先已有主要绘画工作流的纵向完整路径，复用已确认算法和 UI 库。真实组件交互/Ctrl、Alt、Shift、Esc、焦点、捕获、DPI 等检查；不得把 HTML/离屏展厅当成完整产品。 |
| 可交付且可维护 | 相关 Rust workspace test、strict Clippy、可选 feature 验证、独立 Slint、`pnpm verify:standard`（按 AGENTS.md 范围）、Windows/macOS CI 与 build audit；资料和提交存 GitHub，失败/跳过/未测如实分开。最终人工验收仅列自动无法证明的项目。 |

**范围和停止线：** 原生分支的优先级是证明核心绘画工具→可用界面→文档完整工作流→实体笔与 Present，而不是无止境抠一个局部指标。每个小阶段先明确可观察的完成标准；已有证据满足即归档并推进下一项。只有可复现错误、超预算或缺产品路径才延续同一项。不要为了多跑几轮指标、追求任意满分或加未承诺功能卡住整体。

当前不把旧 Tauri/Electron 候选合回主线；Artboard、AI、Skybox、checkpoint 插件化、色盘方案、颜料混合、其他单独 issue 按用户批准的范围进行，不自动扩张。仍不支持的能力明确标注，目标值未知时先测基线/提出待确认阈值，不编造数字，也不擅自降标。
