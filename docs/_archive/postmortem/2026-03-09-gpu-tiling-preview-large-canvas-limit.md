# GPU Tiling Preview 大画布尺寸上限复盘（2026-03-09）

**日期**：2026-03-09  
**状态**：已修复

## 1. 直接结论

这次不是 tile 合成公式错误，也不是普通性能退化，而是 **GPU tiling preview 在开启时把显示面直接扩成 `3x` 宽高，却没有在进入 GPU 路径前检查设备 `maxTextureDimension2D`**。

在 4K 画布下，GPU presentation surface 会被放大到约 `11520 x 6480`。  
对 `maxTextureDimension2D = 8192` 一类设备，这个尺寸已经越界，最终触发 `GPUValidationError`，并导致 GPU 画布显示链路失效，用户看到“开启 preview 后画布不显示”。

## 2. 用户可见现象

1. 在 4K 等大画布下开启 tiling preview，控制台持续出现 `GPUValidationError` / `uncapturederror`。
2. 开启后画布区域不再正常显示，视觉上像黑屏、空白或只剩背景棋盘格。
3. 问题只在 GPU tiling preview 打开时稳定出现，关闭 preview 后恢复。

## 3. 根因分析

### 3.1 GPU tiling preview 的 presentation size 被直接扩成 3x

`Canvas/index.tsx` 在 GPU 显示链路启用且 tiling preview 打开时，会把 presentation width/height 改成：

1. `width * 3`
2. `height * 3`

这符合 3x3 平铺预览的视觉目标，但也意味着显示目标尺寸会被瞬间放大 9 倍面积。

### 3.2 进入 GPU path 前没有做设备上限预检

现有实现对 `maxBufferSize` 有保护，但对显示面相关的 `maxTextureDimension2D` 没有类似 guard。

结果是：

1. UI 允许用户直接开启 preview。
2. 运行时也会继续把 GPU canvas / presentation surface 配到非法尺寸。
3. 一旦超出设备上限，WebGPU 在 `context.configure()` / `getCurrentTexture()` 后续链路中抛出 validation error。

### 3.3 现有降级策略只覆盖“帧预算超标”，不覆盖“硬件尺寸超限”

之前的 tiling preview 只有“超过帧预算时退到 stroke-end-only”的软退化。  
这能缓解卡顿，但对“目标尺寸本身非法”的场景完全无效，因为问题在真正开始绘制前就已经成立。

## 4. 修复落地

### 4.1 增加纯函数能力判断

新增 `src/gpu/tilingPreviewLimits.ts`：

1. 输入当前画布尺寸与 `maxTextureDimension2D`。
2. 计算开启 3x 平铺预览后所需的 `requiredWidth/requiredHeight`。
3. 输出 `supported`、`maxCanvasDimension` 等结果。

这样后续 UI、Canvas 运行时和测试都可以复用同一条规则。

### 4.2 运行时 fail-closed：不再把 GPU canvas 推到非法尺寸

在 `Canvas/index.tsx` 中：

1. 基于当前设备 limits 计算 `gpuTilingPreviewRuntimeSupported`。
2. 只有在支持时，才允许 GPU tiling preview 进入 `3x` presentation path。
3. 不支持时，`resolveGpuTilingPreviewEnabled()` 会返回 `false`，显示面保持原始文档尺寸，不再触发非法 GPU 配置。

### 4.3 UI 层拦截与提示

在 `BrushToolbar.tsx` 中：

1. 预览按钮会读取运行时支持状态。
2. 若当前画布超过设备上限，点击按钮不会再切换状态。
3. 按钮 tooltip 会提示“当前画布已超过此设备的 GPU 平铺预览上限”。
4. 同时弹出 toast，明确告诉用户该尺寸下无法开启 GPU tiling preview。

### 4.4 持久化状态的兜底清理

考虑到 `tilingPreviewEnabled` 可能来自旧会话持久化值：

1. Canvas 运行时检测到“当前已开 preview 但设备不支持”时，会主动关闭 preview。
2. 关闭前只提示一次，避免重复刷 toast。
3. 从而避免“用户没点按钮，但一进页面就被持久化状态炸掉”的回归。

## 5. 验证结果

### 5.1 自动化

通过以下检查：

1. `pnpm -s typecheck`
2. `pnpm -s vitest run src/gpu/tilingPreviewLimits.test.ts src/components/Toolbar/__tests__/BrushToolbar.test.tsx`
3. `pnpm -s vitest run src/components/Canvas/__tests__/tilingPreviewGpuWiring.test.ts src/gpu/layers/GpuCanvasRenderer.tilingPreview.test.ts`

### 5.2 行为验证

目标行为如下：

1. 支持该尺寸的设备：tiling preview 正常开启。
2. 不支持该尺寸的设备：按钮被运行时拦截，给出提示，画布保持正常显示。
3. 旧会话若持久化了 preview 开启状态：进入页面后也不会再把 GPU canvas 配到非法尺寸。

## 6. 经验沉淀

1. 任何“把文档尺寸放大后作为 render target / presentation surface”的功能，都必须先做设备 limits 预检，不能只看逻辑正确性。
2. 大画布问题要优先区分“软退化”和“硬越界”：
   - 软退化靠节流、降频、stroke-end-only 处理；
   - 硬越界必须 fail-closed，直接禁止进入对应 GPU path。
3. UI 开关不能只依赖 store 状态，还要受运行时能力门控；否则按钮和底层 renderer 会产生状态失配。
4. 持久化功能开关时，要补“恢复态自愈”逻辑，避免旧状态在新设备/新尺寸下直接触发不可恢复错误。

## 7. 防回归约束

1. 凡是新增 GPU preview / display 模式，只要目标尺寸不是原始文档尺寸，都必须同步评估 `maxTextureDimension2D`。
2. `tiling preview` 的支持性判断必须保持为纯函数，并保留单测。
3. GPU UI 开关若受设备能力约束，必须同时具备：
   - 按钮层阻止开启；
   - 运行时 fail-closed；
   - 用户可见提示。
4. 大尺寸场景（至少 4K）需要进入 tiling / transform / preview 类功能的回归矩阵。
