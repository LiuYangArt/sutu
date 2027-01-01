# 原生图层混合：真值、GPU 合成与兼容边界

状态（Round 63）：十种现有图层模式已接原生 GPU display/preview、版本化 layer command、undo/redo、SUTR v6、严格 PSD8/ORA 读写及旧 .sutu 只读 import；实际共享 Slint Select 已开放。v3/v4/v5 只读复制、不原地迁移，其他模式仍显式拒绝。以下保留设计与验证路径。

## 语义

旧 Sutu 的 src/utils/layerBlendMath.ts 为参考。独立 node 脚本直接转译旧 TS，最初生成 48 个 Normal/Multiply/Screen/Overlay 样本（Round63 扩至 150 个十模式样本）（透明/接近透明/半透明/不透明背景、图层 opacity、0.0001 源 alpha 及 0.5/255 backdrop 阈值）。RGB 采用原工作通道数值，不新增 gamma/线性转换；图层 opacity 乘源 premultiplied RGB 及 alpha 一次。分离 src-only / dst-only / overlap 覆盖，在 overlap 才调用 blend 函数。CPU f64 oracle 与旧实际实现 48×4 通道误差 <1e-12。未变更笔刷内部颜料混色、压力或图层 alpha 语义。

## GPU 设计

- 既有 Normal-only 渲染继续走现有快速路径，不能为了非 Normal 模式令所有普通笔刷增加每帧 readback、全屏中间缓冲或同步等待。
- 非 Normal 不能以白色 swapchain clear 当 backdrop：例如透明背景上的 Screen 会错误变白。按文档 tile coord 将可见 layer 的 premultiplied RGBA16F 自底→顶合成于 transparent scratch，再把合成结果显示到最终 surface/背景。Opacity 只在 layer blend 时应用一次；selection outline 在显示后独立叠加。
- 第一阶段 GPU kernel 只读 immutable dst/src, 写独立 RGBA16F 目标，复用既有 wgpu、同 device/resource budget，验证完整 tiles、边界/outside、透明 fallback 与旧 CPU oracle；仅证据冷路径可读回。production 路径不做 gpu.wait/readback，每个 tile 使用有界 ping-pong scratch，避免全画布分配。后续 FrameRequest 通过共享 layer stack iterator 给 committed/preview 同步保留 target layer 的准确顺序；dirty tile/revision/预览 key 必须淘汰过期 frame，缓存预算可控。
- Normal/Multiply/Screen/Overlay 四个先作为封闭 enum 与稳定 string；不擅自引入其他 Legacy blend 或未知模式 fallback。先验证实际 GPU，随后在一次完整纵向切片中开放 LayerInfo/LayerEdit/Slint、undo/redo、版本化持久化、旧 reader/PSD/ORA 精确映射。SUTR 当前 v4，新增持久字段要新 schema/digest，旧 v3/v4 只读兼容，绝不原地改旧文件。旧格式不可表达或暂不支持的图层模式继续显式拒绝，不伪装成 Normal；保存/PSD/ORA 兼容必须同时保留 layer metadata，独立 flattened export 使用同 compositor。
- 原生 .sutu/ORA/PSD reader 的严格 gate 支持 Normal/Multiply/Screen/Overlay/Darken/Lighten/Difference/Exclusion/Hard Light/Soft Light，未知模式及其他原来拒绝的文件语义仍拒绝。PSD/ORA 不是全文件格式兼容。

证据：scripts/v2/native-layer-blend-fixture.mjs 直接运行原 TS oracle；crates/sutu-core-color/tests/fixtures/layer-blend-v1.tsv 含原 TS 规范化 LF SHA256；Rust sutu-core-color/src/lib.rs 无新增第三方依赖。