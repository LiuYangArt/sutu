**Sutu** Sutu（速涂）是一款轻量化绘图软件，专注于流畅的数字绘画体验。当前目标平台为 Windows ，mac 部分功能已完成，但是缺少apple开发者权限，无法正式发布，未来计划兼容 iPad。
这是一个纯AI vibe-coding项目，所有开发方案以ai native优先。

| 技术栈   | 说明                         |
| -------- | ---------------------------- |
| 前端     | React 18 + TypeScript + Vite |
| 后端     | Tauri 2.x + Rust             |
| 状态管理 | Zustand + Immer              |
| 图标     | lucide-react                 |

**目标**: Wacom 数位板输入延迟 < 12ms

主repo： https://github.com/LiuYangArt/sutu
发布repo： https://github.com/LiuYangArt/sutu-releases
blender-bridge： https://github.com/LiuYangArt/sutu-blender-bridge

## 笔刷系统

- 当前采用 **GPU-First** 架构：实时绘画链路以 WebGPU 为主，默认不走 GPU→CPU readback。CPU 路径仅用于 fallback（设备不支持 WebGPU）和一致性校验，不再作为实时主链路。笔刷系统目标是对齐 Photoshop 的手感与视觉结果。
- 当前阶段进度与约束以 `docs/design/done/2026-02-05-gpu-first-brush-design.md`（GPU-first 改造归档）为准。

## 常用命令

```bash
# 开发
pnpm dev              # 启动开发服务器（前后端热重载）
pnpm build            # 生产构建

# 检查
pnpm check:all        # 全量检查（类型 + lint + 测试）
pnpm format           # 格式化代码
pnpm benchmark:workspace # 跑 .sutu Phase 2.5 持久化 benchmark

# 发布
dev/publish_release.bat  # 版本发布助手

# Web (Cloudflare Pages)
dev/create_pages_project.bat   # 初始化/幂等创建 Pages 项目
dev/dev.bat deploy-web         # 发布 Web（默认当前 git 分支 preview）
dev/dev.bat cleanup-web-preview # 清理分支 preview 部署
```

## 工作边界与完成标准

- 回答、分析、评审、诊断和方案请求：读取相关材料并报告结论，不进入实现。
- 实现、修复和构建请求：完成范围内的本地修改及非破坏性验证，无需为常规步骤重复确认。
- 外部写入、破坏性操作、付费操作或明显扩大范围前，必须取得用户确认。
- 开始修改前先定位并复用现有模式；多项读取彼此独立时可并行，后续动作依赖前序结果时保持顺序。
- 完成意味着：用户目标已满足；最小必要验证已通过；没有未说明的行为变化或范围扩张。无法验证时，说明原因、替代证据与下一步。
- 达到完成标准后停止；不为顺手优化、补充示例或改善措辞扩大任务。

## 架构

```
┌─────────────────────────────────────────────────────┐
│                    Tauri 应用                        │
├─────────────────────────────────────────────────────┤
│  Rust 后端 (src-tauri/)                             │
│  ├── input/     → 数位板输入（WinTab/MacNative/PointerEvent） │
│  ├── brush/     → [Reserved] 纯数值计算备用          │
│  └── commands.rs→ Tauri IPC 命令                    │
├─────────────────────────────────────────────────────┤
│  前端 (src/)                         IPC ↑↓         │
│  ├── components/→ React UI 组件                     │
│  │   ├── Canvas/    → 画布核心 (拆分为多个 hooks)    │
│  │   ├── Toolbar/   → 工具栏 (按工具动态切换)       │
│  │   └── ...                                        │
│  ├── gpu/       → WebGPU 绘画/合成主链路             │
│  └── utils/     → TypeScript 工具与 fallback 逻辑    │
└─────────────────────────────────────────────────────┘
```

### 数据流: 笔触输入 → 画布渲染

1. **平台原生后端/PointerEvent** 捕获原始输入 (Rust)
2. **IPC** 传输至前端
3. **Unified Ingress Router + Gate**（TS）归一化输入会话（`UnifiedSessionRouterV3` + `IngressGateStateV3`）
4. **Frontend Brush Engine** (TS): 插值、抖动、生成 Dabs
5. **Renderer** (WebGPU): 实时写入 Stroke Buffer 并合成到显示层（绘画阶段不做 readback）
6. **Export/Snapshot**: 仅在导出/截图时执行显式 readback

### 输入链路不变量（硬规则）

1. `wintab/macnative/pointerevent` 必须先进入统一入口（`UnifiedSessionRouterV3 + Gate`），再进入笔刷链。
2. 禁止后端或任意旁路直接写绘制主队列，`pendingPointsRef/inputQueueRef` 仅允许入口/处理器白名单模块访问。
3. `native_pump` 仅允许 debug 兜底，不可作为默认主消费路径。
4. PR 必须附带入口链路回归测试结果（见 CI 必跑集合）。

## 代码规范

### 语言约定

- **代码/注释/标识符/提交信息**: 英文
- **讨论/文档**: 中文

### 文件命名

| 类型       | 规则       | 示例              |
| ---------- | ---------- | ----------------- |
| React 组件 | PascalCase | `LayerPanel.tsx`  |
| 工具函数   | camelCase  | `colorUtils.ts`   |
| Rust 模块  | snake_case | `brush_engine.rs` |

### TypeScript

- 路径别名: `@/*` → `./src/*`
- 严格模式，禁止 `any`
- 图标: `lucide-react`（工具栏 size={18}，行内更小）

### Rust

- Clippy: `unwrap_used` 和 `expect_used` 为警告
- 日志: 使用 `tracing`，不用 `println!`
- 错误: Tauri 命令返回 `Result<T, String>`

### Rust 跨平台约束

- 平台专属符号（`use`、`const`、`fn`、`struct`、`impl`）必须与其使用点保持同层 `#[cfg(...)]`，禁止“声明跨平台、使用单平台”。
- 仅被单平台主代码和单测共用的工具函数，使用 `#[cfg(any(target_os = \"<os>\", test))]`，避免本地开发平台出现 `dead_code/unused`。
- 修改 `src-tauri/src/input/` 后，至少执行一次 `cargo check --manifest-path src-tauri/Cargo.toml --lib`；PR 以 Windows + macOS 的 Rust lint 全绿为合并前提。

### 多平台开发约束（Desktop + iPad）

- 新 feature 默认按“共享优先”落地：先定义/扩展 `core contract`，再做桌面或 iPad 适配层。
- 涉及 ABR/PAT/PSD/ORA、资源模型、项目序列化的逻辑，优先放入 `src-tauri/src/core/*`（或后续对应 crates），避免写进单端壳层。
- 平台专属实现必须放在适配层：桌面（Tauri/React/WebGPU）与 iPad（Swift/Metal）分层隔离，禁止在共享层引入平台 API。
- 新增或修改共享数据结构时，需要同步补充跨端一致性测试（至少 path-vs-bytes 或 roundtrip 之一）。
- 新增 UI 文案默认使用 i18n key，不在业务代码中新增硬编码文案（调试日志除外）。

### i18n 执行规范

- 语言资源目录固定为 `src/locales/`，文件命名使用 BCP-47（如 `en-US.json`、`zh-CN.json`）。
- 语言文件 schema 固定为：
  - `meta.code`、`meta.displayName`、`meta.nativeName`
  - `messages`（扁平 key-value，key 采用 `feature.module.item`）。
- 运行时回退链路固定为：`current locale -> en-US -> key`。
- 新增功能若出现用户可见文案，必须同时补齐 `en-US` 与 `zh-CN` 的 key，不允许只加单语。
- 默认语言固定为 `en-US`，settings 持久化字段为 `general.language`。
- key 命名要求：
  - 公共按钮与状态使用 `common.*`
  - 组件内文案按 `componentName.section.item`
  - 禁止将句子本身作为 key。
- Code Review 清单（i18n）：
  - 本次改动文件无新增硬编码 UI 文案
  - 新 key 在 `en-US/zh-CN` 同步存在
  - 可见文案切换后无 key 泄漏（直接显示 key）
  - 缺失 key 行为符合回退链路

### 统一快捷键系统约束（M6.6+）

- 快捷键能力必须基于统一命令系统：`src/commands/registry.ts` + `src/commands/runtime.ts` + `src/shortcuts/store.ts`。
- 禁止新增或恢复 `legacy/hybrid` 路由模式；当前仅允许 unified 路径。
- 新增快捷键功能时，必须先注册 command（含 `id/titleKey/category/contexts/defaultBindings`），再接入 UI。
- 菜单项/面板项/tooltip 的快捷键显示，必须通过 `useShortcutLabel(commandId, fallback)` 获取，禁止硬编码组合键字符串。
- 命令可编辑性必须保持一致：需要用户可改键的命令，`visibility` 设为 `user`，并在 Shortcut Keys 页可见。
- 任意旁路 `window.addEventListener('keydown', ...)` 仅可用于统一运行时初始化前的临时兜底，且必须在 unified 初始化后让位；禁止新增长期并行监听分发路径。
- 详细规范见：`docs/standards/unified-shortcuts.md`。

### 文件规模与模块设计

- 行数是设计审查信号，不是模块质量指标；优先保证职责内聚、Interface 小而稳定、修改具有 Locality，禁止为卡行数机械切成浅模块或匿名 util。
- 生产源码超过 500 行时，应检查职责数量、隐式耦合、测试面和可提取的 seam；若继续增长，新逻辑优先落入职责明确的模块。
- 生产源码超过 1000 行时，必须进行设计审查：优先拆分；若保持单文件，应在 PR/任务说明中记录其单一职责、保持内聚的理由、风险与后续治理条件。
- 生产源码超过 1500 行时，默认必须拆分；仅当拆分会扩大 Interface、破坏 Locality 或引入更高风险时允许例外，并明确记录依据。
- 测试、生成代码、fixture、快照、迁移和数据文件不适用上述硬阈值，但仍应按场景与可维护性组织；不得通过移动到豁免类别规避审查。
- 文件规模检查宜作为 warning/report；合并是否阻断以模块职责、接口复杂度、验证成本和审查结论为准，而非仅凭行数。

## 关键数据结构

**Rust** (`src-tauri/src/`):

- `RawInputPoint` - 原始输入（坐标、压感、倾斜、时间戳）

**Frontend** (`src/`):

- `DabParams` - 笔刷印章参数 (x, y, size, flow, etc.)
- `BrushRenderConfig` - 渲染配置
- `GPUStrokeAccumulator` - GPU 笔划累积缓冲（active scratch）
- `GpuLayerStore` - 图层 tile 纹理存储
- `TileResidencyManager` - tile 常驻/LRU 预算管理
- `GpuStrokeCommitCoordinator` - 笔触提交与历史回写协调
- `GpuStrokeHistoryStore` - GPU 脏 tile 历史快照
- `exportReadback` - 导出/截图 readback 路径

**State Management** (`src/stores/`):

- `useDocumentStore` - 文档状态、图层管理
- `useToolStore` - 当前工具、笔刷设置、颜色

### 持久化设置：

- Windows: `C:\Users\<用户名>\AppData\Roaming\com.sutu\settings.json`
- macOS: `~/Library/Application Support/com.sutu/settings.json`

## 相关文档

- **UI 规范**: [ui-guidelines.md](/docs/ui-guidelines.md)
- **架构设计**: [architecture.md](/docs/architecture.md)
- **测试策略**: [testing-strategy.md](/docs/testing-strategy.md)
- **快捷键规范**: [unified-shortcuts.md](/docs/standards/unified-shortcuts.md)
- **开发环境搭建**: [development-setup.md](/docs/development-setup.md)
- **Web 部署运行手册**: [cloudflare-pages-web-deploy-runbook.md](/docs/development/cloudflare-pages-web-deploy-runbook.md)
- **任务列表**: [development-roadmap.md](/docs/todo/development-roadmap.md)
- **GPU 画笔系统归档**: [2026-02-05-gpu-first-brush-design.md](/docs/design/done/2026-02-05-gpu-first-brush-design.md)
- **项目灵感**: [project_idea.md](file:///f:/CodeProjects/PaintBoard/docs/project_idea.md)
- **DEBUG经验**: @docs/postmortem/
- **参考项目源码**: F:\CodeProjects\krita\ F:\CodeProjects\sutu_blender_bridge

## 版本管理

版本号唯一来源: `package.json`

## Git 协作补充约束

- 除非用户**明确要求**，禁止创建本地或远端备份分支、临时分支、`codex/*` 分支。
- 除非用户**明确要求**，禁止将改动推送到非主线分支，默认直接在当前主线分支工作。
- 若主线推送失败，必须先说明原因与当前 Git 状态，再按用户指定方式处理；禁止自行改推其他分支作为“兜底”。
- 禁止为了“防丢”擅自创建或保留额外远端分支；若确需创建，必须先得到用户明确确认。

## 计划

- 计划应明确目标、涉及文件或资源、数据流或状态变化、验证、失败处理，以及会实质影响实现的开放问题。
- 先通过检索和缩小范围提高计划置信度；仍有关键不确定性时明确说明，不得引用 `deprecated/` 下的内容。

## Skill 路由（强制）

- UI 改动：修改前读取 `docs/ui-guidelines.md`。
- 代码验证：改动涉及 `src/**`、`src-tauri/**`、`scripts/**` 或 `.github/workflows/**` 时，执行 `code-change-verification`。纯 `docs/**` 改动可只做快速验证或跳过重型检查，并说明原因。
- 输入链路取证：目标涉及原生输入与 PointerEvent 的笔触一致性异常（如丢笔、连笔、偏移、WinTab/MacNative 与 PointerEvent 不一致）时，先执行 `wintab-trace-triage` 取证，再修改代码。
- Web 预览：部署或更新预览使用 `web-preview-deploy`；清理预览使用 `web-preview-cleanup`，通过 skill 规定的脚本入口执行。
- 高优缺陷批处理：目标是批处理 `priority:p0/p1` 或 `severity:P0/P1` issue，并要求每个 issue 一个 PR 时，使用 `p0p1-nightly-autofix`。
- iPad 真机：涉及 `apps/ipad-native` 真机部署、Apple Pencil 手感验证、Metal 画布调试、签名、信任或 DDI 时，使用 `.agents/skills/ipad-device-deploy/SKILL.md`；优先运行其 `scripts/deploy_sutupad.sh`，不临时重写部署流程。
- deploy、cleanup、autofix、triage 等 workflow skill 的结果包含 `status`、`summary`、`next_action`，适用时包含 `retry_command`。变更该契约时同步更新 skill 文档和脚本说明。
