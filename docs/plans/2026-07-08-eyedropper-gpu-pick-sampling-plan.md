# Eyedropper GPU Pick Sampling 优化计划

> 日期:2026-07-08
> 状态:待实施
> 实施方式:本计划为自包含 handoff 文档,交给实施 AI(codex/sonnet)独立完成。实施者请严格按本文执行,不要自行扩大范围或改变架构决策。

## 1. 背景与问题

吸色工具(eyedropper)在画面上按住拖拽时明显卡顿,单次点击偶尔也有可感知延迟,手感远差于 Photoshop。

### 根因(已确认,勿重新诊断)

拖拽期间每个 rAF 采样一次,每次采样走 `sampleGpuPixelColor`(`src/components/Canvas/canvasRuntime/useCanvasGpuDisplayAndExportHelpers.ts` 第 116-136 行),它做了三件重活:

1. 若 `pendingGpuCpuSyncTilesRef` 非空,先 `syncAllPendingGpuLayersToCpu()` —— 全量 GPU→CPU tile readback(这是单击卡顿的来源);
2. `layerRenderer.composite()` —— **全画布** CPU 合成所有图层(`src/utils/layerRenderer.ts:359`),大画布多图层时单次几十毫秒(这是拖拽卡顿的主因);
3. `getImageData` 读小区域。

即:鼠标每动一下就全画布 CPU 合成一次。

## 2. 目标方案(架构决策,已定,勿更改)

**主路径(GPU 显示激活时):GPU 微型采样 pass("pick pass")。**

关键架构事实:`GpuCanvasRenderer.renderLayerStackFrame`(`src/gpu/layers/GpuCanvasRenderer.ts:767`)本来就是**逐 tile、文档分辨率**地把完整图层栈(below cache → active layer(含 scratch/preview)→ above layers)合成到中间 tile 纹理(循环变量 `current`,见 851-1058 行),最后才把 `current.view` 画到 swapchain。因此:

- pick pass = 复用同一条逐 tile 合成链,但**只处理采样矩形相交的 tile**(sampleSize ≤ 5,最多相交 4 个 tile,通常 1 个),**跳过最后的 display pass**,改为把 `current.texture` 中采样区域 `copyTextureToBuffer` 读回(几十~几百字节)。
- 结果与屏幕显示严格一致(同一套 blend shader / opacity / selection mask 语义)。
- **完全不需要** `syncAllPendingGpuLayersToCpu` 和全画布 CPU 合成。

**fallback 路径(WebGPU 不可用 / CPU 渲染):会话级合成快照缓存。** 吸色 pointerdown→pointerup 期间画布内容不可能变化,所以 CPU 合成结果只需在会话开始时算一次并缓存,拖拽期间只对缓存 canvas 做小区域 `getImageData`。

## 3. 涉及文件

| 文件 | 改动 |
| --- | --- |
| `src/gpu/layers/GpuCanvasRenderer.ts` | 新增 `samplePixelColor()` pick pass 方法(若文件超 1000 行,把 pick 逻辑抽到新文件 `src/gpu/layers/gpuPickSampling.ts`,推荐后者) |
| `src/components/Canvas/canvasRuntime/useCanvasGpuDisplayAndExportHelpers.ts` | `sampleGpuPixelColor` 改为优先走 GPU pick,失败才走现有 CPU 路径 |
| `src/components/Canvas/inputSession/eyedropperSession.ts` | 增加会话级快照缓存生命周期钩子(CPU fallback 用) |
| `src/components/Canvas/usePointerHandlers.ts` | `readColorAt` CPU 分支接入快照缓存;吸色会话开始/结束时建立/清理缓存 |
| 新增测试(见 §6) | |

参考代码(只读,理解用):
- 逐 tile 合成链:`renderLayerStackFrame` 中 `resolveBelowCompositeTile` / `blendLayerIntoCurrent` / `resolveLayerTileRef`(`src/gpu/layers/GpuCanvasRenderer.ts:851-1032`),这些 helper 来自 `createCompositeContext()`。
- readback buffer 模式(bytesPerRow 256 对齐、MAP_READ|COPY_DST、mapAsync):`src/gpu/gpuStrokeAccumulatorReadback.ts`。
- 图层列表来源:`getVisibleGpuRenderableLayers()`(`src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts:170`),`useCanvasGpuDisplayAndExportHelpers` 已通过 props 拿到它(第 45/80 行)。
- 现有平均色算法:`src/components/Canvas/colorSampling.ts`(alpha 加权平均)。

## 4. 实施任务

### Task 1:GPU pick pass

在 `GpuCanvasRenderer` 上新增公开方法(实现体放 `src/gpu/layers/gpuPickSampling.ts`,以类方法形式包一层):

```ts
async samplePixelColor(params: {
  x: number;            // 文档像素坐标(采样中心)
  y: number;
  sampleSize: number;   // 1 | 3 | 5(EyedropperSampleSize)
  layers: GpuRenderableLayer[];      // 与 renderLayerStackFrame 相同来源
  activeLayerId: string | null;
}): Promise<{ r: number; g: number; b: number } | null>
```

实现要点:

1. 计算采样矩形(中心 ± floor(sampleSize/2),clamp 到画布边界),求出相交的 tile 坐标集合(用 `layerStore.getTileRect` / tileSize 逻辑,与 `renderLayerStackFrame` 的 `visibleTiles` 遍历一致)。
2. 对每个相交 tile,复用 `createCompositeContext()` + `resolveBelowCompositeTile` + `blendLayerIntoCurrent` 跑与 `renderLayerStackFrame` 相同的逐层合成,得到 `current.texture`。
   - **注意**:吸色时不存在进行中的笔划,`scratchTexture`、`gradientPreview`、`curvesPreview`、`transformPreview` 一律传 null/不处理,分支直接跳过,不要复制那些 preview 代码。
   - **注意**:below cache(`belowCacheTiles`)的读取可以复用,但 pick pass **不得**修改 `belowCacheSignature` 等缓存状态,避免污染正常渲染帧。若复用有副作用风险,直接不查 cache、每次全量逐层合成该 tile(单 tile 成本可忽略)。
   - **注意**:pick pass 使用的中间 target 纹理不得与 `renderLayerStackFrame` 正在用的 ping/pong 纹理冲突。为 pick 单独创建(并缓存复用)一组小的 tileSize×tileSize 中间纹理,usage 需含 `COPY_SRC`。
3. 用 `copyTextureToBuffer` 把每个 tile 中与采样矩形相交的子区域读到 MAP_READ buffer(bytesPerRow 按 256 对齐,参考 `gpuStrokeAccumulatorReadback.ts`),`mapAsync` 后取字节。
4. CPU 端对所有读回像素做 **alpha 加权平均**,算法必须与 `readAverageColorFromContext` 完全一致(包括 alpha=0 像素跳过、`alphaWeight<=0` 返回 null)。
   - **必须现场确认**合成后 tile 纹理是否 premultiplied alpha 以及通道顺序(layerFormat 可能为 `rgba8unorm` 或 `bgra8unorm`)。若 premultiplied,先 un-premultiply 再平均;若 bgra,交换通道。判定方法:写 §6 的一致性测试,与 CPU `composite()` 结果逐像素对比,不一致即说明处理有误。
5. 任何步骤失败(设备丢失、tile 缺失等)返回 null,由调用方走 fallback;禁止抛异常打断吸色。
6. 性能约束:方法内不允许全画布规模的操作;readback buffer 可按 sampleSize 上限(5×5)预分配复用。

### Task 2:接线 `sampleGpuPixelColor`

修改 `useCanvasGpuDisplayAndExportHelpers.ts` 的 `sampleGpuPixelColor`:

```
if (gpuDisplayActive && gpuRendererRef.current) {
  const rgb = await gpuRendererRef.current.samplePixelColor({
    x, y, sampleSize,
    layers: getVisibleGpuRenderableLayers(),
    activeLayerId,   // 从现有 props/store 取,与 renderLayerStackFrame 调用处一致
  });
  if (rgb) return toHex(rgb);
}
// fallback:保留现有 syncAllPendingGpuLayersToCpu + composite 路径不动
```

- 现有 CPU 路径**保留原样**作为 fallback,不删除。
- `activeLayerId` 的取法参照 `useCanvasGpuSyncRuntime.ts:507` 附近 `renderLayerStackFrame` 的调用参数来源。

### Task 3:CPU fallback 会话快照缓存

1. 在 `usePointerHandlers.ts` 增加 ref:`eyedropperSnapshotRef: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null`。
2. 吸色会话开始(`startEyedropperSession`,约 643 行)时不预建快照(懒建即可);会话结束/失效(`invalidateEyedropperSession` 及 `eyedropperSession.ts` 的 `resetSamplingState`)时清空 ref。
3. `readColorAt`(约 597 行)的 CPU 分支改为:若吸色会话 active 且 `eyedropperSnapshotRef` 为空,则执行一次 `layerRenderer.composite()` 并把返回 canvas + `getContext('2d', { willReadFrequently: true })` 存入 ref;之后直接用缓存 ctx 调 `readAverageColorFromContext`。非会话状态(理论上不存在)保持现行为。
4. `eyedropperSession.ts` 不感知快照细节,只需在 `resetSamplingState` 时调用一个由外部注入的可选 `onSessionReset?: () => void` 回调来清缓存(注意保持现有单测通过,新参数可选)。

### Task 4:测试

见 §6。

## 5. 硬约束(违反即返工)

- 遵守仓库 `AGENTS.md` 全部规范:TS 严格模式禁 `any`;代码/注释/提交信息英文;单文件 ≤1000 行。
- 不得改动输入链路(UnifiedSessionRouterV3/Gate)、绘画主链路、commit coordinator 的任何行为。
- 不得删除或绕过现有 CPU fallback 路径。
- 不得在 pick pass 中调用 `context.getCurrentTexture()`(swapchain 与 pick 无关)。
- 不得引入新的 GPU→CPU 全量同步调用点。

## 6. 验收标准

实施完成后逐项执行并在交付说明中给出结果:

1. **一致性测试(必须新增)**:在现有 GPU 测试基础设施下(参考 `src/components/Canvas/__tests__/gpuLayerStackPolicy.test.ts` 的 mock 方式,或若有 WebGPU 集成测试环境则用之)新增测试:多图层(含 blend mode multiply、半透明 opacity)场景下,`samplePixelColor` 结果与 `readAverageColorFromContext`(对 `LayerRenderer.composite()` 结果)逐像素一致(容差 ±1/255)。若 WebGPU 无法在单测环境运行,退而求其次:为 pick 的纯逻辑部分(采样矩形→tile 相交计算、字节→平均色含 un-premultiply/bgra 处理)写单元测试,并在真机手动验证 GPU/CPU 采色一致并截图记录。
2. **现有测试全绿**:`pnpm check:all` 通过,特别是 `usePointerHandlers.test.ts` 中 eyedropper 相关用例(451-527 行附近)不回归。
3. **性能验收(真机 Windows,`pnpm dev`)**:
   - 拖拽吸色:Performance 面板中单次采样主线程耗时 < 2ms,拖拽全程无 long task(>50ms)由吸色引起;
   - 画一笔后立即单击吸色:无可感知延迟(不触发全量 tile 同步——可在 `syncAllPendingGpuLayersToCpu` 加临时 console 验证吸色路径不再调用它,验证后移除)。
4. **正确性手动检查**:GPU 模式下,在 multiply 图层叠加区域、半透明区域、选区 mask 存在时吸色,取色与画面显示一致;sampleSize 1/3/5 均工作;画布边缘(x=0,y=0,右下角)不越界不报错。
5. 按 `code-change-verification` skill 要求完成验证(本改动涉及 `src/**`,强制)。

## 7. 交付物

- 代码改动(单 commit 或少量 commit,message 英文)。
- 交付说明:`status` / `summary` / 验收各项结果 / `next_action`(若有遗留)。
- 若一致性测试只能走"纯逻辑单测 + 真机手动验证"的降级路线,必须在交付说明中明确标注并附验证记录。
