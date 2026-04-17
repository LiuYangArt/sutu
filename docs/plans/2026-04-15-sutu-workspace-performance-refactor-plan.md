> 日期：2026-04-15  
> 状态：Draft v1，待执行  
> 计划置信度：0.95（高）  
> 关联文档：[2026-04-13-unified-sutu-workspace-format-plan.md](./2026-04-13-unified-sutu-workspace-format-plan.md) [2026-04-14-sutu-sqlite-schema-design.md](./2026-04-14-sutu-sqlite-schema-design.md) [2026-04-15-sutu-p25-workspace-benchmark.md](../postmortem/2026-04-15-sutu-p25-workspace-benchmark.md)  
> 一句话结论：`.sutu` 设计文档并没有要求热路径走整层 PNG；当前卡顿来自实现把“工作格式存储 codec”“前后端传输 codec”“导出交换格式”混成了一条 PNG snapshot 链，需要按 transport/storage/export 三层重新切开。  

---

## 1. 问题定义

当前 `.sutu` 桌面链路的体验不合格，主要体现在三个场景：

1. artboard 中仅移动 canvas 排布位置，保存仍有明显卡顿。
2. `canvas -> artboard` 返回提交明显慢。
3. `artboard -> canvas` 进入加载也明显慢。

P2.5 benchmark 已经证明，当前问题不应继续笼统归因于 “SQLite 单文件格式慢”。
真正的核心问题是：

1. `metadata-only` 场景里，前端仍然准备大体积 request payload。
2. `dirty-tile` 场景里，Rust 仍然先从整层 PNG 解码，再回切 tile。
3. canvas load 场景里，Rust 仍然在做 `baseline PNG + tile heads -> 重建 layer PNG` 的中间转换。

也就是说，当前实现虽然已经把 **落盘结构** 做成了 tile-backed，但 **热路径** 仍然不是 tile-native。

---

## 2. 回答：PNG 是 `.sutu` 设计文档要求的吗

不是。

设计文档对 v1 主热路径的原始要求其实非常明确：

1. [2026-04-13-unified-sutu-workspace-format-plan.md](./2026-04-13-unified-sutu-workspace-format-plan.md) 已明确写出：v1 的 tile 主编码优先 `raw RGBA + zstd`，目标是低延迟和事务稳定，而不是极限压缩率。
2. [2026-04-14-sutu-sqlite-schema-design.md](./2026-04-14-sutu-sqlite-schema-design.md) 已明确写出：普通 `tile_blobs` 使用 `raw_rgba_zstd`。
3. 同一组设计文档只在 preview 上给了 `webp_lossless` 或 `png` 的空间，并明确把 preview 归类为冷路径数据，而不是主热路径编码。
4. schema 设计里对 raster dirty commit 的描述是：单事务写 `tile_blobs`、`layer_tile_heads`、`commit_changed_tiles`、`commits`、`project_heads`，而不是“先写整层 PNG，再从 PNG 切 tile”。

结论：

1. **设计文档允许 preview 用 PNG。**
2. **设计文档没有要求 layer hot path 用整层 PNG。**
3. **当前 `layerPngBytes / thumbnailPngBytes / flattenedPngBytes` 这条热路径，属于实现阶段沿用 `ProjectDataV2` 导出契约形成的中间态，不是 `.sutu` 设计本意。**

---

## 3. 为什么会跑出这个 PNG 链路

当前 PNG 链路，本质上是三个原本应该分离的概念被揉成了一个字段模型：

1. **工作格式存储 codec**
   `.sutu` 数据库内部真正用于增量保存的 codec。
2. **前后端 transport codec**
   canvas/renderer 与 Rust IPC 之间交换像素数据的 codec。
3. **导出交换格式 codec**
   ORA/PSD/PNG/WebP 这类对外文件或中间导出的 codec。

当前实现的问题在于：

1. `ProjectDataV2` 天然带的是 `layerPngBytes / thumbnailPngBytes / flattenedPngBytes`。
2. artboard return commit 复用了这个 snapshot contract。
3. `.sutu` 保存又直接复用了 artboard snapshot contract。
4. 结果是 `.sutu` 热路径被迫先生成整层 PNG，再进入 SQLite/tile 逻辑。

换句话说，现在不是 `.sutu` 需要 PNG，而是 **现有前后端 snapshot contract 只会说 PNG 这门语言**。

这也是为什么旧 PSD Rust 解码图层传前端走 `LZ4/RGBA` 体感更好：

1. 那条链路已经把 transport codec 和导出/交换格式分开了。
2. 它传的是更贴近渲染消费端的像素块，而不是一个额外的整层 PNG 中间格式。

---

## 4. 当前实现偏差

当前偏差可以明确分成四类。

### 4.1 metadata-only save 仍携带重 payload

当前即便：

1. `managedSnapshotWriteMode === 'none'`
2. `previewWriteMode === 'none'`

前端仍然会：

1. 解码全部 preview data URL。
2. 把全部 `managedSnapshots` 放进 save request。
3. 让 IPC 去序列化大量本次根本不需要写入的数据。

这直接导致 “只移动 artboard 排布也卡”。

### 4.2 dirty-tile save 不是 tile-native

当前 dirty save 的真实链路是：

1. 前端导出整层 `layerPngBytes`
2. IPC 传给 Rust
3. Rust 从 PNG decode 成 RGBA
4. Rust 再按 dirty tile 坐标切 `256x256`
5. Rust 才把 tile blob 按 `raw_rgba_zstd` 落库

因此，当前 `dirty_tile_collect_ms` 才会远大于 `dirty_tile_write_ms`。

### 4.3 load path 仍在重建 layer PNG

当前读取 canvas snapshot 时，如果有 tile heads：

1. Rust 会先把 baseline layer PNG 解码到全画布 RGBA。
2. 再 overlay tile heads。
3. 再把结果重新裁成 layer PNG。
4. 再把 PNG 交给前端 hydrate。

这让加载链路同样被 PNG 中间格式拖慢。

### 4.4 artboard interaction state 和 durable state 混在一起

当前 artboard 的 move / pan / zoom 过程中：

1. durable board state 被高频改写。
2. autosave/persist 触发也跟着高频抖动。
3. React tree rerender 和 save request build 容易被捆在一起。

这会放大 metadata-only save 的体感问题。

---

## 5. 重构目标

本轮重构目标不是“把 PNG 全部消灭”，而是把 PNG 限制在它合理的边界。

### 5.1 目标边界

1. **preview 可以继续是 PNG 或 WebP**。
2. **对外导出可以继续是 PNG / ORA / PSD**。
3. **`.sutu` 热保存 transport 不应再依赖整层 PNG。**
4. **`.sutu` dirty-tile storage 继续使用 `raw_rgba_zstd`。**

### 5.2 目标原则

1. storage codec、transport codec、export codec 三层分离。
2. metadata-only save 只传 metadata。
3. dirty return commit 只传 dirty tile 或等价的 tile-native payload。
4. canvas load 直接返回前端可消费的 raster payload，而不是先重建 layer PNG。
5. artboard interaction 期间只写 transient state，结束时再 commit durable state。

### 5.3 需要写死的红线

以下红线不应再只写成“建议”，而要写成明确的 MUST / MUST NOT：

1. .sutu save/load 热路径 MUST NOT 依赖整层 PNG / WebP / JPEG 作为 raster transport contract。
2. ProjectDataV2.layerPngBytes / thumbnailPngBytes / flattenedPngBytes MUST NOT 再作为 .sutu 热路径 contract 复用。
3. metadata-only save MUST 允许完全省略 raster payload，且 request size MUST 与 metadata 规模同阶。
4. dirty commit MUST 直接消费 dirty tile 或 tile-native raster payload；整层 PNG decode 回切只可作为显式冷路径 fallback。
5. canvas load MUST 直接输出前端可消费 raster payload；重建 layer PNG MUST NOT 作为 steady-state 默认路径。
6. preview / thumbnail codec 仅限冷路径派生物，MUST NOT 反向影响 active head 推进。
7. 任何 fallback 只要进入热路径 benchmark，就必须被单独计数并暴露，禁止 silent fallback。

---

## 6. 推荐的新分层模型

## 6.1 Storage Codec

数据库内部继续沿用：

- `raw_rgba_zstd`

理由：

1. 这是现有 `.sutu` 设计已经冻结的方向。
2. 对 tile blob 的长期存储、去重、GC、hash 和稳定性更合适。
3. 不需要因为 transport 优化，就推翻 storage schema。

## 6.2 Transport Codec

新增独立的热路径 transport contract，不再复用 `ProjectDataV2` 的 PNG 字段。

建议分两类：

1. **metadata transport**
   只传 board/item/canvas/layer header，不带 raster bytes。
2. **raster transport**
   只在需要时传 raster payload，优先传 dirty tile 或 tile-native payload。

建议 v1 transport payload 支持：

1. `none`
2. `dirty_tiles_raw_rgba`
3. `dirty_tiles_lz4_rgba`
4. `full_layer_raw_rgba_lz4` 仅作为过渡/兜底冷路径

这里要明确：

1. transport codec 不必等于 storage codec。
2. transport 优先低 CPU 延迟和低序列化成本。
3. 如果现有旧 PSD 路径的 `LZ4/RGBA` 已经更成熟，优先复用那条 transport 思路，而不是继续在热路径上坚持 PNG。

## 6.3 Export Codec

以下继续保留在 export/cold path：

1. ORA
2. PSD
3. PNG
4. WebP

这些不再参与 `.sutu` 高频 autosave / return commit 的主热路径。

---

## 7. 具体重构方案

## 7.1 Workstream A: metadata-only slim save path

目标：让 “只移动 artboard 排布” 的保存 request 退化成真正的小 request。

改动原则：

1. `managedSnapshotWriteMode === 'none'` 时，不再把 `managedSnapshots` 全量塞进 request。
2. `previewWriteMode === 'none'` 时，不再解码 preview，不再把 preview payload 塞进 request。
3. Rust save command 对缺省字段按 write mode 解释，而不是默认要求全量 payload 常驻。

预期收益：

1. artboard 排布移动卡顿明显下降。
2. metadata-only autosave 的 IPC 负担显著下降。
3. request JSON size 应从 MB 级降到 KB 级。

## 7.2 Workstream B: tile-native dirty return commit

目标：把 `canvas -> artboard` 返回提交从“整层 PNG 中间态”改成“dirty tile 直通”。

改动原则：

1. canvas runtime 维护每层 dirty tile 的可导出 payload。
2. return commit 只抓当前 dirty tile 集，而不是整层 snapshot PNG。
3. Rust 直接把 dirty tile transport payload 转成 `tile_blobs` 和 `layer_tile_heads`。
4. 整层 layer baseline PNG 不再作为 dirty save 的输入前提。

建议实现步骤：

1. 先保留当前 layer PNG snapshot 作为 cold fallback。
2. 新增 `dirtyTilePayloadByLayer` transport contract。
3. 当 dirty tile payload 可用时，完全跳过 `decode whole layer PNG -> extract tile`。
4. 当 dirty tile payload 不可用时，才退回旧路径。

预期收益：

1. `dirty_tile_collect_ms` 从主瓶颈降为次要成本。
2. `canvas -> artboard` 返回提交体感明显改善。
3. `.sutu` 终于从 tile-backed 进入 tile-native 热路径。

## 7.3 Workstream C: load path direct raster transport

目标：把 `artboard -> canvas` 的加载从“Rust reconstruct PNG”改成“直接返回前端可消费 raster payload”。

改动原则：

1. Rust 不再把 tile heads 重新组装成 layer PNG 作为唯一输出。
2. load API 直接返回 layer shell + raster transport payload。
3. 前端 canvas hydration 直接吃 tile/native raster payload。
4. layer PNG 重建仅保留给对外导出或兼容冷路径。

建议实现顺序：

1. 先做 canvas open shell 和 raster payload 分离。
2. 再让前端 loader 支持 tile/native hydrate。
3. 最后收缩 Rust 的 `reconstruct layer PNG` 路径，仅保留冷路径。

预期收益：

1. `artboard -> canvas` 进入速度提升。
2. 8K snapshot load 会明显受益。
3. Rust 和前端之间减少一次整层 PNG 中间转换。

## 7.4 Workstream D: artboard transient interaction state

目标：解决 “移动排布时还没落盘就先卡” 的交互层放大器。

改动原则：

1. pointer move / pan / zoom 期间只改 transient interaction state。
2. pointer up 或 interaction settle 时再一次性 commit 到 durable board state。
3. autosave 只盯 durable state，不盯 transient move。
4. 拖动过程中尽量避免整棵 board rerender 和 save reset 抖动。

预期收益：

1. artboard move/pan/zoom 更平滑。
2. metadata-only save 次数显著减少。
3. 交互卡顿和保存卡顿不再互相放大。

## 7.5 Workstream E: instrumentation 和 benchmark 继续细化

目标：避免下一轮又把“格式设计问题”和“某个实现路径问题”混在一起。

新增 benchmark 维度：

1. request build bytes
2. IPC serialize / deserialize ms
3. front-end snapshot export ms
4. transport decode ms
5. Rust dirty tile write ms
6. canvas hydrate ms

验收时必须看 end-to-end，不只看单点数据库事务时间。

---

## 8. 推荐执行顺序

### Phase 1

先做 `metadata-only slim save path`。

原因：

1. 范围最小。
2. 风险最低。
3. 对 artboard 排布卡顿立刻有收益。
4. 与后续 transport contract 重构不冲突。

### Phase 2

再做 `artboard transient interaction state`。

原因：

1. 这是体验层的直接收益项。
2. 可以立刻降低拖动中的 rerender/save 抖动。
3. 不必等 tile-native contract 全部到位才开始受益。

### Phase 3

然后做 `tile-native dirty return commit`。

原因：

1. 这是当前最大的重瓶颈。
2. 需要改 transport contract 和 Rust save path，属于结构性改动。
3. 适合在 Phase 1/2 降噪后集中推进。

### Phase 4

最后做 `load path direct raster transport`。

原因：

1. 它和 dirty return commit 共用很多 transport 设计。
2. 先把写入路径理顺，再改读取路径更稳。
3. 这样可以避免读写同时大改造成回归面过宽。

---

## 9. 建议冻结的新契约

本轮建议明确冻结两条新契约。

### 9.1 `SutuBoardSaveRequestV2`

要求：

1. board metadata、preview payload、managed raster payload 三部分物理分离。
2. `writeMode: none` 的部分允许完全省略字段，而不是传空大对象。
3. dirty tile payload 使用独立字段，而不是藏在 `ProjectDataV2.layerPngBytes` 里。

### 9.2 `SutuCanvasLoadPayloadV2`

要求：

1. layer shell 与 raster payload 分离。
2. 支持 `tile payload` 直通前端。
3. 不再把 “返回 layer PNG” 作为唯一标准输出。

---

## 10. 验收指标

本轮重构完成后，至少要满足以下指标。

### 10.1 metadata-only

1. `managedSnapshotWriteMode: 'none'` 且 `previewWriteMode: 'none'` 时，request 大小应降到明显非 MB 级。
2. artboard item 排布移动触发的保存不应出现可感知的主线程卡顿。
3. backend metadata-only save 继续维持低毫秒级。

### 10.2 dirty return commit

1. `dirty_tile_collect_ms` 不再接近秒级。
2. `dirty_tile_write_ms` 成为主要后端写入成本，而不是前置 PNG decode。
3. `canvas -> artboard` 返回体感必须明显优于当前版本。

### 10.3 canvas load

1. `load current canvas snapshot` 不再主要消耗在 layer PNG reconstruct。
2. 8K 多层场景进入 canvas 的等待时间明显下降。
3. 前端 hydrate 不再依赖整层 PNG data path。

---

## 11. 风险与边界

### 11.1 不建议直接推翻 `.sutu` schema

当前问题主要是热路径 contract 和实现方向问题，不是 SQLite schema 本身错误。

因此：

1. 不需要重做 `tile_blobs / layer_tile_heads / commits / project_heads` 设计。
2. 主要重构点在 transport contract、load/save API 和前端 interaction state。

### 11.2 不建议把 transport codec 和 storage codec 再绑死

如果直接规定 “transport 也必须 raw_rgba_zstd”，风险是：

1. 前端编码成本可能变高。
2. JS/Rust 两侧实现复杂度上升。
3. 未来可能又把另一个 codec 绑成全链路唯一 codec。

更合理的做法是：

1. storage codec 冻结。
2. transport codec 可演进。
3. export codec 独立。

### 11.3 冷路径 PNG 不必全部删除

PNG 的问题不在“它存在”，而在“它误入了高频热路径”。

因此：

1. preview 可以继续保留 PNG/WebP。
2. ORA/PSD 导出继续需要 PNG 或等价位图交换格式。
3. 只要热路径不再依赖整层 PNG，就没有必要追求“代码库里完全没有 PNG”。

---

## 12. 最终决策

本方案建议立刻冻结以下判断：

1. **当前整层 PNG 热路径不是 `.sutu` 设计要求。**
2. **当前性能不合格的主因是 transport contract 设计失当，不是 `.sutu` 单文件方向错误。**
3. **下一轮优化不应继续围绕 PNG 打补丁，而应把 transport/storage/export 三层彻底拆开。**
4. **优先级顺序固定为：metadata-only slim save -> transient interaction state -> tile-native dirty commit -> direct raster load。**

只要这四条不再摇摆，后续实现路径会清晰很多。