# Artboard 预览误用缩略图导致桌面端低清显示（2026-04-16）

## 1. Summary

这次用户反馈的现象不是 artboard 缓存失效，而是缓存已经生效后，artboard 中的 canvas 预览看起来“分辨率极低、质量很差”。

最终确认根因是：

1. artboard preview 渲染链默认只读取 `thumbnailPngBytes`。
2. `thumbnail` 生成逻辑本来就是上限 `256px` 的缩略图。
3. 返回 artboard 时的 return snapshot 又没有带 `flattenedPngBytes`，导致 preview 没有 full-resolution 候选数据可用。

结果就是桌面端 artboard 卡片一直在展示 256 级别的缩略图，而不是画布实际可见的最终图像。

## 2. User Impact

**用户可见现象**:
- artboard 中 canvas 预览明显发糊、像被严重压缩。
- 在大尺寸 canvas 卡片上，笔触边缘呈现明显像素块。
- 缓存命中后进入 canvas 已经变快，但 artboard 预览质量反而显得更突兀。

**影响范围**:
- desktop artboard browse 模式下的 canvas 卡片预览。
- return-to-board 后即时更新的 preview。
- 新建空白 canvas 的初始 preview 数据。

## 3. Root Cause

### 3.1 Preview resolver consumed thumbnail bytes instead of full-resolution flatten

`resolvePreviewDataUrl()` 原先优先读取的是：

1. `snapshot.thumbnailPngBytes`
2. 若没有 thumbnail，再退回 placeholder

这条链没有优先使用 `flattenedPngBytes`，因此即使 snapshot 内部存在更接近最终显示结果的整图数据，artboard preview 也不会使用。

### 3.2 Thumbnail generation is intentionally low resolution

`createThumbnailBytes()` 本身是为缩略图设计的，最大尺寸被限制在 `256px`。这条逻辑本身没有错，但它只能承担：

1. 文件级 thumbnail
2. 轻量索引预览
3. 缺少 full-resolution flatten 时的兜底

它不适合直接作为 artboard 大卡片的主显示图。

### 3.3 Return snapshot did not carry flattened bytes for preview refresh

用户从 canvas 返回 artboard 时，`startBackgroundReturnCommit()` 调用 `buildCurrentProjectSnapshot()` 的参数是：

1. `includeThumbnail: true`
2. `includeFlattenedImage: false`
3. `includeLayerPngBytes: true`

这意味着 return preview 刷新阶段拿到的是 thumbnail，但没有 full-resolution flatten，因此 preview resolver 即使后续修正，也没有高质量数据可读。

## 4. Fixes

### 4.1 Preview resolver now prefers flattened image bytes

`resolvePreviewDataUrl()` 改为：

1. 先尝试 `flattenedPngBytes`
2. 再退回 `thumbnailPngBytes`
3. 最后才用 placeholder

这样 artboard card 默认展示的就是完整分辨率的最终画面，而不是 256 缩略图。

### 4.2 Return snapshot now builds flattened preview data

`startBackgroundReturnCommit()` 中的 `buildCurrentProjectSnapshot()` 改为同时请求：

1. `includeThumbnail: true`
2. `includeFlattenedImage: true`
3. `includeLayerPngBytes: true`

这样退出编辑态回到 artboard 时，preview 可直接使用这次内存里的 full-resolution flatten，不需要等待低清 thumbnail 兜底。

### 4.3 Blank snapshot now carries flattened bytes too

`createBlankProjectSnapshot()` 也补充了 `flattenedPngBytes`，避免：

1. 新建空白 canvas 时 preview 仍然只带 thumbnail
2. 初始 artboard 展示链与编辑返回链行为不一致

## 5. Verification

本轮验证包括：

```bash
pnpm vitest run src/artboard/__tests__/utils.test.ts src/artboard/__tests__/returnCommit.test.ts
pnpm vitest run src/artboard/__tests__/storeCanvasNavigation.test.ts src/artboard/__tests__/returnCommit.test.ts src/artboard/__tests__/storeMaterialize.test.ts src/artboard/__tests__/utils.test.ts
pnpm typecheck
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --paths "src/artboard/utils.ts,src/artboard/projectBridge.ts,src/artboard/returnCommit.ts,src/artboard/__tests__/utils.test.ts,src/artboard/__tests__/returnCommit.test.ts" --json
```

验证结果：
- `resolvePreviewDataUrl()` 已优先使用 `flattenedPngBytes`。
- return snapshot 构建时已显式请求 `includeFlattenedImage: true`。
- 新建空白 snapshot 自带 `flattenedPngBytes`。
- 本地 `typecheck`、相关 `vitest`、`code-change-verification` 全部通过。

## 6. Lessons Learned

1. `thumbnail` 和 `preview` 不是同一个概念。thumbnail 可以低清，artboard 主显示 preview 不可以默认绑定 thumbnail。
2. 用户看到的“退出编辑后的 artboard 预览”应该尽量复用当前会话里已经存在的最终图像，而不是回退到次级缩略图。
3. 一旦 UI 元素尺寸明显大于 thumbnail 预算，就必须先检查：显示链是不是误用了索引级缩略图数据。
4. 当缓存问题被修好后，图像质量问题会立刻放大，所以性能修复后要继续检查 visual fidelity，而不是只盯速度指标。

## 7. Guardrails

1. 后续任何 artboard preview 改动，都必须先区分“文件缩略图用途”和“主显示预览用途”。
2. 如果 snapshot 已经拥有 `flattenedPngBytes`，主显示链不得默认降级到 `thumbnailPngBytes`。
3. return-to-board 的 snapshot 构建若承担 preview 刷新职责，就必须明确审查是否包含 full-resolution preview 数据。
4. 遇到“看起来像压缩过”的 UI 图像问题时，先追数据来源层级，不要先怀疑 CSS 缩放或浏览器解码。
