> 日期：2026-04-14  
> 状态：Draft v1，待确认  
> 计划置信度：0.90（高）  
> 关联文档：[2026-04-13-unified-sutu-workspace-format-plan.md](./2026-04-13-unified-sutu-workspace-format-plan.md)  
> 一句话结论：`.sutu` v1 应采用 “统一头表 + 类型 source 表 + tile/render cache 表 + commit/head 表” 的 SQLite schema，确保 raster 主线先落地，同时不阻断未来 text layer / adjustment layer 扩展。

---

## 1. 文档目标

本文档是 `.sutu` 工作格式的 **SQLite schema 详细设计**。它承接上游方案文档：

- [2026-04-13-unified-sutu-workspace-format-plan.md](./2026-04-13-unified-sutu-workspace-format-plan.md)

本文档回答以下工程问题：

1. `.sutu` 数据库里到底有哪些表。
2. 每张表的职责、主键、索引和字段语义是什么。
3. 哪些数据属于 **source-of-truth**，哪些数据只属于 **render cache**。
4. 一次正常保存、返回 artboard、崩溃恢复和外部导出同步分别如何落库。
5. 为什么这套 schema 既能服务 v1 raster-first，又不会堵死未来 text/adjustment layer 的路。

本文档不展开：

1. ORA/PSD 编解码细节。
2. 具体 Rust DAO 实现。
3. UI 交互细节。
4. GPU shader 或脏 tile 采集算法本身。

---

## 2. 核心约束

在所有详细设计之前，先冻结四条硬约束：

1. `.sutu` 的主职责是 **工作文件**，不是交换格式。
2. `tile_blobs` / `layer_tile_heads` 是 **渲染缓存层**，不是所有图层类型的唯一真相。
3. `layers` 是统一图层头表，所有具体图层类型必须有独立的 source payload 承载路径。
4. v1 虽然只优先实现 raster 主线，但 schema 必须天然支持：
   - `text`
   - `adjustment`
   - `group`
   - `mask`

这意味着：

1. raster layer 的 source 可以直接贴近 tile 存储。
2. text layer 的 source 是文本、样式和排版参数。
3. adjustment layer 的 source 是操作类型和参数。
4. render cache 是从 source 派生出来的物化结果，而不是 source 本身。

## 2.1 热路径 Contract 禁止项

以下禁止项用于约束 schema 之上的 save/load contract；违反时应视为实现偏离设计，而不是普通优化项。

1. `.sutu` 主热路径禁止要求调用方提供整层 layer PNG 作为 raster source-of-truth 或默认 transport payload。
2. `tile_blobs / layer_tile_heads` 的主热路径输入应当是 dirty tile 或等价的 tile-native raster payload，而不是“先导出整层 PNG，再回切 tile”。
3. `previews` 只属于派生缓存层；preview codec 允许 `webp_lossless / png`，但 preview 数据不得成为 `project_heads.active` 推进或 canvas hydrate 的必要条件。
4. `metadata-only` commit 必须允许 request 中完全没有 managed raster payload；`writeMode = none` 仍绑定大体积 raster payload，属于 contract 设计错误。
5. canvas load 默认路径必须能够直接返回前端可消费的 raster payload；`baseline PNG + tile heads -> reconstruct layer PNG` 只允许保留为 recovery / compatibility cold path。
6. 若实现保留 cold fallback，必须在 API、日志和 benchmark 维度上可观测，禁止 silent fallback 混入 steady-state 热路径。

---

## 3. SQLite 运行时配置

`.sutu` 打开时建议固定以下 SQLite 运行时配置：

1. `PRAGMA journal_mode = WAL;`
2. `PRAGMA foreign_keys = ON;`
3. `PRAGMA busy_timeout = 5000;`
4. `PRAGMA synchronous = NORMAL;`

说明：

1. `WAL` 用于支持前台只读查询与后台单写队列并发。
2. `foreign_keys = ON` 避免 layer / canvas / preview / blob 关系失真。
3. `busy_timeout` 给后台短暂重试窗口，避免瞬时锁竞争直接失败。
4. `synchronous = NORMAL` 是 v1 推荐默认值，优先平衡热保存延迟与可靠性。

额外运行时约束：

1. 单项目单 writer。
2. 所有写操作经过统一写队列串行化。
3. GC、VACUUM、导出同步属于冷路径低优先级任务。

---

## 4. 实体关系总览

建议把 schema 看成四层：

1. **Project / Session 层**
   - `project_meta`
   - `app_sessions`
   - `project_heads`
2. **Document / Stack 层**
   - `artboards`
   - `artboard_items`
   - `canvases`
   - `layers`
3. **Source Payload 层**
   - `raster_layers`
   - `text_layers`
   - `adjustment_layers`
   - `layer_masks`
4. **Render Cache / History 层**
   - `tile_blobs`
   - `layer_tile_heads`
   - `previews`
   - `commits`
   - `commit_changed_tiles`
   - `external_sync_targets`

其中：

1. Project / Session 层解决文件打开、关闭、恢复和当前 head。
2. Document / Stack 层描述文档和图层结构。
3. Source Payload 层保存真正可编辑的图层定义。
4. Render Cache / History 层解决显示、恢复、checkpoint 和后台同步。

---

## 5. 表结构设计

以下 SQL 仅用于冻结字段和约束，不代表最终 Rust 迁移脚本格式完全照抄。

## 5.1 `project_meta`

职责：单项目级元数据，理论上全库仅一行。

```sql
CREATE TABLE project_meta (
  project_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  project_title TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  active_artboard_id TEXT,
  last_opened_canvas_id TEXT,
  last_commit_id TEXT,
  source_format_hint TEXT,
  source_path_hint TEXT
);
```

说明：

1. `source_*_hint` 只用于来源提示，不代表外部文件是当前权威状态。
2. `last_commit_id` 是便捷取值；更完整的 head 仍放在 `project_heads`。

## 5.2 `app_sessions`

职责：记录打开会话，用于崩溃恢复和多实例冲突检测。

```sql
CREATE TABLE app_sessions (
  session_id TEXT PRIMARY KEY,
  opened_at_ms INTEGER NOT NULL,
  last_heartbeat_at_ms INTEGER NOT NULL,
  pid_hint INTEGER,
  host_hint TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed', 'crashed'))
);
```

说明：

1. v1 只允许一个写会话。
2. 打开项目时创建 `open` session，正常关闭时置 `closed`。
3. 残留 `open` 视为疑似异常退出，进入恢复判定。

## 5.3 `project_heads`

职责：保存当前可恢复 head 指针。

```sql
CREATE TABLE project_heads (
  head_kind TEXT PRIMARY KEY CHECK (
    head_kind IN ('active', 'autosave', 'last_good', 'last_export_sync')
  ),
  commit_id TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

说明：

1. `active` 是当前主工作状态。
2. `autosave` 是最近自动保存快照。
3. `last_good` 是最后一个确认完整可恢复的安全点。
4. `last_export_sync` 用于外部导出同步状态追踪。

## 5.4 `artboards`

```sql
CREATE TABLE artboards (
  artboard_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  viewport_scale REAL NOT NULL,
  viewport_offset_x REAL NOT NULL,
  viewport_offset_y REAL NOT NULL,
  background_style TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

## 5.5 `artboard_items`

```sql
CREATE TABLE artboard_items (
  item_id TEXT PRIMARY KEY,
  artboard_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  z_index INTEGER NOT NULL,
  transform_x REAL NOT NULL,
  transform_y REAL NOT NULL,
  transform_scale REAL NOT NULL,
  document_width INTEGER NOT NULL,
  document_height INTEGER NOT NULL,
  document_dpi INTEGER NOT NULL,
  preview_blob_id TEXT,
  preview_cache_key TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (artboard_id) REFERENCES artboards(artboard_id)
);

CREATE INDEX idx_artboard_items_artboard_z ON artboard_items(artboard_id, z_index);
CREATE INDEX idx_artboard_items_canvas ON artboard_items(canvas_id);
```

## 5.6 `canvases`

```sql
CREATE TABLE canvases (
  canvas_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  dpi INTEGER NOT NULL,
  active_layer_id TEXT,
  layer_order_version INTEGER NOT NULL DEFAULT 0,
  current_commit_id TEXT,
  dirty_revision INTEGER NOT NULL DEFAULT 0,
  last_saved_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

## 5.7 `layers`

职责：统一头表，不承载具体图层类型的全部 source 细节。

```sql
CREATE TABLE layers (
  layer_id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  layer_order INTEGER NOT NULL,
  name TEXT NOT NULL,
  layer_type TEXT NOT NULL CHECK (
    layer_type IN ('raster', 'text', 'adjustment', 'group', 'mask')
  ),
  source_kind TEXT NOT NULL,
  source_payload_ref TEXT,
  visible INTEGER NOT NULL,
  locked INTEGER NOT NULL,
  opacity REAL NOT NULL,
  blend_mode TEXT NOT NULL,
  offset_x INTEGER NOT NULL,
  offset_y INTEGER NOT NULL,
  is_background INTEGER,
  mask_ref TEXT,
  clip_group_id TEXT,
  render_cache_revision INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (canvas_id) REFERENCES canvases(canvas_id)
);

CREATE INDEX idx_layers_canvas_order ON layers(canvas_id, layer_order);
CREATE INDEX idx_layers_canvas_type ON layers(canvas_id, layer_type);
```

这里冻结两个原则：

1. `layers` 是 layer header，不是 source payload 表。
2. `render_cache_revision` 和 `revision` 分离：
   - `revision` 表示 source 变更
   - `render_cache_revision` 表示缓存失效与重建周期

## 5.8 `raster_layers`

```sql
CREATE TABLE raster_layers (
  layer_id TEXT PRIMARY KEY,
  content_kind TEXT NOT NULL,
  current_content_ref TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (layer_id) REFERENCES layers(layer_id)
);
```

说明：

1. v1 中 raster layer 的 source 可以非常贴近 tile 内容。
2. 即便如此，也要保留它作为 source table 的独立地位，避免 schema 把 raster 和缓存硬耦合。

## 5.9 `text_layers`

```sql
CREATE TABLE text_layers (
  layer_id TEXT PRIMARY KEY,
  text_content TEXT NOT NULL,
  font_family TEXT,
  font_postscript_name TEXT,
  font_size REAL NOT NULL,
  font_weight INTEGER,
  letter_spacing REAL,
  line_height REAL,
  paragraph_style_json TEXT,
  text_box_json TEXT,
  transform_matrix_json TEXT,
  fill_style_json TEXT,
  stroke_style_json TEXT,
  layout_engine_version TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (layer_id) REFERENCES layers(layer_id)
);
```

这是 v1 的占位表，即使 UI 还不实现，也要先把 source 路径冻结。未来扩展：

1. 字体嵌入元数据
2. 路径文字
3. 富文本 run
4. 竖排与复杂脚本 shaping

## 5.10 `adjustment_layers`

```sql
CREATE TABLE adjustment_layers (
  layer_id TEXT PRIMARY KEY,
  adjustment_type TEXT NOT NULL,
  params_json TEXT NOT NULL,
  target_scope TEXT,
  clip_to_below INTEGER NOT NULL DEFAULT 0,
  param_revision INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (layer_id) REFERENCES layers(layer_id)
);
```

v1 同样先占位，未来可覆盖：

1. levels
2. curves
3. hue-saturation
4. gradient-map
5. color-balance

## 5.11 `layer_masks`

```sql
CREATE TABLE layer_masks (
  mask_id TEXT PRIMARY KEY,
  owner_layer_id TEXT NOT NULL,
  mask_type TEXT NOT NULL,
  source_payload_ref TEXT,
  visible INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  FOREIGN KEY (owner_layer_id) REFERENCES layers(layer_id)
);

CREATE INDEX idx_layer_masks_owner ON layer_masks(owner_layer_id);
```

## 5.12 `tile_blobs`

职责：渲染缓存 tile blob。不是所有 layer 的唯一真相。

```sql
CREATE TABLE tile_blobs (
  blob_id TEXT PRIMARY KEY,
  codec TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  content_hash TEXT,
  is_empty INTEGER NOT NULL DEFAULT 0,
  is_solid_color INTEGER NOT NULL DEFAULT 0,
  solid_color_rgba TEXT,
  byte_length INTEGER NOT NULL,
  payload BLOB,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_tile_blobs_hash ON tile_blobs(content_hash);
```

规则：

1. `is_empty = 1` 时，`payload` 可为空。
2. `is_solid_color = 1` 时，允许只存颜色值，不存完整 payload。
3. 普通 tile 使用 `raw_rgba_zstd`。

## 5.13 `layer_tile_heads`

职责：当前 head 下 layer 或节点的显示缓存映射。

```sql
CREATE TABLE layer_tile_heads (
  canvas_id TEXT NOT NULL,
  layer_id TEXT NOT NULL,
  tile_x INTEGER NOT NULL,
  tile_y INTEGER NOT NULL,
  blob_id TEXT,
  commit_id TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (canvas_id, layer_id, tile_x, tile_y),
  FOREIGN KEY (layer_id) REFERENCES layers(layer_id)
);

CREATE INDEX idx_layer_tile_heads_commit ON layer_tile_heads(commit_id);
CREATE INDEX idx_layer_tile_heads_canvas_yx ON layer_tile_heads(canvas_id, tile_y, tile_x);
```

重要语义：

1. 对 raster layer，它可近似 source 的物化结果。
2. 对 text / adjustment layer，它只是 materialized render cache。
3. 任何实现都不能把这张表当成 text/adjustment 的唯一真相。

## 5.14 `previews`

```sql
CREATE TABLE previews (
  preview_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('artboard_item', 'canvas_thumbnail')),
  owner_id TEXT NOT NULL,
  codec TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  payload BLOB NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_previews_owner ON previews(owner_kind, owner_id);
```

## 5.15 `commits`

```sql
CREATE TABLE commits (
  commit_id TEXT PRIMARY KEY,
  parent_commit_id TEXT,
  reason TEXT NOT NULL CHECK (
    reason IN ('return_commit', 'autosave', 'manual_save', 'import_open', 'export_sync', 'crash_recovery')
  ),
  active_artboard_id TEXT,
  active_canvas_id TEXT,
  snapshot_kind TEXT NOT NULL CHECK (snapshot_kind IN ('metadata_only', 'dirty_tiles', 'full_seed')),
  created_at_ms INTEGER NOT NULL,
  note TEXT
);

CREATE INDEX idx_commits_created_at ON commits(created_at_ms);
```

## 5.16 `commit_changed_tiles`

```sql
CREATE TABLE commit_changed_tiles (
  commit_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  layer_id TEXT NOT NULL,
  tile_x INTEGER NOT NULL,
  tile_y INTEGER NOT NULL,
  blob_id TEXT,
  PRIMARY KEY (commit_id, canvas_id, layer_id, tile_x, tile_y)
);

CREATE INDEX idx_commit_changed_tiles_canvas_layer ON commit_changed_tiles(canvas_id, layer_id);
```

## 5.17 `external_sync_targets`

```sql
CREATE TABLE external_sync_targets (
  target_id TEXT PRIMARY KEY,
  target_format TEXT NOT NULL CHECK (target_format IN ('ora', 'psd')),
  target_path TEXT NOT NULL,
  last_synced_commit_id TEXT,
  last_synced_at_ms INTEGER,
  sync_state TEXT NOT NULL CHECK (sync_state IN ('idle', 'pending', 'failed')),
  last_error TEXT
);
```

---

## 6. source-of-truth 与 render cache 规则

## 6.1 Raster Layer

source-of-truth：

1. `layers`
2. `raster_layers`
3. 当前 raster 内容引用

render cache：

1. `tile_blobs`
2. `layer_tile_heads`

## 6.2 Text Layer

source-of-truth：

1. `layers`
2. `text_layers`

render cache：

1. 排版并栅格化后的 tile
2. `layer_tile_heads`

规则：

1. 修改文本内容或样式时，提升 source revision。
2. 受影响区域 tile 失效并重新生成。
3. 永远不从 tile 反推文本 source。

## 6.3 Adjustment Layer

source-of-truth：

1. `layers`
2. `adjustment_layers`

render cache：

1. 当前 adjustment 在依赖树上的输出 tile

规则：

1. 参数变化直接提升 `param_revision`。
2. 被其作用范围覆盖的下游输出 tile 失效。
3. 永远不把 adjustment 的结果 tile 当作 adjustment 定义本身。

---

## 7. 关键事务设计

## 7.1 创建新 `.sutu`

单事务完成：

1. 写 `project_meta`
2. 写默认 `app_sessions`
3. 写主 artboard
4. 写初始 canvas / layer
5. 写初始 `commits`
6. 写 `project_heads`

## 7.2 Raster Dirty-Tile Commit

单事务完成：

1. 写新增 `tile_blobs`
2. upsert `layer_tile_heads`
3. 写 `commit_changed_tiles`
4. 写 `commits`
5. 更新 `project_heads.active`
6. 如需要，更新 `project_heads.autosave`
7. 更新 `project_meta.last_commit_id`

补充硬约束：

1. steady-state 输入必须是 dirty tile 或等价的 tile-native raster payload，不得把“整层 layer PNG”定义为默认入参。
2. `decode whole-layer PNG -> extract dirty tile` 只允许出现在 import / recovery / compatibility fallback 等冷路径，不能作为常规 dirty commit 实现。
3. 如果出现 fallback，必须在 commit metadata、日志或 benchmark 字段里显式可见，便于区分“设计路径”与“兼容路径”。

## 7.3 Metadata-Only Commit

适用于：

1. artboard item 位置变化
2. 视口变化
3. 仅 preview 更新
4. 不涉及 tile 变化的文档头修改

单事务完成：

1. 更新 metadata 表
2. 写 commit
3. 推进 head

补充硬约束：

1. `metadata-only` request 必须允许完全省略 managed raster payload；请求体大小应与 metadata 规模同阶，而不是随 managed snapshot 总像素量线性增长。
2. `previewWriteMode = none` 时不得解码或传输 preview payload。
3. `managedSnapshotWriteMode = none` 时不得传输全量 managed snapshot 作为默认伴随数据。



## 7.4 Return-to-Artboard Commit

前台阶段：

1. 先生成内存 snapshot/head 结果
2. 先更新 artboard 内存状态和 preview
3. 先切回 artboard

后台事务阶段：

1. 写 dirty tile blobs
2. 更新 `layer_tile_heads`
3. 写 preview blob
4. 写 commit
5. 推进 `active` / `autosave` head

## 7.5 Crash Recovery

打开时：

1. 检查是否存在异常残留 `open` session
2. 检查 `active` 与 `last_good` / `autosave` head
3. 默认恢复最近成功 commit；若 autosave 更近则提示用户

## 7.6 ORA Import

单事务完成：

1. 解包 ORA 为 source + tile seed
2. 写 canvas/layers/source 表
3. 写 preview
4. 写 `full_seed` commit
5. 设置 `external_sync_targets`

## 7.7 ORA / PSD Export Sync

导出流程不进入主事务。

主事务只负责：

1. 标记 `external_sync_targets.sync_state = 'pending'`
2. 记录目标 commit

后台导出成功后再回写：

1. `last_synced_commit_id`
2. `last_synced_at_ms`
3. `sync_state = 'idle'`

---

## 8. 失效与重建规则入口

v1 先只实现 raster，但 schema 要为高阶图层预留失效入口。

## 8.1 Raster

1. dirty rect -> dirty tiles
2. 仅重建受影响 tile

## 8.2 Text

1. 文本内容变化
2. 字号/字体/排版样式变化
3. 文本框或变换变化

这些操作应使对应 bbox 覆盖的 tile 失效。

## 8.3 Adjustment

1. 参数变化
2. 下游依赖层变化
3. clipping / mask 关系变化

这些操作会使其作用域内的缓存输出失效。

这里不要求 v1 完成全部算法，但 schema 和状态机必须有 place to hook。

---

## 9. GC、膨胀控制与维护

维护任务分三类：

1. **Logical GC**
   - 删除无 head / 无 checkpoint / 无 export target 引用的 blob
2. **Commit Prune**
   - 保留最近 N 个 autosave
   - 保留手动保存点
   - 保留 `last_good`
3. **VACUUM / 物理回收**
   - 在关闭项目、空闲窗口或膨胀阈值触发

v1 推荐阈值策略：

1. 逻辑删除后空闲页占比明显升高时再安排 VACUUM
2. VACUUM 永不进入 return/autosave 热路径

---

## 10. v1 实施裁剪

为了避免 schema 过重导致首版无法交付，v1 只要求真正实现以下主线：

1. `raster` layer source + tile cache
2. artboard / canvas 基础结构
3. preview blob
4. commits / heads
5. app_sessions / crash recovery 基础链路

但即便 v1 还不实现 UI，以下表也必须先入 schema：

1. `text_layers`
2. `adjustment_layers`
3. `layer_masks`

这样做不是为了“过度设计”，而是为了避免首版代码把 raster path 固化成无法扩展的唯一模型。

---

## 11. 推荐下一步

在本 schema 详细设计之后，建议按这个顺序推进：

1. 先做最小 `.sutu` 原型：
   - 单 project
   - 单 artboard
   - 单 canvas
   - 单 raster layer
   - dirty tile commit
2. 立刻做 1000+ tile 压测，验证：
   - `layer_tile_heads` 查询
   - commit 事务时延
   - GC / VACUUM 影响
3. 再接入 return-to-artboard 前台切换状态机。
4. 最后才接 ORA/PSD 导入导出桥接。

如果后续继续深化，下一份最值得写的文档应是：

1. `.sutu` commit / head / recovery state machine 详细设计
2. text layer source payload 和布局一致性详细设计
3. adjustment layer invalidation / compositing 详细设计
