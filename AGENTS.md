# Sutu 项目指南

Sutu（速涂）是轻量化数字绘画软件，当前以 Windows 为主，兼容 macOS，计划支持 iPad。

- 前端：React 18 + TypeScript + Vite
- 桌面后端：Tauri 2.x + Rust
- 状态管理：Zustand + Immer
- 图标：`lucide-react`
- 性能目标：Wacom 数位板输入延迟 `< 12ms`
- 版本号唯一来源：`package.json`

仓库：[主 repo](https://github.com/LiuYangArt/sutu) · [发布 repo](https://github.com/LiuYangArt/sutu-releases) · [Blender Bridge](https://github.com/LiuYangArt/sutu-blender-bridge)

## 常用命令

```bash
pnpm dev                 # 前后端开发模式
pnpm build               # 生产构建
pnpm check:all           # 类型、lint、测试
pnpm verify:quick        # 类型与快速边界检查
pnpm verify:standard     # PR 前端完整验证
pnpm verify:strict       # 合并前完整验证（不要再重复 standard/check:all）
pnpm format              # 格式化
pnpm benchmark:workspace # .sutu 持久化 benchmark
pnpm rust:cache:prune    # target/debug 超过 8 GB 时整体清理（pnpm dev 会自动执行）
pnpm rust:cache:clean    # 立即清理 target/debug（依赖由本机 sccache 恢复，如已配置）
dev/publish_release.bat  # 版本发布助手
dev/dev.bat deploy-web   # 部署当前分支 Web preview
dev/dev.bat cleanup-web-preview # 清理当前分支 preview
```

## 工作边界与完成标准

- 回答、分析、评审、诊断和方案请求：读取相关材料并报告结论，不进入实现。
- 实现、修复和构建请求：完成范围内的本地修改及非破坏性验证，无需为常规步骤重复确认。
- 可直接读取文件和日志、编辑范围内代码、运行非破坏性检查；外部写入、破坏性操作、付费操作或明显扩大范围前必须确认。
- 修改前先检索并复用现有模式。独立读取可并行；后续动作依赖前序结果时保持顺序。
- 完成意味着：用户目标已满足，最小必要验证已通过，行为变化和风险已说明。无法验证时说明原因、替代证据与下一步。
- 同一次交付只运行需要的最高验证层级；Strict 后不再重复 Standard 或 `check:all`。
- 达到完成标准后停止，不为顺手重构、补充示例或改善措辞扩大范围。
- 开发时拉起的测试进程，验证结束后必须关闭清理。

## 架构与数据流

- `src-tauri/`：Rust 后端、平台原生输入和 Tauri IPC。
- `src/`：React UI、状态管理、输入归一化和笔刷逻辑。
- `src/gpu/`：WebGPU 绘画与合成主链路。
- 实时笔刷采用 GPU-first：绘画阶段默认不做 GPU→CPU readback；CPU 仅用于不支持 WebGPU 时的 fallback 和一致性校验；导出或截图时才显式 readback。
- 输入数据流：原生输入/PointerEvent → IPC → `UnifiedSessionRouterV3 + IngressGateStateV3` → 前端笔刷引擎 → WebGPU Stroke Buffer → 显示合成。

详细设计见 `docs/architecture.md` 和 `docs/done/2026-02-05-gpu-first-brush-design.md`。

### 输入链路不变量

1. `wintab/macnative/pointerevent` 必须先进入 `UnifiedSessionRouterV3 + Gate`，再进入笔刷链。
2. 后端或旁路不得直接写绘制主队列；`pendingPointsRef/inputQueueRef` 仅允许入口/处理器白名单模块访问。
3. `native_pump` 仅用于 debug 兜底，不得成为默认主消费路径。
4. 输入链路改动必须提供入口回归测试结果。

## 代码规范

- 代码、注释、标识符和提交信息使用英文；讨论和文档使用中文。
- React 组件使用 PascalCase，工具函数使用 camelCase，Rust 模块使用 snake_case。
- TypeScript 使用严格模式和 `@/*` 路径别名，禁止 `any`。
- 图标统一使用 `lucide-react`；工具栏默认 `size={18}`，行内图标可更小。
- Rust 使用 `tracing`，不用 `println!`；Tauri 命令返回 `Result<T, String>`；`unwrap_used` 和 `expect_used` 为 Clippy 警告。
- 开发阶段默认 let it crash：除非产品边界要求恢复，`catch` 应补充上下文后 rethrow，不得吞异常或 silent fallback。

### Rust 跨平台

- 平台专属 `use/const/fn/struct/impl` 与使用点保持同层 `#[cfg(...)]`，不得声明跨平台、使用单平台。
- 仅被单平台主代码和单测共用的工具使用 `#[cfg(any(target_os = "<os>", test))]`。
- 修改 `src-tauri/src/input/` 后至少运行 `cargo check --manifest-path src-tauri/Cargo.toml --lib`；合并前 Windows 与 macOS Rust lint 均须通过。

### Desktop 与 iPad

- 新功能共享优先：先定义或扩展 core contract，再实现桌面或 iPad 适配层。
- ABR/PAT/PSD/ORA、资源模型和项目序列化逻辑优先放在 `src-tauri/src/core/*` 或对应共享 crate。
- 平台 API 仅存在于适配层；不得在共享层引入 Tauri、React、WebGPU、Swift 或 Metal API。
- 共享数据结构变更须补充跨端一致性测试，至少覆盖 path-vs-bytes 或 roundtrip 之一。

### i18n

- 用户可见文案必须使用 i18n key，不得在业务代码中新增硬编码文案。
- 资源位于 `src/locales/`，文件名使用 BCP-47；新增 key 必须同步加入 `en-US.json` 与 `zh-CN.json`。
- schema 为 `meta.code/displayName/nativeName` 加扁平 `messages`；回退链为 `current locale -> en-US -> key`。
- 默认语言为 `en-US`，持久化字段为 `general.language`。
- 公共文案用 `common.*`，组件文案用 `componentName.section.item`，不得用句子作为 key。
- 验证切换语言后无 key 泄漏，缺失 key 符合回退链。

### 统一快捷键

- 快捷键必须通过 `src/commands/registry.ts`、`src/commands/runtime.ts` 和 `src/shortcuts/store.ts` 的 unified 路径实现；不得新增或恢复 `legacy/hybrid`。
- 先注册 command（含 `id/titleKey/category/contexts/defaultBindings`），再接入 UI。
- 菜单、面板和 tooltip 通过 `useShortcutLabel(commandId, fallback)` 显示快捷键，不得硬编码组合键。
- 用户可改键命令设置 `visibility: "user"`，并在 Shortcut Keys 页可见。
- 不得新增长期并行的 `window.addEventListener('keydown', ...)` 分发路径。
- 详细规范见 `docs/standards/unified-shortcuts.md`。

### 文件规模与模块设计

- 行数是设计审查信号，不是质量指标；优先保证职责内聚、接口小而稳定、修改具有 locality，不为卡行数机械拆分。
- 生产源码超过 500 行时检查职责、隐式耦合、测试面和可提取 seam；超过 1000 行必须记录设计审查结论；超过 1500 行默认拆分，例外须说明拆分为何风险更高。
- 测试、生成代码、fixture、快照、迁移和数据文件不适用硬阈值，但不得借此规避设计审查。

## Git 协作

- 默认在当前分支进行本地修改。只有用户明确要求推送时，才推送用户指定分支。
- 未经用户明确要求，不得创建本地或远端备份分支、临时分支或 `codex/*` 分支，也不得自行改推其他分支。
- 推送失败时报告原因和当前 Git 状态，等待用户指定处理方式；不得创建备用远端分支“兜底”。

## 计划要求

- 计划应包括目标、涉及文件或资源、数据流或状态变化、验证、失败处理，以及实质影响实现的开放问题。
- 先检索并缩小范围以提高置信度；仍有关键不确定性时明确说明。不得引用 `deprecated/` 下的内容。

## Skill 路由

- UI 改动：修改前读取 `docs/ui-guidelines.md`。
- 代码验证：改动涉及 `src/**`、`src-tauri/**`、`scripts/**` 或 `.github/workflows/**` 时，执行 `code-change-verification`。纯 `docs/**` 改动可做快速验证或跳过重型检查，并说明原因。
- 输入链路异常：涉及原生输入与 PointerEvent 的丢笔、连笔、偏移或行为不一致时，先执行 `wintab-trace-triage` 取证，再修改代码。
- Web preview：部署或更新使用 `web-preview-deploy`；清理使用 `web-preview-cleanup`。
- 高优缺陷批处理：批处理 `priority:p0/p1` 或 `severity:P0/P1` issue 且每个 issue 一个 PR 时，使用 `p0p1-nightly-autofix`。
- iPad 真机：涉及 `apps/ipad-native` 部署、Apple Pencil、Metal、签名、信任或 DDI 时，使用 `.agents/skills/ipad-device-deploy/SKILL.md`，优先运行其 `scripts/deploy_sutupad.sh`。
- HeavyPaint 笔刷逆向：分析 HeavyPaint 笔刷/工具实现、颜色抖动算法或移植其笔刷技术时，使用 `heavypaint-brush-analysis`；已完成样例见 `docs/research/` 下两篇 heavypaint 分析文档。
- Rebelle 水彩逆向：分析 Rebelle 网页原型的水彩扩散、湿干颜料、混色、纸张、Blow/Tilt/DropEngine，或评估其技术如何用于 Sutu 时，使用 `rebelle-watercolor-analysis`；权威样例为 `docs/research/2026-08-19-rebelle-web-watercolor-technical-analysis.md`。
- deploy、cleanup、autofix、triage 等 workflow skill 的结果契约包含 `status`、`summary`、`next_action`，适用时包含 `retry_command`；变更契约时同步更新 skill 文档和脚本说明。

## 文档入口

- UI：`docs/ui-guidelines.md`
- 架构：`docs/architecture.md`
- 测试：`docs/testing-strategy.md`
- 开发环境：`docs/development-setup.md`
- 快捷键：`docs/standards/unified-shortcuts.md`
- Web 部署：`docs/development/cloudflare-pages-web-deploy-runbook.md`
- GPU 笔刷归档：`docs/done/2026-02-05-gpu-first-brush-design.md`
- 排障经验：`docs/postmortem/`
- 参考源码：`F:\CodeProjects\krita\`、`F:\CodeProjects\sutu_blender_bridge\`
