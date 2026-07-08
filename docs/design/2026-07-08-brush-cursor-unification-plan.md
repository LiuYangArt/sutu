# 笔刷 Cursor 双模式统一优化方案（Handoff 版）

> 状态：待实施
> 日期：2026-07-08
> 实施方式：本方案为自包含实施计划，可直接交给独立 session 的 AI model（codex 等）实施。实施者请严格按本文执行，不要自行发挥或扩大改动范围。

## 1. 背景与问题

笔刷 cursor 目前是双模式架构（此架构保留，不要改动）：

- **硬件 cursor**：`screenBrushSize = currentSize * displayScale <= 96` 且路径复杂度在预算内时，用 `cursor: url(<svg data uri>)`（零延迟，跟随 OS 光标）。决策逻辑在 `src/components/Canvas/useCursor.ts`（`shouldUseHardwareCursor`，约 L530）。
- **DOM cursor**：超过阈值或平移交互中时，用 `position: fixed` 的 `<div class="brush-cursor">`，渲染在 `src/components/Canvas/canvasUi/CanvasSurface.tsx`（约 L286-L338）。

已确认的缺陷（本方案要解决的全部内容）：

1. **圆形笔刷两侧描边规格不一致且黑白层次相反**：
   - 硬件版（`generateEllipseOutlineSvg`，useCursor.ts 约 L243）：SVG ellipse，`rx = size/2`，双描边居中于圆周——白 `rgba(255,255,255,0.9)` 宽 1.5 在下层，黑 `rgba(0,0,0,0.8)` 宽 1 叠上层。黑圈直径精确 = size。
   - DOM 版（CanvasSurface.tsx 约 L326-L336）：div 宽 = size，全局 `box-sizing: border-box` 使 `1px solid var(--border-strong)` 画在盒内，黑色 `box-shadow: 0 0 0 1px` 画在盒外。视觉外径比硬件版大 ~2px，且黑在外白在内（与硬件版相反）。
   - 这是"样式有区别 + 切换时尺寸跳变"的主要根因。
2. **纹理笔刷 LOD 选择不一致**：硬件路径在 `screenBrushSize > 24` 时优先 `lod1`（useCursor.ts 约 L506-L512），DOM 始终优先 `lod0`，切换瞬间轮廓形状突变。
3. **高 DPI 下硬件 cursor 有被浏览器拒绝的风险**：SVG 画布最大 ≈ 96+4=100 CSS px，在 DPR 1.25/1.5 下为 125/150 设备像素，可能超过 Chromium 自定义 cursor 的 128 设备像素上限，导致 fallback 到 `none`（光标消失）。阈值 96 目前不感知 DPR。
4. **hotspot 半像素偏移**：`canvasSize = Math.ceil(maxBound + 4)` 可能为奇数，`center = canvasSize / 2` 为 x.5，浏览器对 hotspot 取整造成最多 0.5px 中心偏移。
5. **crosshair 是 deprecated 功能，需整体移除**（`generateCrosshairSvg` 中还有画错线的 bug，随移除一并消失）。`toggleCrosshair` 无任何 UI 调用点，纯死代码。

## 2. 改动范围（白名单）

只允许修改以下文件，不得触碰其他文件：

| 文件 | 改动 |
| --- | --- |
| `src/components/Canvas/useCursor.ts` | Task A/B/C/D/E |
| `src/components/Canvas/canvasUi/CanvasSurface.tsx` | Task B/E |
| `src/components/Canvas/Canvas.css` | Task B（清理 ellipse 样式类，若不再使用） |
| `src/components/Canvas/index.tsx` | Task E（去掉 showCrosshair 传参） |
| `src/components/Canvas/canvasRuntime/useCanvasStoreViewportRuntime.ts` | Task E（去掉 showCrosshair 透传） |
| `src/stores/tool.ts` | Task E |
| `src/stores/tool/schema.ts` | Task E |
| `src/components/Canvas/__tests__/useCursor.test.ts` | 同步更新测试 |

## 3. 实施任务

### Task A：统一描边规格为单一来源

在 `useCursor.ts` 中，`DEFAULT_STROKE`（约 L109-L112）已定义双描边规格：

```ts
const DEFAULT_STROKE: StrokeStyle = {
  outer: { color: 'rgba(255,255,255,0.9)', width: 1.5 },
  inner: { color: 'rgba(0,0,0,0.8)', width: 1 },
};
```

1. 将 `StrokeStyle` interface 与 `DEFAULT_STROKE` 改为 `export`，重命名导出为 `BRUSH_CURSOR_STROKE`（保留内部别名或直接全量替换引用均可）。
2. `CanvasSurface.tsx` 中 DOM cursor 的两处描边（纹理 path 的 `stroke/strokeWidth` 字面量，及 Task B 新增的 ellipse）一律 import 该常量取值，禁止再出现描边颜色/宽度字面量。

### Task B：DOM 圆形 cursor 改为 SVG ellipse，对齐硬件规格

替换 `CanvasSurface.tsx` 约 L325-L337 的 `.brush-cursor__ellipse` div 分支（`border` + `box-shadow` 方案整体废弃），改为与纹理分支同构的内联 SVG：

```tsx
<svg
  width="100%"
  height="100%"
  viewBox="-0.5 -0.5 1 1"
  preserveAspectRatio="none"
  style={{
    position: 'absolute',
    top: 0,
    left: 0,
    overflow: 'visible',
    transform: `rotate(${spherePreviewEnabled ? 0 : brushAngle}deg)`,
  }}
>
  <ellipse cx="0" cy="0" rx="0.5" ry="0.5"
    fill="none"
    stroke={BRUSH_CURSOR_STROKE.outer.color}
    strokeWidth={BRUSH_CURSOR_STROKE.outer.width}
    vectorEffect="non-scaling-stroke"
  />
  <ellipse cx="0" cy="0" rx="0.5" ry="0.5"
    fill="none"
    stroke={BRUSH_CURSOR_STROKE.inner.color}
    strokeWidth={BRUSH_CURSOR_STROKE.inner.width}
    vectorEffect="non-scaling-stroke"
  />
</svg>
```

要点：
- 容器 div 的 `width/height`（含 roundness 压扁逻辑）保持不变；ellipse 单位圆随容器拉伸即得到正确椭圆，`non-scaling-stroke` 保证描边不随拉伸变粗——与硬件版"描边居中于直径=size 的圆周"完全等价。
- 白色在前（下层）、黑色在后（上层），顺序与硬件版一致。
- `Canvas.css` 中 `.brush-cursor__ellipse` 类若因此无引用，删除该规则；`.brush-cursor--texture` 覆盖 border/box-shadow 的规则在 ellipse 改为 SVG 后同样失去意义，一并删除，同时删除 JSX 中对应 className 拼接（`brush-cursor--texture`）。删除前先全局 grep 确认无其他引用。

### Task C：对齐纹理 LOD 选择

`useCursor.ts` 约 L506-L512 的 `hardwarePathOrder` 改为：

```ts
const hardwarePathOrder = useMemo<CursorPathLodLevel[]>(
  () =>
    screenBrushSize <= 24
      ? ['lod2', 'lod1', 'lod0', 'legacy']
      : ['lod0', 'lod1', 'lod2', 'legacy'],
  [screenBrushSize]
);
```

即 `> 24` 时硬件与 DOM 一样优先 `lod0`；`HARDWARE_CURSOR_MAX_PATH_LENGTH`（120000）预算检查逻辑保持不变——lod0 超预算时自动回退 lod1/lod2，此时两侧形状仍可能有差异，属可接受的罕见 case，不需要额外处理。

### Task D：DPR 感知阈值 + hotspot 整数化

1. 在 `useCursor.ts` 中，`shouldUseHardwareCursor` 的尺寸判断由固定 `HARDWARE_CURSOR_MAX_SIZE` 改为：

```ts
const CHROMIUM_CURSOR_DEVICE_PX_LIMIT = 128;
const HARDWARE_CURSOR_CANVAS_PADDING = 6; // canvasSize = bound + 4, 留 2px 余量

const effectiveHardwareCursorMaxSize = Math.min(
  HARDWARE_CURSOR_MAX_SIZE,
  Math.floor(CHROMIUM_CURSOR_DEVICE_PX_LIMIT / cursorDevicePixelRatio) -
    HARDWARE_CURSOR_CANVAS_PADDING
);
// 判断条件改为 screenBrushSize <= effectiveHardwareCursorMaxSize
```

注意 `cursorDevicePixelRatio` 已在该作用域存在（`getCursorDevicePixelRatio()`）。fallback trace（`size_over_budget` 等日志分支，约 L539-L578）中的比较值同步替换。

2. `createCursorSvg`（约 L283）中 canvasSize 强制为偶数：

```ts
let canvasSize = Math.ceil(maxBound + 4);
if (canvasSize % 2 !== 0) canvasSize += 1;
```

### Task E：整体移除 crosshair（deprecated）

删除以下全部内容，删完后全局 grep `crosshair|Crosshair`（大小写不敏感）验证：除 `cursorStyle = 'crosshair'`（选区工具的浏览器原生 cursor fallback，useCursor.ts 约 L808，**保留**）外零残留。

1. `useCursor.ts`：
   - `generateCrosshairSvg` 函数（约 L219-L224）。
   - `createCursorSvg` 的 `showCrosshair` 参数及 `crosshairContent` 相关行（约 L265、L305-L311 中的插值）。
   - `buildHardwareCursorCacheKey` 的 `showCrosshair` 字段（interface 约 L171、序列化约 L183）及调用处传参。
   - `UseCursorProps` 中 `showCrosshair: boolean`（约 L438）及解构（约 L469）、传入 `createCursorSvg` 处、useMemo/useEffect 依赖数组中的引用。
   - 末尾 `else if (showCrosshair && isBrushTool) { cursorStyle = 'crosshair'; }` 分支（约 L818-L820）整体删除（不需要替代分支，落到默认 cursorStyle）。
2. `src/components/Canvas/index.tsx`：解构（L177）与 `useCursor({...})` 调用（约 L830）中的 `showCrosshair` 删除。
3. `src/components/Canvas/canvasRuntime/useCanvasStoreViewportRuntime.ts`：L50、L220 两处透传删除。
4. `src/stores/tool.ts`：`showCrosshair: false` 初始值（L87）与 `toggleCrosshair` action（L305）删除。
5. `src/stores/tool/schema.ts`：`showCrosshair: boolean`（L264）与 `toggleCrosshair: () => void`（L326）删除。
6. 检查 `src/stores/tool.ts` 的 persist/migration 逻辑：若存在 partialize/白名单包含 `showCrosshair`，同步移除；若持久化的 settings.json 中残留该 key，需确认 hydration 会忽略未知字段而不报错（如有 schema 校验/strip 逻辑，确保不 throw）。
7. `src/components/Canvas/__tests__/useCursor.test.ts`：删除/更新所有涉及 `showCrosshair` 的 props 与断言。

## 4. 明确不做的事

- 不改双模式架构、不改 96 基准阈值常量本身、不改 LRU 缓存机制。
- 不改 eyedropper / selection / transform 等其他工具的 cursor 逻辑。
- 不新增 i18n key（本方案无用户可见文案）。
- 不新建分支、不提交 commit（由验收人处理）。

## 5. 验收标准

1. `pnpm check:all` 全绿（类型 + lint + 测试）。
2. 全局 grep：
   - `grep -rn "box-shadow" src/components/Canvas/canvasUi/CanvasSurface.tsx` → 无 brush cursor 相关结果；
   - `grep -rni "crosshair" src --include="*.ts" --include="*.tsx"` → 仅剩选区工具 `cursorStyle = 'crosshair'` 一处（浏览器原生 cursor 名，非本功能）。
3. `useCursor.test.ts` 更新后通过；新增测试至少覆盖：
   - DPR = 2 时 `screenBrushSize = 90` 走 DOM cursor（`showDomCursor === true`），DPR = 1 时同尺寸走硬件 cursor；
   - `createCursorSvg` 产物中 `width` 为偶数（可通过导出测试 helper 或解析 data uri 断言）；
   - `screenBrushSize > 24` 时硬件路径优先 lod0（与 DOM 一致）。
4. 手动验证（验收人执行）：`pnpm dev` 中调整笔刷大小跨越阈值，圆形与纹理笔刷在切换瞬间外观（直径、描边颜色层次、轮廓形状）无可感知跳变。

## 6. 实施顺序建议

E（删 crosshair，减小后续 diff 噪音）→ A → B → C → D → 更新测试 → `pnpm check:all`。
