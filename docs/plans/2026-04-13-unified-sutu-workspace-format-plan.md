> 日期：2026-04-13  
> 状态：Draft v1，待确认  
> 计划置信度：0.92（高）  
> 关联文档：[2026-04-14-sutu-sqlite-schema-design.md](./2026-04-14-sutu-sqlite-schema-design.md)  
> 一句话结论：Sutu 应直接引入统一的 `.sutu` SQLite 工作文件作为桌面主工作格式，把 ORA/PSD 降级为导入导出兼容格式；同时将 “返回 artboard” 重构为“先更新 UI 和内存 head，再后台持久化”的两阶段提交。

---

## 1. 直接结论

本方案建议不再继续围绕 “`.sutuboard` + 多个 `.ora` 子文件 + preview txt” 做过渡性增强，而是直接进入统一工作格式路线：

1. 新增单文件工作格式 `.sutu`，容器为 SQLite。
2. `.sutu` 同时承载 artboard、canvas、layer、tile、preview、checkpoint 与后台同步状态。
3. canvas 的持久化单位从“完整项目快照 / 完整图层 PNG”下沉为“dirty tile”。
4. ORA/PSD 不再承担桌面端高频热保存责任，只负责：
   - 打开导入
   - 显式导出
   - 手动“同步到外部文件”
5. `return to artboard` 必须从“等待保存完成再更新界面”改为“立即切回并显示最新 preview，再后台写盘”。
6. v1 的 tile 主编码不采用 HEIC / AVIF / WebP 作为主存储，而是优先 `raw RGBA + zstd`，目标是低延迟和事务稳定，而不是极限压缩率。

这条路线的核心收益不是“格式看起来更高级”，而是把当前最重的两个瓶颈一次性切开：

1. 当前 ORA 的全量重打包和整文件写入。
2. 当前 artboard 返回路径把 UI 更新绑死在持久化之后。

---

## 2. 背景与现状

## 2.1 当前桌面工作流已经出现“工作格式”和“交换格式”混淆

当前桌面端从 canvas 返回 artboard 的主流程是：

1. 构建完整 `ProjectDataV2` 快照。
2. 如果是桌面端且 item 有源路径，则立即写回目标项目文件。
3. 写完之后再更新 artboard item 的 preview、尺寸与内存状态。

这条路径的关键位置：

- `src/artboard/returnCommit.ts`
- `src/artboard/projectBridge.ts`

其结果是：返回动作实际上承担了“热保存 + 工作区更新 + UI 刷新”三件事。  
这在 ORA 为主工作格式时必然变重，因为当前 ORA 保存链本质上是“重新生成 zip bytes 后整文件写盘”，不是增量更新。

## 2.2 当前 artboard 存储结构适合作为研发中间态，不适合作为长期主结构

当前桌面 artboard 持久化由三部分组成：

1. `.sutuboard` board JSON
2. `canvases/<item>.ora`
3. `previews/<item>.txt`

对应实现见：

- `src/artboard/persistence.ts`
- `src/stores/artboard.ts`

这个结构在功能验证阶段是合理的，因为它低成本复用了既有 ORA 能力；但它存在几个长期问题：

1. artboard 元数据与 canvas 真正内容分离，切换时要反复在 board 和外部文件之间同步。
2. preview 用文本 data URL 落地，不利于体积、缓存、快速读取和未来多尺寸管理。
3. 一个工作区被拆成多个文件，移动、复制、原子保存、崩溃恢复和后台同步都更复杂。
4. ORA 的写入粒度与 Sutu 当前 GPU-first、tile-aware 的内部状态模型不一致。

## 2.3 旧兼容性当前不是约束，可以直接做主格式升级

用户已明确说明：

1. artboard 仍在研发中。
2. 当前不要求旧资源兼容性。
3. 可以直接按“大一统路线”做。

这意味着本期最优策略不是“先做一层兼容过渡”，而是：

1. 明确新主格式。
2. 冻结核心 schema。
3. 让当前 artboard 与 canvas 研发统一收口到一个最终方向。

---

## 3. 目标与非目标

## 3.1 本期目标

本方案的实施目标如下：

1. 定义统一 `.sutu` 工作文件的容器模型与 schema v1。
2. 将 canvas 的热保存单位下沉为 tile。
3. 将 artboard 作为 `.sutu` 内部的一等对象，而不是外部清单文件。
4. 定义“返回 artboard”的两阶段提交模型：
   - 阶段 A：立即更新界面与内存状态
   - 阶段 B：后台持久化与补偿
5. 定义 ORA/PSD 与 `.sutu` 的角色分工。
6. 冻结 `.sutu` 的“源语义数据 vs 渲染缓存数据”双层模型，确保未来可扩展到文字图层、调整图层等非 raster 图层。
7. 给出分阶段落地计划、风险控制、验收标准和测试矩阵。

## 3.2 非目标

本方案首期明确不做：

1. 不保证 `.sutuboard` 到 `.sutu` 的自动迁移兼容。
2. 不把 Web 端立即改成 SQLite wasm + OPFS；先冻结逻辑模型，后续单独决定 Web 实现。
3. 不在 v1 实现跨设备云同步。
4. 不在 v1 实现 tile 级去噪、视频式时序压缩或高级 delta codec。
5. 不在 v1 改造现有 undo/redo 语义为数据库日志回放；undo/redo 仍可继续保持内存优先。
6. 不要求 v1 立即实现 Photoshop 级文字图层、调整图层、矢量形状图层或智能对象；但 schema 必须从第一版起为这些图层类型保留稳定扩展位。

---

## 4. 方案对比

## 方案 A：继续以 ORA 为主工作格式，只做返回链路 UI 优化

**效果/用途**：用户体感会改善，因为返回时不再阻塞 UI，但底层仍然在后台同步 ORA。  

**优点**：

1. 改动范围最小。
2. 可以快速改善返回 artboard 体感。
3. 对当前文件体系侵入最小。

**缺点**：

1. ORA 仍然是全量重打包，保存成本不变。
2. 自动保存、checkpoint、崩溃恢复仍然要围绕外部文件思维打补丁。
3. artboard / canvas / preview 的结构性问题不会消失。

**结论**：适合快速修体验，不适合作为长期主路线。

## 方案 B：统一 `.sutu` 工作格式，但 artboard 继续独立外部文件

**效果/用途**：canvas 进 `.sutu`，artboard 先继续 `.sutuboard`。  

**优点**：

1. 能先解决 canvas 热保存问题。
2. 迁移范围比完全大一统更小。

**缺点**：

1. 仍会保留 board 与 canvas 跨文件同步问题。
2. 仍需要维护 preview 外挂资产与状态协调。
3. 不是最终架构，后续还得再合并一次。

**结论**：中间态价值有限，不推荐。

## 方案 C：统一 `.sutu` 单文件工作格式，canvas 与 artboard 一起进入容器（推荐）

**效果/用途**：一个 `.sutu` 文件包含完整项目工作状态。  

**优点**：

1. 架构最统一。
2. 保存、恢复、preview、checkpoint、外部同步都可围绕一个 head 模型组织。
3. 最符合当前 artboard 尚在研发中的阶段，避免反复返工。
4. 最适合 tile 粒度增量持久化与低延迟返回体验。

**缺点**：

1. 初期设计压力更大。
2. 需要一次性定义更清楚的 schema 和状态语义。

**结论**：采用。

---

## 5. 推荐架构：统一 `.sutu` 工作文件

## 5.1 格式定义

建议新增桌面主工作文件扩展名：

- `.sutu`

其语义是：

1. Sutu 原生工作项目文件。
2. 面向高频保存、崩溃恢复、低延迟切换。
3. 单文件容器，内部使用 SQLite。

其与其他格式的关系应固定为：

1. `.sutu`：主工作格式
2. `.ora`：交换格式、兼容格式、手动导出
3. `.psd`：兼容导入导出格式

不要再让 `.ora` 承担“返回时即时同步主文件”的角色，否则性能目标和格式职责会继续冲突。

## 5.2 核心原则

统一工作文件需要遵守以下原则：

1. **工作状态优先**
   `.sutu` 的职责是可靠、快速地保存当前工作状态，而不是成为第三方可交换容器。
2. **tile 是最小持久化单位**
   v1 不做 dirty pixel；最小落盘单位为 tile。
3. **head-based 提交**
   任何一次返回、自动保存或手动保存都应对应一个明确的 commit/head 更新。
4. **UI 与持久化解耦**
   界面更新不等待后台持久化完成。
5. **外部格式异步化**
   ORA/PSD 同步不阻塞主工作流。
6. **源语义数据与渲染缓存分离**
   `.sutu` 不能只保存最终像素结果；任何未来可编辑的高阶图层都必须有自己的源语义数据，tile/blob 体系只承担渲染缓存职责。
7. **layer 是 stack node，不等于 raster bitmap**
   raster 只是图层类型之一；text、adjustment、group、mask 等都必须被视为一等 stack node。
8. **v1 raster-first，schema non-raster-ready**
   首版实现可以只先打通 raster 主线，但 schema 设计不能假设“所有 layer 都直接拥有像素 tile 作为唯一真相”。

## 5.3 并发与事务原则

`.sutu` 既然采用 SQLite，就必须在方案层面明确并发模型，而不能等实现时再补救。  
v1 建议冻结以下规则：

1. **SQLite 必须开启 WAL**
   目标是允许前台只读查询与后台写入并发进行，避免普通 rollback journal 模式下的广泛阻塞。
2. **所有写入通过单写队列串行化**
   v1 不做多 writer 竞争；所有 autosave、return commit、GC、外部同步状态更新都进入同一写队列。
3. **设置明确的 `busy_timeout`**
   避免瞬时锁竞争直接报错，给后台队列短暂重试窗口。
4. **一次 commit 对应一次数据库事务**
   dirty tile、preview、commit 记录、head 更新必须在同一事务内完成，避免出现“preview 已更新但 head 未推进”的半提交状态。
5. **前台不等待冷路径事务**
   UI 只依赖前台内存状态和成功推进的逻辑 head，不同步等待 GC、VACUUM、外部导出同步。

---

## 6. `.sutu` 数据模型 v1

## 6.1 顶层实体

建议冻结以下顶层实体：

1. `project_meta`
2. `artboards`
3. `artboard_items`
4. `canvases`
5. `layers`
6. `raster_layers`
7. `text_layers`
8. `adjustment_layers`
9. `layer_masks`
10. `tile_blobs`
11. `layer_tile_heads`
12. `previews`
13. `commits`
14. `commit_changed_tiles`
15. `external_sync_targets`

这组实体不是为了“数据库看起来完整”，而是为了把当前分散在：

- board JSON
- preview txt
- canvas ORA
- workspace checkpoint

这些不同语义里的信息收束到同一套可事务化管理的模型中。

### 6.1.1 扩展模型：源语义层与渲染缓存层

为了支持未来的 Photoshop 类高阶图层，`.sutu` 必须从 v1 起采用双层模型：

1. **源语义层（source-of-truth）**
   - 记录图层真正的可编辑定义
   - 例如 raster 内容、text 内容与样式、adjustment 参数、mask 关系、clipping 关系
2. **渲染缓存层（materialized render cache）**
   - 记录当前图层或节点图计算后的 tile 结果
   - 用于快速显示、快速返回、快速恢复

这条约束非常关键，因为：

1. 文字图层的“真相”是文本内容和排版样式，不是最终像素。
2. 调整图层的“真相”是调整类型和参数，不是它影响下方图层后的结果像素。
3. 如果 v1 把 tile 当成所有图层的唯一真相，未来扩 text/adjustment 会面临结构性重构。

## 6.2 `project_meta`

职责：记录项目级别信息。

建议字段：

- `project_id`
- `schema_version`
- `created_at_ms`
- `updated_at_ms`
- `app_version`
- `project_title`
- `active_artboard_id`
- `last_opened_canvas_id`
- `last_commit_id`

## 6.3 `artboards`

职责：记录 artboard 空间本身。

建议字段：

- `artboard_id`
- `name`
- `viewport_scale`
- `viewport_offset_x`
- `viewport_offset_y`
- `background_style`
- `created_at_ms`
- `updated_at_ms`

首期只支持一个主 artboard 也没问题，但 schema 上不要把单 artboard 写死。

## 6.4 `artboard_items`

职责：记录某个 canvas 在 artboard 上的布局与展示属性。

建议字段：

- `item_id`
- `artboard_id`
- `canvas_id`
- `z_index`
- `transform_x`
- `transform_y`
- `transform_scale`
- `document_width`
- `document_height`
- `document_dpi`
- `preview_blob_id`
- `preview_cache_key`
- `selected`
- `created_at_ms`
- `updated_at_ms`

注意：

1. `document_width/height/dpi` 是 item 的显示元数据镜像，便于 artboard 不打开 canvas 也能直接布局。
2. `preview_blob_id` 指向预览图二进制，不再使用 txt data URL。

## 6.5 `canvases`

职责：记录 canvas 文档头信息。

建议字段：

- `canvas_id`
- `name`
- `width`
- `height`
- `dpi`
- `active_layer_id`
- `layer_order_version`
- `current_commit_id`
- `last_saved_at_ms`
- `dirty_revision`
- `created_at_ms`
- `updated_at_ms`

## 6.6 `layers`

职责：记录图层元数据。

建议字段：

- `layer_id`
- `canvas_id`
- `layer_order`
- `name`
- `layer_type`
- `source_kind`
- `source_payload_ref`
- `visible`
- `locked`
- `opacity`
- `blend_mode`
- `offset_x`
- `offset_y`
- `is_background`
- `mask_ref`
- `clip_group_id`
- `render_cache_revision`
- `revision`
- `created_at_ms`
- `updated_at_ms`

这里要明确：

1. `layers` 是统一图层头表，不负责承载某种图层的全部源数据。
2. `layer_type` 至少需要可扩展到：
   - `raster`
   - `text`
   - `adjustment`
   - `group`
   - `mask`
3. `source_kind/source_payload_ref` 用于把 layer 头与具体 source 表关联起来。
4. `render_cache_revision` 用于标记当前 layer 的缓存是否失效，而不是把 tile 当作唯一真相。

v1 可以继续只重点实现 raster layer 主线，但 schema 不能把未来 text/adjustment layer 的路径堵死。

### 6.6.1 `raster_layers`

职责：记录 raster 图层源数据。

v1 建议字段：

- `layer_id`
- `content_kind`
- `current_content_ref`
- `created_at_ms`
- `updated_at_ms`

说明：

1. 对 raster layer 来说，源数据最终仍可由 tile/blob 表达。
2. 但表意上应把它归入 source 层，而不是让 `layers` 直接等于缓存。

### 6.6.2 `text_layers`

职责：为未来文字图层保留一等 source payload。

建议字段：

- `layer_id`
- `text_content`
- `font_family`
- `font_postscript_name`
- `font_size`
- `font_weight`
- `letter_spacing`
- `line_height`
- `paragraph_style`
- `text_box`
- `transform_matrix`
- `fill_style`
- `stroke_style`
- `layout_engine_version`
- `created_at_ms`
- `updated_at_ms`

说明：

1. 文字图层的真相是文本与排版样式。
2. tile 只保存文字排版后的渲染缓存。
3. 未来若做字体嵌入、路径文字、竖排、富文本，都应在这一路上扩展，而不是反推像素。

### 6.6.3 `adjustment_layers`

职责：为未来调整图层保留一等 source payload。

建议字段：

- `layer_id`
- `adjustment_type`
- `params_json`
- `target_scope`
- `clip_to_below`
- `param_revision`
- `created_at_ms`
- `updated_at_ms`

说明：

1. 调整图层的真相是“操作类型 + 参数”，不是结果像素。
2. tile 只缓存该调整节点在当前依赖关系下的输出结果。
3. 未来若支持 `levels/curves/hue-saturation/gradient-map` 等，都应走这一路。

### 6.6.4 `layer_masks`

职责：表达图层蒙版、矢量蒙版或后续的裁剪关系。

建议字段：

- `mask_id`
- `owner_layer_id`
- `mask_type`
- `source_payload_ref`
- `visible`
- `enabled`
- `created_at_ms`
- `updated_at_ms`

说明：

1. text/adjustment/group layer 都可能需要 mask。
2. 先把 mask 作为一等对象抽出来，比把它硬塞进 raster path 更稳。

## 6.7 `tile_blobs`

职责：存渲染缓存 tile 二进制内容。

建议字段：

- `blob_id`
- `codec`
- `width`
- `height`
- `content_hash`
- `byte_length`
- `payload`
- `created_at_ms`

说明：

1. `codec` v1 推荐：
   - `raw_rgba_zstd`
   - 预留后续 `delta_rgba_zstd`
2. `content_hash` 用于去重和 GC。
3. `payload` 是实际 tile 数据。
4. `tile_blobs` 是缓存层，不是所有图层类型的唯一真相。

## 6.8 `layer_tile_heads`

职责：表示某个 layer 或节点在当前 head 下每个 tile 坐标指向哪个缓存 blob。

建议字段：

- `canvas_id`
- `layer_id`
- `tile_x`
- `tile_y`
- `blob_id`
- `commit_id`
- `updated_at_ms`

这是 v1 最关键的缓存表。  
它把“当前可显示结果”从“整层一张 PNG”改成了“tile 头指针集合”。

要特别强调：

1. 对 raster layer，它可以直接接近源数据表达。
2. 对 text/adjustment layer，它只是 materialized render cache。
3. 因此 schema 和代码都不能把 `layer_tile_heads` 误用为所有 layer type 的 source-of-truth。

索引要求在 v1 就应冻结：

1. `(canvas_id, layer_id, tile_x, tile_y)` 联合唯一索引
2. `(commit_id)` 辅助索引
3. 如后续有按视口批量读取需求，再增加 `(canvas_id, tile_y, tile_x)` 读取优化索引

这里不建议在 v1 把 tile map 改成整行 JSON 稀疏结构。原因是：

1. 逐 tile 更新和去重更难做增量 upsert。
2. 查询和 GC 的可观察性更差。
3. 显式行模型更利于后续做 profiling、调试和损坏修复。

## 6.9 `previews`

职责：存 artboard item preview 或 canvas thumbnail。

建议字段：

- `preview_id`
- `owner_kind`：`artboard_item | canvas_thumbnail`
- `owner_id`
- `codec`
- `width`
- `height`
- `payload`
- `updated_at_ms`

建议：

1. v1 preview 可以用 `webp_lossless` 或 `png`
2. 这是冷路径数据，不需要与 tile 主编码一致

## 6.10 `commits`

职责：记录可恢复提交点。

建议字段：

- `commit_id`
- `project_id`
- `reason`
- `parent_commit_id`
- `created_at_ms`
- `active_artboard_id`
- `active_canvas_id`
- `status`

`reason` 建议枚举：

- `return_commit`
- `autosave`
- `manual_save`
- `import_open`
- `export_sync`
- `crash_recovery`

## 6.11 `commit_changed_tiles`

职责：记录某次 commit 修改了哪些 tile。

建议字段：

- `commit_id`
- `canvas_id`
- `layer_id`
- `tile_x`
- `tile_y`
- `blob_id`

这张表的价值在于：

1. 后续做 GC 和差异分析。
2. 为未来更深的历史优化预留信息。

---

## 6.12 特殊 tile 语义

为降低数据库体积和 CPU 开销，v1 应从一开始就支持三类特殊 tile：

1. **empty tile**
   - 完全透明
   - 不写实际 payload
   - `blob_id` 可为 `NULL` 或引用固定空 blob
2. **solid-color tile**
   - 单一颜色且无像素变化
   - 记录 `solid_color_value`
   - 跳过完整 payload 与复杂 hash
3. **normal tile**
   - 走 `raw_rgba_zstd`

这样可以显著减少：

1. 大量空白图层区域的存储成本
2. 纯背景层或大色块区域的编码成本
3. commit 期间的 hash 计算负担

边缘 tile 规则也应明确冻结：

1. 边缘 tile 仍按标准 `256x256` 逻辑块处理
2. 超出画布边界部分按透明填充
3. hash 与编码均针对标准化后的 tile 数据执行

这样能保证：

1. 去重规则稳定
2. 边缘 tile 与普通 tile 共用同一读写逻辑
3. 不引入“可变尺寸 tile blob”带来的 schema 分支

---

## 7. Tile 持久化与压缩策略

## 7.1 为什么不建议 v1 直接用 HEIC / AVIF / 视频系无损编码

虽然 HEIC / AVIF 这类编码在压缩率上可能优于 PNG 或 WebP，但对于 Sutu 的主工作文件 v1，不建议作为 tile 主编码，原因如下：

1. **热路径优先级不对**
   当前第一目标是低延迟 return/autosave，不是最小文件体积。
2. **编码延迟更高**
   频繁保存的小 tile 更看重编码时间和事务稳定性。
3. **小块 tile 场景收益不稳定**
   绘画 tile 常有透明区、大面积纯色和局部笔触，小块尺寸下视频系编码优势不一定稳定兑现。
4. **跨平台实现成本更高**
   未来还要覆盖 Windows、Web、iPad，视频系无损编码在多平台一致性、依赖和调试成本上都更重。

## 7.2 v1 推荐编码：`raw RGBA + zstd`

推荐理由：

1. 编码和解码链简单，易做稳定实现。
2. 对小 tile 的时延更可控。
3. 透明度和像素一致性最好验证。
4. 后续可自然扩展到：
   - `delta + zstd`
   - `raw + lz4`
   - 后台 compact codec

建议把编码参数也写死到 v1 contract 中：

```ts
interface SutuTileCodecV1 {
  codec: 'raw_rgba_zstd';
  tileSize: 256;
  zstdLevel: 3;
  alphaModel: 'straight';
}
```

说明：

1. `zstdLevel` 建议先固定在 `3`，优先取编码时延与压缩率的平衡点。
2. `alphaModel` 必须显式冻结，建议 v1 保持 `straight alpha`，避免与现有 CPU/GPU 混合语义出现额外转换成本。

建议先固定 tile 尺寸：

- `256x256`

理由：

1. 与脏区局部更新粒度匹配较好。
2. 每块原始 RGBA 数据约 256 KiB，zstd 后通常可接受。
3. 后续如果需要，可以通过 schema version 升级支持其他 tile 尺寸。

## 7.2.1 热路径硬约束（必须写死）

以下约束必须视为 `.sutu` v1 contract 的一部分，而不是“实现建议”：

1. `.sutu` active save/load 主热路径禁止把整层 `PNG / WebP / JPEG` 作为 raster transport payload 或中间交换格式。
2. `tile_blobs` 的 storage codec 固定为 `raw_rgba_zstd`；transport codec 可以演进，但必须与 storage codec 分层定义，禁止再次混成一个字段模型。
3. `preview / thumbnail` 属于冷路径派生物，允许 `webp_lossless` 或 `png`，但不得成为 `active head` 推进、dirty commit 或 canvas hydrate 的前置依赖。
4. `metadata-only` commit 在 contract 层必须允许完全省略 raster payload；`writeMode = none` 时仍构建全量 managed snapshot / preview request，视为实现违约。
5. steady-state dirty commit 必须能直接消费 dirty tile 或等价的 tile-native payload；“整层 PNG decode 后再切 tile”只允许出现在 import / recovery / manual export / diagnostic fallback 等冷路径。
6. steady-state canvas load 必须直接返回前端可消费的 raster payload；“tile heads 重建整层 PNG 后再 hydrate”不得作为默认路径。
7. 若未来因兼容性保留 fallback，必须在 API 与实现中显式标记为 cold path，禁止 silent fallback 把热路径重新拖回整层图片编解码。

## 7.3 反压与提交合并

两阶段提交会天然引入后台写队列，因此必须从设计上定义反压机制。

如果后台写入速度慢于前台状态推进速度，系统不能无限堆积中间 commit。  
v1 建议：

1. 只保证最近逻辑 head 必达
2. 对连续的 autosave / return commit 中间态允许合并
3. 外部同步任务与主工作文件写入任务分队列，但共享统一优先级调度
4. 队列长度超过阈值时：
   - 合并中间 autosave
   - 丢弃已被更新 head 覆盖的旧 preview 任务
   - 延后 compact / VACUUM / 冷路径任务

原则：

1. 不牺牲当前工作状态正确性
2. 优先保活 UI 和当前 head
3. 允许冷路径任务滞后

## 7.4 冷路径图片编码

preview / thumbnail 不在热保存主链上，可以用：

1. `webp_lossless`
2. `png`

建议：

1. 先 `webp_lossless` 作为 preview
2. 保留 PNG fallback

---

## 7.5 文件膨胀、GC 与 VACUUM

采用 head-based blob 存储后，`.sutu` 文件天然会经历“增长快于回收”的阶段。  
仅删除逻辑引用并不会让 SQLite 文件物理变小，因此方案中必须提前定义：

1. **GC**
   - 删除未被任何 head / checkpoint / export task 引用的 blob
2. **空闲页回收**
   - 使用 `VACUUM` 或受控 `auto_vacuum`
3. **执行时机**
   - 关闭项目时
   - 手动导出完成后
   - 文件膨胀比超过阈值时
   - 后台空闲窗口期

v1 建议：

1. 默认不开 aggressive auto-vacuum，避免高频写入额外放大成本
2. 通过后台维护任务触发受控 VACUUM
3. 将 VACUUM 视为冷路径维护行为，绝不阻塞前台切换和热保存

---

## 8. 返回 artboard 的新交互模型

## 8.1 当前问题

当前返回链路是：

1. build snapshot
2. write project
3. update board state
4. persist board
5. clear state

这使得用户直到第 2 步结束前都拿不到最终更新后的 artboard 视觉反馈。

## 8.2 新模型：两阶段返回提交

建议把返回动作拆为两个阶段。

### 阶段 A：前台立即切换

1. 从当前 canvas 导出内存 snapshot 或 head 更新结果。
2. 立即计算新 preview。
3. 立即更新：
   - artboard item 尺寸
   - artboard preview
   - 当前 canvas head
   - 最近 viewport / selection
4. 立即切回 artboard。

这一步的完成条件是：

1. 用户已经看到最新 canvas 效果出现在 artboard。
2. UI 不再等待后台文件写入。

preview 生成策略也应在 v1 明确：

1. 优先直接从当前 GPU 最终结果做 downsample
2. 不从已落盘 tile 重新拼合生成 preview
3. preview 最大边建议固定在 `512px`，必要时允许升级到 `1024px`
4. 如果 preview 生成超过体验阈值（例如 100ms），则：
   - 先回退显示旧 preview 或低清 preview
   - 新 preview 后台补齐

### 阶段 B：后台持久化

后台异步执行：

1. 持久化 dirty tiles
2. 持久化 preview blob
3. 写入 commit 记录
4. 更新 project head
5. 如有需要，排队执行外部 ORA 同步

如果失败：

1. item 标记为 `unsynced`
2. 顶部 toast 显示失败
3. 提供 `retry persist` 或统一重试队列

## 8.3 快路径条件

新模型下应显式支持：

1. **zero-change fast path**
   - 文档未 dirty
   - 尺寸未变
   - preview 未过期
   - 直接切回，不写 tile，不改 head
2. **metadata-only path**
   - 只有尺寸或布局变动
   - 不写 layer tiles，只写 metadata 与 preview
3. **dirty-tile path**
   - 只写修改过的 tile

---

## 9. ORA / PSD 的角色重定义

统一工作格式落地后，文件菜单语义应调整为：

1. `Open...`
   - 支持打开 `.sutu`
   - 支持导入 `.ora/.psd`
2. `Save`
   - 对 `.sutu`：保存当前工作文件
   - 对导入自 `.ora/.psd` 的临时项目：默认提示保存为 `.sutu`
3. `Export As ORA`
4. `Export As PSD`
5. 可选：`Sync To Source ORA`

原则：

1. 不再默认把外部 ORA 视为权威工作文件。
2. 外部格式同步是显式兼容动作，不是热路径责任。

---

## 10. 实施阶段

## Phase 0：冻结设计与文件语义

目标：

1. 冻结 `.sutu` 扩展名与对外语义。
2. 冻结 SQLite schema v1。
3. 冻结 ORA/PSD 与 `.sutu` 的角色边界。
4. 冻结 layer header、source tables、render cache 三者之间的职责边界。

产出：

1. 本设计文档定稿
2. schema 草图
3. 用户可见菜单和状态语义草图
4. text/adjustment layer 扩展约束清单

## Phase 1：最小可用 `.sutu` 容器

目标：

1. 新建 `.sutu` 文件
2. 写入 project_meta、artboard、canvas、layer 基础表
3. 支持单 canvas + 单 artboard 的基本读写
4. 在代码结构中落地 `layers -> source tables -> render cache` 的基本分层

不做：

1. 不接入完整 UI
2. 不接入 ORA 导入导出
3. 不做复杂 GC

## Phase 1.5：文件锁与崩溃恢复基础设施

目标：

1. 冻结单实例/多实例打开语义
2. 建立项目打开状态标记与崩溃恢复入口
3. 建立 SQLite 打开选项、WAL、busy timeout、文件锁策略

v1 建议简化为：

1. 一个 `.sutu` 文件同一时刻只允许一个进程写入
2. 若检测到已被其他实例打开，则提示只读或拒绝打开
3. 项目打开时写入 “open session” 状态；正常关闭时清除
4. 下次启动若发现残留 open session，则走 crash recovery 流程

## Phase 2：tile 持久化 v1

目标：

1. 让 raster layer 以 tile 粒度落盘
2. 支持 dirty tile 写入
3. 支持 preview blob 存储

关键任务：

1. 统一 dirty tile 采集接口
2. 建立 tile blob 和 head 更新事务
3. 建立 preview 二进制写入
4. 明确 raster source 与 render cache 的边界，避免后续 text/adjustment 被硬绑到 raster path

## Phase 2.5：性能压测与大文件验证

目标：

1. 在进入完整 UI 接入前验证 schema 与写队列设计不会在大文件场景下失效
2. 量化 tile 数量、写队列长度、GC 和 preview 生成的上限表现

测试场景建议至少覆盖：

1. 1000+ tile 的反复 dirty/commit
2. 8K 画布、多图层项目
3. 高频 autosave 与 return commit 交错
4. 大量空 tile / 大色块 tile / 高频局部改动混合场景

## Phase 3：artboard / canvas 切换接入

目标：

1. return-to-artboard 改为前台立即切换
2. artboard 直接读取 `.sutu` 内部 preview / metadata
3. canvas 进入优先从 `.sutu` 当前 head 恢复

关键任务：

1. 重构 `returnCommit` 状态机
2. 明确 `unsynced` 和失败补偿状态
3. 打通 zero-change fast path

## Phase 4：ORA/PSD 导入导出桥接

目标：

1. 从 ORA/PSD 导入到 `.sutu`
2. 从 `.sutu` 导出 ORA/PSD
3. 可选支持手动同步回外部源文件

## Phase 5：checkpoint / compact / GC

目标：

1. 为 `.sutu` 增加 checkpoint 管理
2. 对未引用 tile blob 做 GC
3. 后台 compact 冷数据

---

## 11. 风险与缓解

## 11.1 风险：首版 schema 过重

缓解：

1. v1 先只支持 raster layer 主线。
2. 复杂扩展位预留，但不要求首版全部落地。

## 11.1.1 风险：v1 实现偷懒后把 schema 固化成“只有 raster”

缓解：

1. `layers` 只做头表，不承载全部 source 真相。
2. `text_layers/adjustment_layers/layer_masks` 在 schema 上先占位，即使 v1 不接 UI。
3. code review 时把“tile 是否被误当成唯一真相”列为单独检查项。

## 11.2 风险：UI 已切回，但后台保存失败

缓解：

1. item 明确显示 `unsynced`
2. 提供重试
3. 下次打开项目时优先恢复最后成功 commit

## 11.3 风险：SQLite 锁竞争与后台写入阻塞

缓解：

1. WAL + `busy_timeout`
2. 单写队列串行化所有写操作
3. 前后台读写分离
4. 冷路径维护任务降优先级

## 11.4 风险：数据库膨胀与磁盘碎片

缓解：

1. 首版就设计 GC
2. 设定膨胀阈值和受控 VACUUM 触发条件
3. 避免把 VACUUM 放到热路径中

## 11.5 风险：tile 持久化侵入现有 GPU 主链路

缓解：

1. 只在 stroke commit / return commit 的稳定边界取 dirty tiles
2. 不让数据库访问进入实时笔触热路径

## 11.6 风险：preview 生成本身变成新的卡点

缓解：

1. 优先从 GPU 最终结果直接 downsample
2. preview 超时后允许退化为异步刷新
3. 旧 preview 可临时兜底

## 11.7 风险：ORA/PSD 用户心智变化

缓解：

1. 明确文案：`.sutu` 是工作文件，ORA/PSD 是兼容导出
2. 导入 ORA/PSD 后第一次保存默认走 `.sutu`

## 11.8 风险：多实例同时打开同一 `.sutu`

缓解：

1. v1 明确采用单 writer、单进程写入约束
2. 检测到冲突时给出明确提示
3. 后续若确有需要，再单独设计多实例协同语义

---

## 11.9 崩溃恢复流程

崩溃恢复不应只停留在“可以恢复”这一级抽象，需要定义基本流程：

1. 打开 `.sutu` 时检查：
   - 最近 open session 是否正常关闭
   - 当前 head 与最近 autosave / checkpoint 是否一致
2. 若检测到异常退出：
   - 默认恢复到最近成功 commit
   - 若存在更新的 autosave head，则提示是否恢复
3. 若数据库结构损坏：
   - 提供只读诊断模式
   - 尝试回退到最近完整 checkpoint
   - 必要时允许导出可恢复的 canvas/head 信息

---

## 12. 验收标准

## 12.1 体验验收

1. 从 dirty canvas 返回 artboard 时，artboard 视图先于后台持久化完成显示。
2. 零改动来回切换具备稳定 fast path。
3. artboard 首屏不再依赖外部 ORA 子文件加载。
4. preview 生成不会稳定成为新的主线程卡点。

## 12.2 存储验收

1. 单次笔触返回只写 dirty tiles，而不是整层整包重写。
2. preview 作为二进制 blob 存储，不再以 txt data URL 落地。
3. `.sutu` 文件在异常退出后可以恢复到最近成功 commit。
4. 持续写入后文件体积增长可被 GC/VACUUM 控制，不出现长期不可回收膨胀。
5. schema 可以表达非 raster 图层的 source payload，而无需推翻 tile/cache 主结构。

## 12.3 正确性验收

1. `.sutu -> ORA export -> ORA import` 在文档尺寸、图层顺序、基础属性上保持一致。
2. tile 级保存不会引入像素错误或透明度偏差。
3. 后台保存失败时，用户能感知且可补偿。
4. 单文件多实例冲突时行为明确且可预测。
5. 未来新增 text/adjustment layer 时，不需要把 `layer_tile_heads/tile_blobs` 从缓存层改造成唯一真相层。

---

## 13. 推荐下一步

建议下一步不是直接开写全部实现，而是先做三件高价值准备工作：

1. 冻结 `.sutu` schema 草案并补一份表结构设计文档。
2. 先重构 `return-to-artboard` 为“前台切换、后台持久化”的状态机，哪怕底层还临时继续写 ORA，也先把交互语义改对。
3. 并行做一个最小 `.sutu` 原型，验证：
   - 单 canvas
   - 单 layer
   - 单 tile 写入和恢复

下一份 schema 详细设计文档中，应把以下内容一并冻结：

1. `layers` 头表与 `raster_layers/text_layers/adjustment_layers/layer_masks` 的关系
2. text layer 的最小 source payload 字段集合
3. adjustment layer 的最小参数模型与失效规则入口
4. render cache 失效与重建如何不污染 source-of-truth 语义

这份详细 schema 设计现已落在：

1. [2026-04-14-sutu-sqlite-schema-design.md](./2026-04-14-sutu-sqlite-schema-design.md)

这样可以先把最大的体验风险和最大的存储风险分别验证，再进入完整迁移。
