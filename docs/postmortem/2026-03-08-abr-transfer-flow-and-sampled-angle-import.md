# ABR Transfer Flow 别名与 Sampled Tip Angle 导入偏差复盘（2026-03-08）

## 背景

用户在 `F:\CodeProjects\PaintBoard\abr\liuyang_paintbrushes.abr` 上反馈了两个 ABR 导入问题：

1. `Simple Round 100` 的 `Flow -> Control` 没有导入成 `Pen Pressure`。
2. `reflet eau` 的 brush tip 朝向与 Photoshop 不一致，导入后画出来明显偏斜，而 Photoshop 里应接近横向平放。

本轮目标：

1. 找到两个问题的真实根因，而不是在前端面板层打补丁。
2. 修复 desktop Rust 与 web/wasm 共用的导入逻辑。
3. 为真实 ABR 样本补回归，避免下次再出现“桌面修了、web 还旧着”的分叉。

## 现象

### 问题 1：`Simple Round 100`

1. 导入后 `transferEnabled = true`。
2. `Opacity Control` 正常是 `Pen Pressure`。
3. `Flow Control` 却显示为 `Off`。

这说明问题不是“整组 Transfer 都没解析”，而是 **flow 那条分支单独漏了字段映射**。

### 问题 2：`reflet eau`

1. 笔刷主参数里有 `Angl = -28`、`Rndn = 44`。
2. 它不是 computed brush，而是 sampled brush，并且引用了带固有方向的 tip。
3. 旧逻辑导入后仍按 `-28` 使用，最终画面主轴明显偏斜。
4. 用户对照 Photoshop 观察时，Photoshop 结果更接近横向平放。

这说明问题不是单纯的“角度字段没读到”，而是 **读到了，但坐标语义不一致**。

## 根因

### 1. Flow dynamics 在这批 ABR 里使用了 `prVr`，旧解析器没把它视为 flow 分支

真实 descriptor 顶级键里出现的是：

1. `usePaintDynamics`
2. `prVr`
3. `opVr`
4. `wtVr`
5. `mxVr`

旧逻辑只尝试读取：

1. `flVr`
2. `flDy`
3. `flowDynamics`

结果就是：

1. `Opacity` 仍能从 `opVr` 正常导入。
2. `Flow` 由于 `prVr` 未进入别名列表，被当成“无 flow dynamics”。

结论：在这批 Photoshop ABR 中，`prVr` 需要作为 flow / paint-rate dynamics 的合法别名处理。

### 2. Sampled brush 的 `Angl` 是 brush-space 语义，旧逻辑直接按 canvas-space 使用

`reflet eau` 的 tip 原始贴图本身就带有明显主轴方向，不是“完全球对称”的圆头。

排查中确认：

1. descriptor 里的 `Angl = -28` 是存在的。
2. tip 原始纹理尺寸约为 `189 x 235`，主轴并不对称。
3. 在当前渲染坐标系（canvas-space / Y-down）下，若直接使用 `-28`，最终结果仍斜。
4. 若对 sampled tip 将角度改为 `+28`，实际朝向才与 Photoshop 更接近。

结论：Photoshop ABR 对 sampled tip 保存的角度与当前渲染空间的旋转方向相反，导入时需要做一次符号归一化；但 computed brush 没有证据表明存在同样问题，不能一刀切。

## 修复方案

文件：`src-tauri/src/abr/parser.rs`

### 1. 补齐 Flow dynamics 的别名映射

将 flow 分支的 descriptor key 搜索列表从：

1. `flVr`
2. `flDy`
3. `flowDynamics`

扩展为：

1. `prVr`
2. `flVr`
3. `flDy`
4. `flowDynamics`

这样 `Simple Round 100` 之类的笔刷就能正确导入 `flowControl`、`flowJitter`、`minimumFlow`。

### 2. 对 sampled brush 的 tip angle 做导入归一化

新增 `normalize_imported_tip_angle(angle, is_computed)`：

1. computed brush：保持原值。
2. sampled brush：导入时取反号。

这样可以只收敛已证实的问题面，不误伤 computed brush 的既有行为。

### 3. 同步重建 `src/wasm/sutu-abr-wasm/pkg`

这次修复不止是 Rust 代码改动，还必须同步重建前端实际使用的 wasm 产物。否则 desktop 编译后会变好，但 web/测试链路仍会继续加载旧逻辑。

## 验证

### 自动化验证

通过以下 Rust 回归测试：

1. `test_transfer_flow_supports_prvr_alias`
2. `test_apply_brush_tip_params_negates_sampled_angle_for_canvas_space`
3. `test_apply_brush_tip_params_keeps_computed_angle_sign`
4. `test_apply_advanced_dynamics_from_descriptor`

同时通过：

1. `cargo check --manifest-path src-tauri/Cargo.toml --lib`
2. `pnpm vitest run src/stores/__tests__/abrDesktopWebParity.test.ts`

### 真实样本验证

直接对 `liuyang_paintbrushes.abr` 运行 wasm 导入，确认：

1. `Simple Round 100` -> `transfer.flowControl = penPressure`
2. `reflet eau` -> `angle = 28`

说明 desktop 与 web/wasm 对这两个关键 case 已重新对齐。

## 经验沉淀

1. **ABR 同一语义的字段名可能不是直译别名，而是历史包袱名**
   `prVr` 看起来不像 flow，但在真实资产里就是 flow/paint-rate 那条分支，不能只按字段字面猜。

2. **“角度已导入”不等于“角度语义正确”**
   对 sampled tip 这类带固有方向的资源，坐标系差异会放大成肉眼可见的朝向错误。

3. **sampled brush 与 computed brush 不能混为一类处理**
   两者的几何来源不同。没有证据时，不要把 sampled 的修复直接推广到 computed。

4. **Rust 修复后必须同步验证 wasm 产物**
   这类共享导入逻辑如果只改 Rust、不重建 `pkg`，就会制造“桌面好了，web 还是坏的”假象。

5. **真实 ABR 样本比合成数据更容易暴露坐标语义问题**
   `reflet eau` 这种自带方向的 sampled tip，只有放到真实纹理里才会暴露旋转方向错误。

## 后续 guardrail

1. 继续保留真实资产 `liuyang_paintbrushes.abr` 的 desktop/web parity 验证。
2. 后续新增 ABR 参数映射时，除了字段存在性，还要验证“Photoshop 视觉语义是否一致”。
3. 若再出现 sampled tip 方向问题，优先区分：
   1. tip 原图自身主轴方向
   2. descriptor angle
   3. 渲染坐标系方向
4. 对 wasm 预编译产物相关改动，提交前固定检查 `src/wasm/sutu-abr-wasm/pkg/*` 是否已同步更新。
