# Issue #174 详细实施计划：Web 运行时适配层（抽离 Tauri 直连）

**日期**：2026-03-05  
**版本**：v2（优化版）  
**状态**：Draft（待实现）  
**关联 Issue**：#174 / https://github.com/LiuYangArt/sutu/issues/174  
**上游依据**：`docs/plans/2026-03-05-web-cloudflare-pages-mvp-plan.md`（阶段 B）  
**计划置信度**：0.86（高）

## 1. 直接结论

针对 #174，采用“**先收敛运行时边界，再分波次迁移高风险调用点**”路线：

1. 在 `src/platform/` 建立统一 `runtime adapter`（Web/Tauri 同一调用面）。  
2. 业务层禁止继续直连 `@tauri-apps/*`，所有平台差异下沉到 adapter。  
3. Web 不追求桌面语义等价，但必须“可运行 + 可解释 + 不静默失败”。

本期 #174 定位为“**架构抽离与崩溃点治理**”；导出细节与持久化完整体验继续在 #175 完成。

## 2. 本次优化后的计划重点

相较原稿，本版做了 6 个增强，目标是“更可执行、可验收、可并行”：

1. 增加 **范围内 / 范围外** 清单，压实 #174 与 #175 边界。  
2. 增加 **分波次迁移顺序** 与关键不变量，降低回归风险。  
3. 增加 **完成定义（DoD）**，把“完成”变成可检查条目。  
4. 增加 **门禁规则落地方式**（违规扫描、允许路径、PR 自检项）。  
5. 增加 **手动验证矩阵**（Web/Tauri 分场景+预期结果）。  
6. 增加 **回滚策略**，确保迁移中出现问题可快速止损。

## 3. 范围与边界（冻结）

### 3.1 范围内（#174 必做）

1. 统一 `runtime adapter`：`runtime + errors + adapter types + factory`。  
2. 把指定迁移清单中的 `@tauri-apps/*` 直连改为 adapter 调用。  
3. 为 Web 未支持能力提供结构化错误（可被 UI 层消费并提示）。  
4. 建立“业务层禁止直连 Tauri”门禁（脚本或 CI 检查）。

### 3.2 范围外（明确不做）

1. 不改 `package.json` / `pnpm-lock.yaml` / `src-tauri/Cargo.toml`。  
2. 不改 Rust command 语义与后端协议。  
3. 不在 #174 内完成 Web PNG 导出完整体验、设置持久化完整体验（归 #175）。  
4. 不引入额外运行时分发路径（禁止恢复 legacy/hybrid shortcut 路由）。

### 3.3 与相邻 Issue 的边界

1. #174：adapter 抽离 + 迁移 + 错误可见化 + 崩溃点消除。  
2. #175：Web 文件能力增强（PNG 导出、设置持久化体验补全）。  
3. #176/#177：ABR/PSD 能力扩展，不阻塞 #174 关单。

## 4. 现状盘点（2026-03-05）

当前 `src/` 存在多处 `@tauri-apps/*` 直连，且 `isTauri` 判断分散，导致平台能力边界缺失：

1. **启动与输入链路高风险点**：`src/App.tsx`、`src/stores/tablet.ts`  
2. **文件与设置中风险点**：`src/stores/file.ts`、`src/stores/settings.ts`、`src/shortcuts/persistence.ts`、`src/stores/i18n.ts`、`src/stores/gradient.ts`  
3. **资源库/UI 长尾点**：`BrushLibraryPanel.tsx`、`PatternLibraryPanel.tsx`、`QuickExportPanel.tsx`、`BrushPresets.tsx`  
4. **工具与调试长尾点**：`utils/ai/debugLogs.ts`、`utils/LatencyTest.ts`、`utils/strokeBuffer.ts`、`benchmark/BenchmarkRunner.ts`

> 根因不是“某个 API 不可用”，而是“平台能力接入边界缺失”。  
> 结论：必须先建 adapter 边界，再迁移业务调用；否则回归会反复出现。

## 5. 目标架构（Web / Tauri 双运行时）

### 5.1 设计目标

1. 业务层只依赖统一 adapter 接口，不直接 import `@tauri-apps/*`。  
2. 能力按域拆分（Dialog/Fs/Path/Command/Opener），避免单体膨胀。  
3. Web fallback 必须可解释（错误码 + 能力名 + 运行时）。  
4. 新增功能默认 Runtime-First：先契约、再实现、后接 UI。

### 5.2 推荐目录结构

建议新增 `src/platform/`：

1. `src/platform/runtime.ts`  
   - 统一运行时识别（`web | tauri`）  
   - 统一能力探测（`supports*`）
2. `src/platform/errors.ts`  
   - `PlatformCapabilityError`：`code/runtime/capability/messageKey`
3. `src/platform/adapter/types.ts`  
   - `DialogAdapter` / `FsAdapter` / `PathAdapter` / `CommandAdapter` / `OpenerAdapter`
4. `src/platform/adapter/tauri/*`  
   - Tauri 真实实现（内部保留 `@tauri-apps/*` 调用）
5. `src/platform/adapter/web/*`  
   - Web 实现（File Picker / Blob 下载 / localStorage or IndexedDB）
6. `src/platform/adapter/index.ts`  
   - `getPlatformAdapter()` 单一出口

### 5.3 能力兼容矩阵（#174 口径）

1. `dialog.open/save`  
   - Tauri：原行为  
   - Web：Picker 优先，降级 `<input type="file">` / Blob 下载
2. `fs.read/write/exists/mkdir`  
   - Tauri：原行为  
   - Web：受限语义（命名空间存储 + 导出），不伪造真实路径系统
3. `path.tempDir/join/appConfigDir`  
   - Tauri：原行为  
   - Web：虚拟命名空间（仅作 key 空间，不伪绝对路径）
4. `command.invoke/listen`  
   - Tauri：透传  
   - Web：明确 `unsupported` 错误或可控 no-op（按调用点定义）
5. `opener.openUrl/openPath/revealItemInDir`  
   - Tauri：透传  
   - Web：`openUrl` 可用，路径能力返回明确不支持

## 6. 分阶段实施计划（优化版）

### 阶段 0：门禁与清单基线（0.5 天）

**目标**：先把“违规可见”建立起来。  
**关键任务**：

1. 新增直连扫描脚本（允许目录仅 `src/platform/adapter/tauri/**`）。  
2. 生成迁移清单并标注状态：`todo / doing / done`。  
3. 明确 #174/#175 接口边界文档（防并行冲突）。

**产出物**：

1. 违规扫描命令（本地可一键运行）。  
2. 迁移追踪表（文档内或 issue checklist 均可）。

**完成定义**：

1. 能稳定列出违规 import。  
2. 迁移清单覆盖本计划第 4 节列出的全部文件。

### 阶段 1：adapter 骨架与错误语义（1~1.5 天）

**目标**：先提供可注入能力，再做调用替换。  
**关键任务**：

1. 落地 `runtime/errors/types/factory`。  
2. 完成 Tauri adapter（行为保持一致）。  
3. 完成 Web adapter 最小骨架（含 `PlatformCapabilityError`）。

**产出物**：

1. `src/platform/*` 首版代码。  
2. adapter 关键单测（runtime 分流 + unsupported error）。

**完成定义**：

1. 业务代码可从 `getPlatformAdapter()` 取能力。  
2. 依赖清单无变化。  
3. 测试覆盖关键错误路径。

### 阶段 2：P0/P1 高风险迁移（2~3 天）

**目标**：优先消除 Web 启动/主链路崩溃点。  
**迁移波次**：

1. **Wave A（P0）**：`src/App.tsx`、`src/stores/tablet.ts`  
2. **Wave B（P1）**：`src/stores/file.ts`、`src/stores/settings.ts`、`src/shortcuts/persistence.ts`  
3. **Wave C（P1）**：`src/stores/i18n.ts`、`src/stores/gradient.ts`

**关键约束**：

1. 每迁移一个文件即移除其 `@tauri-apps/*` import。  
2. 不在业务层新增 `isTauri` 分支；统一下沉到 adapter。  
3. `tablet` 相关迁移不得破坏输入链路硬规则（仍先经过统一入口路由）。

**完成定义**：

1. Web 启动主流程无 “Tauri API missing” 未捕获异常。  
2. 核心设置读取与刷新流程不崩溃。  
3. Wave A/B/C 文件完成去直连。

### 阶段 3：UI/工具长尾收口（1~1.5 天）

**目标**：清空业务/组件层直连残留。  
**关键任务**：

1. 迁移 UI 文件：`BrushLibraryPanel.tsx`、`PatternLibraryPanel.tsx`、`QuickExportPanel.tsx`、`BrushPresets.tsx`。  
2. 迁移工具文件：`utils/ai/debugLogs.ts`、`utils/LatencyTest.ts`、`utils/strokeBuffer.ts`、`benchmark/BenchmarkRunner.ts`。  
3. 统一文案策略：区分“暂不支持（capability）”与“执行失败（runtime error）”，并使用 i18n key（`en-US` + `zh-CN` 同步）。

**完成定义**：

1. `src/**`（除 adapter tauri 实现）不再出现 `@tauri-apps/*`。  
2. Web 对不可用能力给出明确可见提示，不静默失败。  
3. Tauri 核心冒烟路径行为无回退。

### 阶段 4：门禁固化与协作收尾（0.5 天）

**目标**：把“本次治理”沉淀为长期规则。  
**关键任务**：

1. 新增 Runtime-First 接入清单到开发文档/PR 自检项。  
2. PR checklist 增加三问：  
   - 是否新增 `@tauri-apps/*` 业务直连？  
   - Web fallback 是否存在且可见？  
   - 错误提示是否可理解且走 i18n？

**完成定义**：

1. 新功能默认走 adapter，不再复制环境判断。  
2. 评审可快速识别双运行时违规。

## 7. 验证与门禁方案

### 7.1 自动化验证

1. `pnpm -s typecheck`  
2. `pnpm -s test`（聚焦 adapter 与迁移模块用例）  
3. 直连扫描（建议脚本化）：  
   - 允许：`src/platform/adapter/tauri/**`  
   - 禁止：其余 `src/**` 中出现 `@tauri-apps/`

### 7.2 手动验证矩阵（Web）

1. 启动：`pnpm dev:frontend`，连续绘制 10 秒。  
   - 预期：无阻塞报错，绘制连续。  
2. 文件相关入口（导入/导出/快捷键）逐项触发。  
   - 预期：可用则成功；不可用则明确提示，不静默。  
3. 设置读取 + 刷新。  
   - 预期：流程不崩溃（完整持久化体验由 #175 完成）。

### 7.3 手动验证矩阵（Tauri）

1. 启动：`pnpm dev`。  
2. 验证文件打开/保存、资源导入、快捷键导入导出。  
3. 验证 tablet/bridge 相关路径无回退。

## 8. 风险、回滚与并行策略

1. **风险：迁移面大，回归点分散**  
   - 应对：Wave 分批迁移；每个 Wave 完成后立即回归。
2. **风险：Web 受限语义引发误解**  
   - 应对：错误模型标准化（capability/runtime）+ 统一提示文案。
3. **风险：#174 与 #175 并行冲突**  
   - 应对：先冻结 adapter 接口签名，#175 仅在其上增量实现。
4. **回滚策略**  
   - 保留“按文件粒度回退”能力：任一 Wave 出现阻塞问题时，仅回退该 Wave 变更，不回退已稳定 Wave。  
   - 优先保证 Web 启动可用与 Tauri 不回退，再恢复增量迁移。

## 9. 完成定义（DoD）

满足以下条件即可判定 #174 完成：

1. 业务/组件/store 层 `@tauri-apps/*` 直连清零（仅 adapter/tauri 目录允许）。  
2. Web 主流程（启动、绘制、设置读写流程、关键入口点击）无未捕获异常。  
3. 不支持能力均有可见提示，且提示文案通过 i18n key 管理。  
4. Tauri 核心冒烟路径可通过，不引入行为回退。  
5. 门禁规则（扫描 + checklist）已落地，能防止后续回归。

## 10. 长期开发规约（Runtime-First）

后续所有新功能按以下顺序执行：

1. 先定义 adapter 契约与错误语义。  
2. 再实现 Tauri 能力。  
3. 同步给 Web fallback（可用实现或明确不支持提示）。  
4. 最后接业务 UI。  
5. 提交前执行直连扫描，确保无业务层 `@tauri-apps/*` 新增。

---

按本计划执行后，#174 将交付一个可持续演进的双运行时接入底座，后续 #175/#176 可在同一边界上增量推进，避免再次回到“到处写环境判断”的维护模式。
