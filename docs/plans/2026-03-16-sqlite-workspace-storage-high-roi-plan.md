# SQLite 工作区存储高收益实施计划

**日期**：2026-03-16  
**状态**：Draft（待排期）  
**计划置信度**：0.90（高）  
**一句话结论**：当前不应把 SQLite 作为 Sutu 的公开主工程格式替代 ORA/PSD；高收益做法是新增一层“**内部工作区存储**”，优先覆盖**桌面端自动保存、崩溃恢复、增量 checkpoint**，并通过统一逻辑 schema 保持与 Web IndexedDB 路线兼容。

---

## 1. 直接结论

本期建议只做 **收益最高、风险最低、能直接改善真实体验** 的部分：

1. 新增一套 **Workspace Storage Contract**，定义文档工作区的统一逻辑结构，而不是直接把 SQLite 暴露成新的公开文件格式。
2. **桌面端** 先实现 `SQLite Workspace Adapter`，用于自动保存、崩溃恢复、最近工作区恢复与后台 checkpoint。
3. **Web 端** 不引入 SQLite wasm，继续使用现有 IndexedDB 路线，但逻辑上对齐同一套 workspace schema。
4. 对外的 `.ora/.psd` 导入导出主流程保持不变；SQLite 只服务内部工作存储，不替代交换格式。
5. 首期只做 **layer-granular checkpoint**，明确 **不做 tile/raw chunk 持久化**，避免过早侵入 GPU 主链路。

这样做的核心价值是：

1. 先把“自动保存卡住主流程、整包重写、异常退出恢复弱”的问题收敛。
2. 为以后更进一步的 tile/chunk 增量存储打下边界清晰的基础。
3. 在桌面与 Web 间保持统一存储语义，而不是做两套完全不同的产品行为。

---

## 2. 背景与现状事实

## 2.1 当前格式主线已经收敛到共享 Core，不应轻易改方向

当前仓库已经有共享格式 Core：

1. `crates/sutu-core-formats/src/lib.rs` 已以 `FileFormat::{Ora,Psd,Tiff}` 为主，提供 bytes-first load/save API。
2. 桌面端 `save_project_v2/load_project_v2` 已调用 `src-tauri/src/core/formats/*`，再收敛到共享格式实现。
3. Web 端 PSD/ORA 规划也明确要求“共享 Rust Core + WASM 包装 + Worker 集成”，而不是再造 Web-only 格式实现。

这说明当前项目的公开文件策略已经很明确：

1. **ORA/PSD 是外部交换与兼容格式**。
2. **共享格式 Core 是跨端统一语义源**。
3. 当前真正缺的不是“再来一个新文件格式”，而是“适合本地工作流的内部工作存储层”。

## 2.2 现有瓶颈不是“没有 SQLite”，而是快照构建与编码路径

根据 `docs/postmortem/2026-03-09-issue-210-web-autosave-performance-and-draft-regression-chain.md` 的已验证结论：

1. Web 自动保存的主要性能瓶颈是 **主线程 PNG 编码**，不是 IndexedDB 写入本身。
2. 导出缓存状态与 GPU 显示状态不能混用，否则容易把“保存优化”做成“实时绘制回归”。
3. 当前文档保存/草稿恢复更像“构建整份 `ProjectDataV2` 快照后持久化”，还不是增量工作区模型。

这意味着：

1. SQLite 不是银弹。
2. 如果没有清晰边界，贸然把 SQLite 塞进主链路，反而会引入更多复杂性。
3. 真正高收益的方向是把数据库放在 **后台工作区持久化层**，而不是放进实时绘制热路径。

## 2.3 当前 Web 已经验证了“统一逻辑 schema + 平台特定后端”是可行的

当前仓库中已有两条很重要的先例：

1. `src/stores/webCanvasDraftPersistence.ts`
   - 已把 Web 草稿仓库建模为 `meta + drafts`；
   - 已处理 origin、quota、persistent storage 请求等 Web 特有问题。
2. `src/stores/webBrushLibraryPersistence.ts`
   - 已把 snapshot 与大块 binary 分开存储；
   - 已证明“逻辑模型统一，平台存储后端按场景选择”是可行路线。

因此，本计划不建议追求“桌面和 Web 都必须用同一个 SQLite 引擎”，而是：

1. 统一逻辑 contract；
2. 桌面用 SQLite；
3. Web 用 IndexedDB；
4. 未来确有必要时，再评估 Web SQLite wasm + OPFS。

---

## 3. 问题定义

当前最值得解决的问题不是“公开文件格式不够酷”，而是下面这些更直接影响体验的点：

1. 自动保存与恢复仍偏“整包快照”语义，难以做更高效的后台 checkpoint。
2. 桌面端缺少一套明确的“工作区数据库”能力，自动保存、异常恢复、最近工作状态恢复仍然依赖传统文件思维。
3. 当前保存链路天然偏向“导出文件”，而不是“维护一份可持续演进的工作区状态”。
4. Web 已经开始积累独立的草稿仓库模型，如果桌面端继续完全走另一套思路，未来双端会在恢复语义、资源生命周期、诊断口径上逐渐分叉。

---

## 4. 目标与非目标

## 4.1 本期目标

1. 定义一套跨端共享的 **Workspace Storage Contract v1**。
2. 在桌面端落地 **SQLite Workspace Adapter v1**。
3. 用该 adapter 支持：
   - 自动保存 checkpoint
   - 崩溃恢复
   - 最近工作区恢复
   - 后台 checkpoint 合并与清理
4. 保持当前 `.ora/.psd` 打开、保存、导入、导出行为不变。
5. Web 端不改为 SQLite，但文档中冻结与桌面一致的逻辑 schema 与字段语义。

## 4.2 非目标

1. 不把 SQLite 暴露为新的公开项目文件格式。
2. 不改当前 `save_project_v2/load_project_v2` 的对外契约。
3. 不让 SQLite 进入实时笔触、GPU history、输入主链路。
4. 不在首期实现 tile/raw chunk 持久化。
5. 不在首期重构 Brush Library 桌面端为 SQLite。

## 4.3 为什么首期不做 tile/raw chunk

原因不是它没价值，而是它现在 **收益/风险比不够高**：

1. tile/raw chunk 会直接碰 GPU layer store、history snapshot、dirty rect、导出缓存边界。
2. 当前项目仍在持续治理 Canvas / GPU 长文件与交互链路，这时引入更深层存储侵入，风险偏高。
3. 先做 layer-granular checkpoint，已经能拿到 80% 的工作流收益：
   - 自动保存更稳
   - 崩溃恢复更清晰
   - 减少整包导出式 autosave
   - 为后续增量演进预留空间

---

## 5. 方案对比

## 方案 A：直接把 SQLite 作为新的公开主格式（不选）

**效果/用途**：把文档直接保存成单个 `.sqlite` 或类似文件，对外也以数据库形式存在。  

**优点**：

1. 理论上可支持增量写入、事务恢复、资源索引。
2. 单文件工作区在桌面端使用方便。

**缺点**：

1. 会与当前 ORA/PSD 共享格式 Core 战略冲突。
2. Web 端兼容策略复杂，必须同步解决 sqlite-wasm、OPFS、权限与 Worker 接入。
3. 用户可交换性差，不利于与 Krita/GIMP/Photoshop 生态互通。
4. 改动范围过大，超出当前“高收益优先”的原则。

**结论**：不采用。

## 方案 B：新增内部工作区存储层，桌面 SQLite、Web IndexedDB（推荐）

**效果/用途**：公开格式保持 ORA/PSD，应用内部另有一套工作区持久化层，专门服务自动保存与恢复。  

**优点**：

1. 与当前架构方向一致，不破坏共享格式 Core。
2. 可把数据库收益集中到真正需要的本地工作流场景。
3. 双端兼容路径清晰：逻辑 schema 统一，后端各自最优。
4. 首期可只改桌面端而不影响 Web 主链路。

**缺点**：

1. 需要维护“公开文件格式”和“内部工作区格式”两套概念。
2. 需要定义清晰的同步边界，避免文档状态与工作区状态冲突。

**结论**：本期采用。

## 方案 C：只继续优化现有快照保存，不引入数据库（不选）

**效果/用途**：继续围绕 `ProjectDataV2` 快照做缓存和保存优化。  

**优点**：

1. 改动最小。
2. 复用当前实现最多。

**缺点**：

1. 难以建立真正的 checkpoint/head/GC 模型。
2. 后续还是要补崩溃恢复、版本清理、资源索引等基础能力。
3. 容易继续在“导出文件”和“工作区存储”两个语义之间摇摆。

**结论**：不采用。

---

## 6. 推荐方案：Workspace Storage Contract v1

## 6.1 总体分层

建议新增以下分层：

1. **公开文件格式层**
   - 保持 `ProjectDataCore <-> ORA/PSD`
   - 职责：打开/保存/导入/导出
2. **工作区存储层**
   - 逻辑模型：Workspace Document / Checkpoint / Layer Blob / Thumbnail / Recovery Head
   - 职责：自动保存、恢复、后台清理
3. **平台适配层**
   - Desktop: SQLite
   - Web: IndexedDB

## 6.2 核心原则

1. **导出格式不是工作区格式**。
2. **工作区 checkpoint 不是 undo/redo 历史**。
3. **存储层只消费稳定快照，不碰实时绘制状态机**。
4. **首期 checkpoint 粒度是 layer，不是 tile**。
5. **binary 与 metadata 分离建模，允许未来做去重和 GC**。

## 6.3 统一逻辑实体

建议冻结如下逻辑实体：

1. `workspace_meta`
   - schema version
   - app version
   - created at / updated at
   - last known source file path
   - last export format hint
2. `document_heads`
   - active head id
   - last successful autosave id
   - last crash-recoverable id
3. `document_checkpoints`
   - checkpoint id
   - parent checkpoint id
   - reason: `autosave | manual-save-sync | crash-recovery | imported-file`
   - width / height / dpi
   - layer count
   - thumbnail ref
   - flattened ref
4. `layer_snapshots`
   - checkpoint id
   - layer order
   - layer id / name / visible / locked / opacity / blend mode / offset
   - blob ref
5. `binary_blobs`
   - blob id
   - content hash
   - media kind: `layer-png | flattened-png | thumbnail-png`
   - bytes
   - ref count or last referenced checkpoint

---

## 7. 首期实施范围（高收益部分）

## 7.1 范围收敛

首期只做以下链路：

1. 从当前文档状态构建 **layer-granular checkpoint**。
2. 把 checkpoint 写入桌面 SQLite 工作区。
3. 应用启动时检测可恢复工作区并提示恢复。
4. 成功恢复后，将 checkpoint 重建为当前 `ProjectDataV2` / 文档 store。
5. 定期清理旧 checkpoint 与未引用 blob。

## 7.2 首期明确不做

1. 不做 tile 级局部持久化。
2. 不做“永远不重新编码 layer”的承诺。
3. 不做跨设备同步。
4. 不做多文档常驻数据库。
5. 不做 workspace 与 ORA/PSD 的双向实时联动。

## 7.3 为什么这是高收益部分

这部分收益高，是因为它能直接解决真实工作流问题：

1. **自动保存更稳**：不必继续把 autosave 理解为“偷偷导出一个外部文件”。
2. **恢复语义更清晰**：崩溃恢复来自工作区 head，而不是模糊的临时文件状态。
3. **后台管理更容易**：checkpoint、head、GC 都是数据库擅长的模型。
4. **与 Web 兼容成本低**：Web 逻辑 schema 可以继续复用，后端仍是 IndexedDB。

---

## 8. 桌面端设计

## 8.1 存储位置

建议存放在应用数据目录下，例如：

1. `AppData/Roaming/com.sutu/workspaces/current/workspace.db`
2. 或 `AppData/Roaming/com.sutu/workspaces/<session-id>/workspace.db`

首期推荐 **单活动工作区**，不要一开始就做多工作区管理界面。

## 8.2 数据库表建议

### `workspace_meta`

- `schema_version`
- `app_version`
- `created_at`
- `updated_at`
- `source_file_path`
- `source_format_hint`

### `checkpoint_heads`

- `head_kind`：`active | recoverable | last_manual_sync`
- `checkpoint_id`
- `updated_at`

### `checkpoints`

- `checkpoint_id`
- `parent_checkpoint_id`
- `reason`
- `created_at`
- `width`
- `height`
- `dpi`
- `layer_count`
- `thumbnail_blob_id`
- `flattened_blob_id`

### `checkpoint_layers`

- `checkpoint_id`
- `layer_order`
- `layer_id`
- `name`
- `layer_type`
- `visible`
- `locked`
- `opacity`
- `blend_mode`
- `is_background`
- `offset_x`
- `offset_y`
- `layer_blob_id`

### `binary_blobs`

- `blob_id`
- `content_hash`
- `media_kind`
- `byte_length`
- `created_at`
- `bytes`

## 8.3 写入策略

### 触发时机

1. 文档变脏后 debounce。
2. 长会话 interval 兜底。
3. 应用最小化、窗口关闭前 best-effort flush。
4. 手动保存成功后写入 `manual-save-sync` checkpoint。

### 写入流程

1. 前端或后端构建稳定文档快照。
2. 对每个 layer PNG bytes 计算 content hash。
3. 已存在相同 hash 的 blob 不重复写入。
4. 写入新的 checkpoint 与 checkpoint_layers。
5. 更新 `active` 与 `recoverable` head。

### 关键边界

1. checkpoint 构建仍可复用当前 `ProjectDataV2` 生成逻辑。
2. 但数据库层不负责导出 ORA/PSD。
3. 数据库层只存“当前可恢复工作状态”。

## 8.4 恢复流程

1. 启动时检查 `recoverable` head。
2. 若存在未同步到外部文件的 checkpoint，则提示用户：
   - 恢复上次工作区
   - 放弃并打开空白文档
3. 读取 checkpoint + layers + blobs。
4. 重建 `ProjectDataV2`。
5. 走现有 `loadProjectDataIntoDocument()` 或等价内部回灌路径。

## 8.5 清理策略

1. 只保留最近 N 个 autosave checkpoint。
2. `manual-save-sync` checkpoint 可单独保留较长时间。
3. 清理 checkpoint 后，扫描未引用 blob 并删除。
4. 清理在后台进行，不阻塞前台恢复与绘制。

---

## 9. Web 兼容策略

## 9.1 本期 Web 不改后端介质

Web 继续使用 IndexedDB，原因如下：

1. 当前已经有可工作的草稿仓库模型。
2. 现阶段 Web 的已验证瓶颈在编码与调度，不在数据库引擎本身。
3. sqlite-wasm + OPFS 的接入复杂度更高，不是当前最高收益点。

## 9.2 需要对齐的不是引擎，而是 schema

本期要求在逻辑层冻结与桌面一致的字段语义：

1. checkpoint
2. head
3. layer snapshot
4. blob reference
5. recovery reason

这样后续即使桌面和 Web 使用不同持久化后端，产品行为也仍然一致：

1. 自动保存提示一致；
2. 恢复入口一致；
3. 错误分类一致；
4. 调试与观测口径一致。

---

## 10. 与现有模块的关系

## 10.1 不变的模块

1. `crates/sutu-core-formats/*`
2. `save_project_v2/load_project_v2`
3. GPU-first 实时绘制链路
4. undo/redo 内存历史

## 10.2 新增或扩展的模块建议

### Rust / Tauri 侧

1. `src-tauri/src/workspace/`
   - `mod.rs`
   - `schema.rs`
   - `sqlite_adapter.rs`
   - `checkpoint.rs`
   - `recovery.rs`
   - `gc.rs`
2. `src-tauri/src/commands.rs`
   - 新增 workspace autosave / recovery 命令

### Frontend 侧

1. `src/stores/file.ts`
   - 桌面端 autosave 从“临时文件思维”切到“workspace checkpoint 思维”
2. `src/stores/workspaceRecovery.ts` 或等价模块
   - 恢复提示状态
   - 当前工作区状态
3. `src/platform/workspace/types.ts`
   - 统一 schema DTO

---

## 11. 分阶段实施计划

## 阶段 0：边界冻结与 schema 文档（0.5 天）

**目标**：冻结本期只做“桌面 SQLite 工作区 autosave/recovery v1”。  

**任务**：

1. 冻结不变量：
   - ORA/PSD 对外行为不变
   - SQLite 不进入实时绘制热路径
   - 首期仅 layer-granular checkpoint
2. 冻结统一 schema 字段。
3. 冻结错误分类与恢复提示语义。

**完成定义**：

1. 计划文档合并。
2. issue 创建完成。

## 阶段 1：Workspace Contract 与桌面 SQLite 仓库（1~1.5 天）

**目标**：先把数据模型和仓库层做出来。  

**任务**：

1. 新增 workspace DTO/type。
2. 新增 SQLite schema 初始化逻辑。
3. 实现 checkpoint 写入与读取。
4. 实现 blob hash 去重。

**完成定义**：

1. 能在本地创建 `workspace.db`。
2. 能写入并读取一份最小 checkpoint。

## 阶段 2：接入桌面 autosave 与 recovery（1~1.5 天）

**目标**：让工作区真正进入用户流程。  

**任务**：

1. 接入自动保存触发。
2. 启动时检查 recoverable head。
3. 恢复到现有文档装载链路。
4. 成功手动保存后更新 `manual-save-sync` 状态。

**完成定义**：

1. 桌面端可恢复上次未保存工作区。
2. 不影响正常 ORA/PSD 保存。

## 阶段 3：后台清理、监控与回归测试（1 天）

**目标**：补齐稳定性与长期维护必需项。  

**任务**：

1. 实现旧 checkpoint 清理。
2. 实现未引用 blob GC。
3. 增加诊断日志与基本观测。
4. 补单测与桌面端集成测试。

**完成定义**：

1. 长会话不会无限膨胀。
2. 关键回归场景有自动化覆盖。

---

## 12. 验证方案

## 12.1 自动化测试

至少补以下测试：

1. SQLite schema 初始化测试
2. checkpoint roundtrip 测试
3. blob hash 去重测试
4. head 更新与恢复选择测试
5. checkpoint 清理与 orphan blob GC 测试
6. 桌面 autosave -> 启动恢复 集成测试

## 12.2 手动验收

### 场景 1：正常自动保存

1. 打开桌面端。
2. 连续绘制几笔并等待 autosave。
3. 检查 workspace 数据库已更新。
4. 继续绘制时不应出现明显交互阻塞。

### 场景 2：异常退出恢复

1. 绘制并等待 autosave 完成。
2. 强制关闭应用。
3. 重启应用。
4. 应出现“恢复上次工作区”提示，恢复后最近笔画仍在。

### 场景 3：手动保存后状态同步

1. 打开文档并编辑。
2. 触发手动保存为 ORA/PSD。
3. 再次启动时，不应错误提示旧工作区覆盖新保存文件。

---

## 13. 风险与防护

## 风险 1：保存链路再次误碰 GPU 主链路

**风险说明**：若复用状态边界设计不清，容易再次把导出缓存和显示状态耦合。  

**防护**：

1. workspace checkpoint 只消费稳定导出 bytes。
2. 明确禁止通过 workspace cache invalidation 修改 GPU layer 显示状态。

## 风险 2：SQLite 改造被误解为“替换公开主格式”

**风险说明**：后续实现如果边界不清，团队可能误把 workspace.db 当作新项目文件。  

**防护**：

1. 文档中明确 SQLite 仅限内部工作区。
2. 打开/保存菜单仍使用 ORA/PSD。

## 风险 3：首期范围膨胀到 tile/raw chunk

**风险说明**：如果实现中临时追求更极致增量写入，会显著抬高复杂度。  

**防护**：

1. 首期 issue 与验收标准明确写死 layer-granular。
2. tile/raw chunk 另开后续 issue，不在本期偷渡。

## 风险 4：桌面与 Web 语义再次分叉

**风险说明**：桌面若只实现 SQLite 细节，不冻结逻辑 schema，后续 Web 会再次形成平行模型。  

**防护**：

1. 提前冻结逻辑实体与错误分类。
2. Web 文档同步标注对应 schema 字段语义。

---

## 14. 最终建议

这项工作值得做，但必须以 **“内部工作区存储”** 的名义推进，而不是以“用 SQLite 替代 ORA/PSD”推进。

当前最合理、收益最高的落地顺序是：

1. 先做 **桌面 SQLite 工作区 autosave/recovery v1**。
2. 逻辑 schema 从第一天就按双端统一设计。
3. Web 暂不切引擎，继续 IndexedDB。
4. 等这一层稳定之后，再评估：
   - 桌面 Brush Library / resource index 是否也迁移到 SQLite
   - 是否需要 tile/chunk 增量持久化
   - Web 是否真的需要 sqlite-wasm + OPFS

这条路线既不打断当前共享格式主线，也能把 SQLite 真正用在最该用的地方。
