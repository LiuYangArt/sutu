# 2026-04-21 Web-First Desktop Runtime Refactor Plan (No Fallback)

## 背景与问题陈述

当前桌面版的 Artboard + Canvas 编辑链路存在“预览更新但内容丢失、快速返回后重进读到旧状态、进入/退出时序竞态”等基础可靠性问题。

这些问题不是单点 bug，而是架构层面的“多份真相 + 双套语义”导致：

- 运行时存在多份权威来源：`useDocumentStore`(live doc)、`currentBoard`、`managedSnapshots`、`canvasProjectDataCache`、`previewUrls/persistedPreviewDataUrls`、`.sutu` 文件、以及 return commit / dirty tile 状态。
- 桌面版的进入/退出逻辑把“持久化实现细节”反向注入到“运行时状态机”中：返回 Artboard 会触发 snapshot 生成、回写、再异步落盘；重进可能重新 mount snapshot 覆盖 live doc。
- Web 运行时语义更简单：live document 作为唯一真相，持久化只是副作用（写入 IndexedDB），因此可靠性更好。

结论：继续在当前桌面专用状态机上补丁叠补丁，会持续遇到时序一致性问题。需要一次性的 **Web-first runtime 语义统一** 重构。

## 核心目标（强约束）

1. **桌面与 Web 共用同一套前端 Runtime 语义**
   - 禁止以 `runtime === 'tauri'` 为条件分叉运行时逻辑（允许仅在 IO/系统能力层分叉）。

2. **单一真相（Single Source of Truth）**
   - `useDocumentStore` 的 live document 是唯一权威。
   - Artboard 只是布局/导航/列表视图，不再作为“canvas 内容快照”的权威来源。

3. **Desktop 运行时直接使用 Web 存储模型**
   - 桌面运行时持久化统一走 `IndexedDB`（web-managed），与 Web 完全一致。
   - `.sutu` 只用于 **显式 Import/Export**（用户操作），不参与后台 autosave。

4. **不考虑现有方案 fallback**
   - 新主链路不保留 return-commit / dirty-tile / .sutu session 等旧语义作为可回退路径。

## 非目标（明确不做）

- 不做 `.sutu` 自动后台保存（也不做 dirty-tile return commit 优化）。
- 不做旧 `.sutu` session / checkpoint 机制与新 runtime 的兼容回退。
- 不追求“先修小 bug 再慢慢改”，本方案以“语义切换”作为主线。

## 关键决策（已确认）

- Desktop runtime 使用 IndexedDB 作为 workspace 的 durable store。
- `.sutu` Rust 持久化能力保留，但仅提供 Import/Export（显式）。

## 新架构概览

### 分层原则

- **Runtime Layer（共享）**：状态机、导航、编辑、持久化队列语义。
- **Repo Layer（共享接口，不同实现）**：数据读写接口。
- **Platform Adapter（web/tauri 分叉）**：文件对话框、文件 IO、系统能力、tablet input。
- **Format Layer（桌面专用能力）**：`.sutu` / ORA / PSD 的导入导出。

### 新的模块边界（建议目录）

- `src/workspace/repo/`：`WorkspaceRepo` 接口 + `idb` 实现（web/tauri 共用）。
- `src/workspace/runtime/`：persist queue、preview 生成、board/canvas 导航语义。
- `src/workspace/importExport/`：`.sutu` Import/Export（调用 Rust）。

### 运行时数据模型（收敛）

- Board：只保存布局/选择/视口等 metadata。
- Canvas：只保存 project data（layers、尺寸、dpi、必要的预览/缩略图）。
- Preview：由 live doc 导出后写入 repo，不再由“返回 commit”驱动。

## 关键链路（新语义）

### 进入 Canvas

- `repo.loadCanvas(canvasId)` -> `mountProjectShellIntoDocument(project)` -> background hydrate（如需要）。
- 进入后立即开始 `persistQueue`（防抖/合并），把 live doc 变更写回 repo。

### 返回 Artboard

- 只做 UI mode 切换，不生成/回写 snapshot，不触发 return commit。
- Preview 由持久化管线异步更新（和 web 一致）。

### 快速返回后立刻重进

- 不允许任何“重新 mount 旧 snapshot 覆盖 live doc”的路径。
- 若 live doc 仍在（warm mounted），优先复用现有 doc；否则从 repo 载入。

### Import / Export `.sutu`

- Import：`.sutu` -> 解析 -> 写入 repo（IDB）-> 作为当前 workspace 打开。
- Export：从 repo 读取 board/canvas -> Rust 写出 `.sutu` 文件。

## 分阶段实施（按 PR 拆分，主链路不留 fallback）

### Phase 0：准备与“立法”

- 定义 `WorkspaceRepo` interface（board/canvas CRUD、recent session）。
- 引入 `idb repo` 实现（直接复用现有 web-managed persistence 的模式）。
- 代码约束：业务不得直接调用 `saveDesktopBoardRuntime/loadDesktopBoardRuntime/save_sutu_board`。

验收：
- web/tauri 都能创建 workspace、创建 canvas、刷新后恢复。

### Phase 1：桌面运行时切换到 IDB（Web-first storage）

- tauri runtime 下强制走 idb repo。
- 逐步移除 `storageKind: 'desktop-file'` 参与运行时分支。

验收：
- 桌面启动、重启恢复、普通编辑全程不触碰 `.sutu` 自动保存。

### Phase 2：重写导航语义，删除 return-commit 角色

- 删除“退出 canvas -> return commit -> 回写 board snapshot”的概念。
- Artboard 与 Canvas 的同步只通过 repo + live doc 持久化实现。

验收（必须自动化）：
- 新增集成用例：画几笔 -> 返回 artboard -> 0ms/50ms/200ms 重进 -> 内容一致（像素或 hash）。

### Phase 3：统一 Persist Queue（保存作为副作用）

- 建立统一的 `persistQueue`：合并/防抖/单飞，写入 repo。
- 保存失败只影响 UI 状态，不允许触发重载/覆盖 live doc。

验收：
- 保存失败后继续绘制不丢内容；恢复后能继续落盘。

### Phase 4：实现 `.sutu` Import/Export（显式）

- Import：打开 `.sutu` -> 写入 repo。
- Export：从 repo 读出 -> Rust 写 `.sutu`。

验收：
- Import/Export 可用且不影响运行时 autosave 语义。

### Phase 5：删除旧桌面状态机（屎山清除）

- 移除 `returnCommitState/linkSession/managedSnapshots/canvasProjectDataCache/dirtyTile*` 等运行时字段。
- 删除或彻底隔离旧文件：`src/artboard/returnCommit.ts`、`.sutu` runtime save payload、checkpoint 主链路等。

验收：
- 全仓 `rg "returnCommitState|saveDesktopBoardRuntime|save_sutu_board"` 在 runtime 主链路不再出现（只允许出现在 import/export）。

## 测试与验证

### 必做回归（自动化）

- `draw -> return -> immediate re-enter same canvas`：多次循环、不同间隔（0/50/200ms）。
- `crash/reload recovery`：刷新或重启后内容仍在（来自 repo）。
- `save failure tolerance`：模拟 repo 写失败时不覆盖 live doc。

### 性能与指标

- 不再用 `pnpm benchmark:workspace` 代表运行时体验，它仅用于 `.sutu` Import/Export 性能。
- 新增前端指标（建议）：
  - `persistQueue.snapshot_build_ms`
  - `persistQueue.repo_write_ms`
  - `return->reenter_total_ms`
  - `preview_update_latency_ms`

## 风险与应对

- IndexedDB 容量/性能：需要避免 base64、避免重复大 blob；优先存二进制（`Uint8Array`）或结构化对象。
- 数据迁移：现有 `.sutu` 用户文件通过 Import 进入新 runtime；不提供旧自动保存语义。
- 开发节奏：建议按 Phase 合并，每个 Phase 都必须有可验证的验收点。

## PR 拆分建议（可直接转任务列表）

- PR1：引入 `WorkspaceRepo` + `idb repo` + 最小读写 demo。
- PR2：`useArtboardStore`/导航改为 repo 语义（web/tauri 同一套）。
- PR3：移除 return-commit 依赖，新增“return->reenter 不丢”集成测试。
- PR4：统一 persist queue + preview pipeline。
- PR5：`.sutu` Import/Export。
- PR6：删除旧桌面状态机与 dead code。

---

备注：本方案不在运行时保留 `.sutu` 自动保存链路，也不保留旧桌面 return-commit/dirty-tile 语义。目标是先把可靠性和桌面-web 体验一致性拉到 web 水平，再考虑桌面专属优化。