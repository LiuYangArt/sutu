# Issue #206 WinTab system-context 重构计划

**日期**：2026-03-08  
**关联**：Issue #203、Issue #206、PR #205  
**状态**：Draft v1

## 1. 目标

基于 Wacom 官方 WinTab contract，重构 Desktop/WinTab 的位置坐标链路，停止从 digitizing context 的 `lcOut*` 猜测 monitor mapping，改为使用 `WTI_DEFSYSCTX` 提供的 system pixel data（dpi-adjusted），在多屏、混合 DPI、Wacom 单屏映射场景下获得稳定、可验证的坐标语义。

## 2. 非目标

1. 本计划不修改 PointerEvent 路径。
2. 本计划不讨论笔刷手感、插值或 dab spacing。
3. 本计划不引入 fallback heuristic 作为长期主方案。
4. 本计划不处理与 WinTab 无关的 tao/winit warning。

## 3. 现状问题

当前链路的问题不是“virtual screen fallback 太粗糙”，而是语义层用错：

1. Rust 侧通过 `WTI_DEFCONTEXT` 获取默认 context。
2. 在此基础上开启 `CXO_SYSTEM`。
3. 再把 `lcOutOrgXYZ/lcOutExtXYZ` 当成 monitor pixel rect 使用。

真实 trace 已证明：

1. 在三屏、混合 DPI、Wacom 仅映射到中间单屏时，`lcOut*` 与 `lcIn*` 同量级。
2. `screen_x_px` 基本等于 `raw_x`，说明这里仍然是 tablet counts 语义。
3. 前端继续消费后把笔迹画到可视画布之外。

## 4. 正确 contract

按 Wacom 官方文档：

1. `WTI_DEFCONTEXT` / `WTI_DDCTXS`：digitizing context，返回 tablet count data。
2. `WTI_DEFSYSCTX`：system context，返回 system pixel data（dpi-adjusted）。
3. 绘画应用应优先尊重用户在 Wacom 驱动中设置的 tablet-to-monitor mapping。
4. 应用层只做 `screen -> client -> canvas` 转换，不自行重建 monitor mapping。

## 5. 实施拆分

## 5.1 Rust：切换到 system context

目标：

1. 为 WinTab 位置坐标链路引入 `WTI_DEFSYSCTX`。
2. 明确区分“位置坐标”与“tablet raw/pressure/orientation”语义。

任务：

1. 审核 `src-tauri/src/input/wintab_backend.rs` 当前 context 打开逻辑。
2. 将位置坐标所依赖的 context 切换到 `WTI_DEFSYSCTX`，或等价地保证 packet 中的位置字段来自 system pixel contract。
3. 确认 `lcSysOrg/lcSysExt` 与 system-context 输出一致。
4. 去除/废弃 `resolve_wintab_output_region()` 这类 monitor-rect 推断逻辑。
5. 补充初始化 trace：context 类型、`lcSys*`、`lcIn*`、DPI、window/client 信息。

完成标准：

1. Rust trace 中 `screen_x_px/screen_y_px` 与真实屏幕像素同量级。
2. 不再出现 `screen_x_px ~= raw_x` 的 tablet-count leakage。

## 5.2 Rust：清理二次缩放风险

目标：

1. 确认 `WTI_DEFSYSCTX` 的 dpi-adjusted system pixels 不会再被额外缩放。

任务：

1. 审查 `GetDpiForWindow`、`dpi_scale`、`ScreenToClient` 相关链路。
2. 明确哪些步骤只是 trace/调试用途，哪些步骤实际参与坐标计算。
3. 如果 system-context 已给出 dpi-adjusted pixels，则移除重复缩放。

完成标准：

1. Rust trace 中 `screen -> client` 链路量级正确。
2. 混合 DPI 环境不再出现固定倍数放大/缩小。

## 5.3 前端：确认 screen -> client -> canvas 契约

目标：

1. 前端只消费已经正确的 screen/client 坐标，不再承担补救性修正。

任务：

1. 复查 `src/components/Canvas/usePointerHandlers.ts` 中 native 坐标映射链路。
2. 确认 `mapNativeWindowPxToCanvasPoint(...)` 的输入假设与新的 Rust contract 一致。
3. 复查是否存在基于旧 WinTab 量级异常而残留的补偿逻辑。

完成标准：

1. 前端 trace 中 native `mapped_canvas_x/y` 与 DOM pointer `mapped_canvas_x/y` 处于同一合理量级。
2. 不再出现“native 点进了 dab_emit 但画布无可见笔迹”的问题。

## 5.4 测试：自动化与手测矩阵重写

目标：

1. 用 contract-based 测试替代 heuristic-based 测试。

任务：

1. 删除或改写当前围绕 `context_output` 优先的测试。
2. 新增 Rust 单测：
   1. system-context 输出量级与 screen pixels 对齐。
   2. 不再依赖 `lcOut*` 推断 monitor rect。
3. 新增/补充 trace-based 手测脚本与验收文档。

手测矩阵：

1. 单屏。
2. 双屏同 DPI。
3. 三屏混合 DPI。
4. Wacom 映射到整个桌面。
5. Wacom 映射到单一显示器（至少左屏 / 中间屏 / 上下布局其一）。
6. WinTab vs PointerEvent 对照。

完成标准：

1. WinTab 与 PointerEvent 在目标屏上的偏差接近 0。
2. 不再出现厘米级错位或“看起来画不出来”。

## 6. 验证命令

Rust：

1. `cargo test --manifest-path src-tauri/Cargo.toml --lib wintab_backend`
2. `cargo check --manifest-path src-tauri/Cargo.toml --lib`

前端：

1. 如修改 TS 输入链路，补 `pnpm -s typecheck`
2. 只跑受影响测试，避免无关噪音

手测：

1. 开启 `tablet-input-trace.ndjson`
2. 开启 `set_wintab_trace_enabled(true)`
3. 对 WinTab / PointerEvent 做同动作短笔划对照
4. 保存 trace 与 Rust packet 日志作为验收附件

## 7. 风险

1. 如果当前 WinTab 路径有部分 packet 字段依赖 digitizing context 才稳定，需要拆分“位置”与“其他笔参数”来源。
2. 混合 DPI 场景可能暴露历史上的二次缩放问题。
3. 切换 context 语义后，现有 trace/测试文案需要同步更新，否则会误导排查。

## 8. 验收口径

满足以下条件才可关闭 `#203`：

1. 用户真实环境（三屏、混合 DPI、Wacom 映射到中间屏）下 WinTab 可正常绘制。
2. Rust trace 中 `screen_x_px/screen_y_px` 落在目标屏幕像素量级，而非 tablet counts 量级。
3. 前端 trace 中 native 与 DOM 路径的 canvas 坐标量级一致。
4. WinTab 与 PointerEvent 的主观偏移差异不再肉眼可见。
5. 新测试不再依赖 `lcOut*` heuristic。
