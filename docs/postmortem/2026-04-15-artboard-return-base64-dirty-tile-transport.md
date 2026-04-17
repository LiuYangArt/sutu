# Artboard 返回保存从秒级卡顿收敛到亚秒级（2026-04-15）

## 问题背景

2026-04-15 这轮 artboard workspace 性能重构，用户最核心的体感问题不是“无法进入 canvas”，而是：

1. 从 `canvas` 返回 `artboard` 时，saving 很久。
2. saving 结束前，artboard 无法选中其它 canvas。
3. session `.sutu` 文件体积持续变大，且 benchmark 不能直接解释真实体感。
4. 早期修复后虽然 metadata-only 保存已经很轻，但 dirty return save 仍然是重瓶颈。

## 关键日志

修复前真实日志：

- `C:\Users\LiuYang\AppData\Roaming\com.sutu\logs\artboard-perf-2026-04-15T05-33-49-116Z.ndjson`

修复后真实日志：

- `C:\Users\LiuYang\AppData\Roaming\com.sutu\logs\artboard-perf-2026-04-15T06-04-21-718Z.ndjson`

## 修复前的证据

上一版日志已经给出很清楚的证据：

1. `metadata_only` request 已经缩到 `~1.3KB`，不是主瓶颈。
2. 真正的重路径发生在 `return-to-board` dirty save。
3. 当时 dirty save 的典型数据是：
   - `return to board total`: `4283ms / 6379ms`
   - `request_json_bytes`: `36MB / 68MB`
   - `decoded_preview_bytes`: `4.4MB / 6.0MB`
   - `invoke_ms`: `2692ms / 5597ms`
4. `artboard-selectable` 总是在 `board-save-complete` 后约 `1ms` 恢复，说明“saving 结束后还继续卡很久”并不是主矛盾。

也就是说，问题不是保存完成后 UI 还锁住太久，而是保存请求本身过大、过重。

## 根因分析

这轮最终确认了三个根因。

### 1. dirty tile transport 走了 JSON 数字数组膨胀路径

虽然 dirty tile 已经是 tile-native 路径，但前端仍然把二进制 payload 作为 JSON 数字数组发送给 Tauri：

1. 原始 payload 先被压缩。
2. 进入 JSON 时又膨胀成超大的数字数组文本。
3. 前端 `request build`、IPC 序列化、Tauri 反序列化都被放大。

这解释了为什么 `dirty_tile_payload_bytes` 明明只有几 MB，`request_json_bytes` 却能膨胀到几十 MB。

### 2. GPU 路径下的 `__getThumbnailBytes` 错把 full-size flattened image 当 thumbnail

`__getThumbnail` 的 data URL 路径会先缩到 `256x256`，但 `__getThumbnailBytes` 的 GPU 分支直接把 full-size flattened image 编成 PNG bytes 返回：

1. preview 实际上传的不是 thumbnail，而是接近整张画布的 PNG。
2. 这导致 `decoded_preview_bytes` 进入 MB 级。
3. preview 本来只是辅助信息，却在 dirty return save 里成为额外的大负担。

### 3. dirty return save 中存在重复二进制负担

当 tile-native dirty return 已经可用时，managed snapshot shell 不应该继续携带：

1. `layerPngBytes`
2. `thumbnailPngBytes`
3. `flattenedPngBytes`

否则一次返回里会同时带：

1. tile-native dirty payload
2. preview payload
3. shell snapshot 内的多份二进制字段

这会进一步拉高 request 大小和序列化时间。

## 修复内容

### 1. dirty tile transport 改为 base64 contract

前端与 Rust 之间的新 hot-path contract 改为：

1. `rgbaBase64`
2. `rgbaByteLength`
3. `rgbaCodec`

不再默认走 `rgbaBytes: number[]` 数字数组路径。

### 2. preview payload 改为 base64 contract

`SutuPreviewPayload` 新增：

1. `bytesBase64`
2. `byteLength`

Rust 保存时再解码，避免前端把 PNG bytes 展开成巨大的 JSON 数组。

### 3. 修正 GPU thumbnail bytes 路径

`__getThumbnailBytes` 现在和 `__getThumbnail` 统一：

1. 先拿 composite canvas
2. 再缩放到 `256x256`
3. 最后编码成 PNG bytes

### 4. tile-native dirty return shell 去掉重复二进制字段

当 dirty tile payload 已可用时，return commit 的 managed snapshot shell 只保留结构信息，不再重复携带整层/整图二进制字段。

### 5. 自动落盘 perf 日志

新增 `artboard-perf-*.ndjson` 自动写入，解决“只能手翻 console 才能找证据”的问题。

## 修复后的真实结果

新日志已经证明返回保存链路明显收敛。

### 1. `canvas -> artboard` 返回时长

从之前的：

- `4283ms`
- `6379ms`

下降到这次的：

- `357.5ms`
- `425.7ms`
- `454.4ms`
- `777.5ms`

也就是从多秒级下降到亚秒级到低亚秒级。

### 2. dirty save request 大小

从之前的：

- `36MB`
- `68MB`

下降到这次的：

- `1.30MB`
- `2.39MB`
- `3.54MB`
- `6.92MB`

说明最大问题不再是 JSON 数组膨胀到不可接受的量级。

### 3. preview decode 体积

从之前的：

- `4.4MB`
- `6.0MB`

下降到这次的：

- `67KB`
- `69KB`
- `85KB`

这直接证明 thumbnail bytes 路径之前确实传错了 full-size PNG。

### 4. dirty save invoke / Rust collect

从之前的：

- `invoke_ms`: `2692ms / 5597ms`
- `rust_dirty_tile_collect_ms`: `153ms / 652ms`

下降到这次的：

- `invoke_ms`: `159ms / 265ms / 282ms / 582ms`
- `rust_dirty_tile_collect_ms`: `112ms / 205ms / 209ms / 417ms`

Rust 侧 dirty tile collect 仍然是 dirty return save 的主要后端成本，但它已经不再叠加前端超大 JSON/preview 负担。

### 5. selectable 恢复时机仍然稳定

新日志里 `artboard-selectable` 依然只比 `return to board total` 晚约 `1ms`：

- `357.5ms -> 359.3ms`
- `425.7ms -> 426.9ms`
- `454.4ms -> 455.7ms`
- `777.5ms -> 779.0ms`

这再次证明：

1. 交互锁不是“保存结束后还残留好几秒”。
2. 主问题就是返回保存路径本身。

## benchmark 的经验

这次最重要的流程经验是：`pnpm benchmark:workspace` 不能单独代表用户体感。

它当前能证明的是：

1. Rust / SQLite 热路径是否合理。
2. metadata-only save 是否足够轻。
3. dirty tile transport 是否比 legacy PNG retile 路径更快。

但它不能单独证明：

1. 前端 `request build` 成本
2. IPC serialize / deserialize 成本
3. snapshot export 成本
4. UI 从 return click 到 selectable 的真实体验

因此后续性能判断必须坚持两套证据同时存在：

1. Rust benchmark 看后端热路径
2. `artboard-perf-*.ndjson` 看 end-to-end 真实交互

## 还未解决的问题

这轮日志同时也说明，返回链路已经明显改善，但 `artboard -> canvas` 进入仍然偏慢：

- `enter canvas total`: `2359ms / 2760ms / 2889ms`（disk）
- `enter canvas total`: `842.8ms`（memory）

所以接下来的重点不应再回到 return save，而应转向 load / hydrate 链路：

1. disk path transport decode
2. canvas hydrate
3. layer shell mount 与 raster payload 应用

## 经验沉淀

1. 当日志已经显示 `artboard-selectable` 紧跟在 `board-save-complete` 后恢复时，不要再把时间花在“保存后还有额外 UI 锁”这个假设上。
2. 任何二进制 hot path 只要还在走 JSON 数字数组，都要优先怀疑请求体膨胀，而不是先怪 SQLite。
3. preview/thumbnail 是典型的“看起来辅助、实际上容易偷走大部分传输预算”的字段，必须单独量化 `decoded_preview_bytes`。
4. benchmark 只能回答它覆盖到的问题；如果 benchmark 没量到前端 request build / IPC / hydrate，它就不能代表真实体感。
5. 性能探针必须可落盘，不能依赖人工在 console 大海捞针。