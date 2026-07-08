# 硬件 Cursor 高 DPI 清晰度修复方案（Handoff 版）

> 状态：待实施
> 日期：2026-07-08
> 前置：本方案建立在已合入的 commit `b12c6f84`（cursor 双模式统一）之上。
> 实施方式：自包含计划，可直接交给独立 session 的 AI model（codex）实施。严格按本文执行，不要自行发挥或扩大改动范围。

## 1. 背景与问题

Sutu（React 18 + TS + Vite + Tauri/WebView2）的笔刷 cursor 有两条渲染路径（架构保留，勿改）：

- **硬件 cursor**：小尺寸时用 `cursor: url(<svg data uri>) hotspotX hotspotY, none`，OS 直接贴 GPU sprite plane，零延迟。生成函数 `createCursorSvg`（`src/components/Canvas/useCursor.ts`，约 L252-L306）。
- **DOM cursor**：大尺寸时用 `<div class="brush-cursor">` 真实 DOM 元素渲染（`CanvasSurface.tsx`），走浏览器正常渲染管线，DPR 全分辨率抗锯齿。

**已确认的缺陷**：在高 DPI 显示器（DPR 1.25 / 1.5 / 2）上，硬件 cursor 的描边线比 DOM cursor 更淡、更细、有轻微锯齿。

**根因**（已通过 Chromium bug 325565 核实）：Chromium 把 `cursor: url()` 的图**按 1x（CSS 像素）栅格化**，再由 GPU sprite plane 用点采样放大到物理像素显示。1.5px 的描边在 DPR 1.5 下被拉伸+欠采样，半透明边缘像素被稀释，于是显得淡而细。DOM cursor 因走正常渲染管线按物理像素抗锯齿，所以清晰。当前 `createCursorSvg` 所有尺寸（canvasSize、坐标、strokeWidth）都是 CSS px，未参与 DPR。

**关键约束**：单纯把 SVG 内部尺寸 ×DPR **无效**——那样只会让光标显示得更大。Chromium 唯一有效的高 DPI cursor 方案是 CSS **`image-set()` 配密度描述符**：提供物理像素分辨率的图 + 声明其密度 `<dpr>x`，浏览器才会按 `1/dpr` 缩回原视觉尺寸并锐利显示。hotspot 坐标始终以 CSS px（1x）为基准。

## 2. 目标

硬件 cursor 在任意 DPR 下的描边视觉粗细、alpha、锐利度与 DOM cursor 尽可能一致，消除缩小切换到硬件 cursor 时"线变淡变细"的观感。

## 3. 改动范围（白名单）

只允许修改：

| 文件 | 改动 |
| --- | --- |
| `src/components/Canvas/useCursor.ts` | Task A/B/C |
| `src/components/Canvas/__tests__/useCursor.test.ts` | Task D（测试） |

**不得**修改任何其他文件。DOM cursor（`CanvasSurface.tsx`）本就清晰，不动。

## 4. 现状代码锚点（实施者必读）

`createCursorSvg`（useCursor.ts 约 L252-L306）当前签名与关键行：

```ts
function createCursorSvg(
  size: number,              // = screenBrushSize (CSS px)
  roundness: number,
  angle: number,
  texture: BrushCursorTexture | null | undefined
): string {
  const r = size / 2;
  const scaleY = Math.max(roundness, 1) / 100;
  // ... 旋转包围盒计算 ...
  let canvasSize = Math.ceil(maxBound + 4);
  if (canvasSize % 2 !== 0) canvasSize += 1;
  const center = canvasSize / 2;
  // texture 分支: generateTextureOutlineSvg(texture.cursorPath, size, scaleY, angle)
  // round   分支: generateEllipseOutlineSvg(r, ry, angle)
  const svg = `<svg width="${canvasSize}" height="${canvasSize}" viewBox="0 0 ${canvasSize} ${canvasSize}" ...>${shapeContent}</svg>`;
  const cursorUrl = `data:image/svg+xml;base64,${btoa(svg)}`;
  return `url("${cursorUrl}") ${center} ${center}, none`;   // <-- 最终 cursor 样式
}
```

描边宽度来自模块级常量 `BRUSH_CURSOR_STROKE`（约 L109，`outer.width=1.5` / `inner.width=1`），经 `generateTextureOutlineSvg` / `generate EllipseOutlineSvg` 使用，texture 路径的描边带 `vector-effect="non-scaling-stroke"`（不随 scale 变粗），ellipse 路径不带（直接 stroke-width）。

调用点在 `hardwareCursorStyle` useMemo（约 L641）：`createCursorSvg(screenBrushSize, brushRoundness, brushAngle, cursorTextureForHardware)`。同作用域已有 `cursorDevicePixelRatio`（`getCursorDevicePixelRatio()` 返回归一化正数，约 L525 附近）。cache key 已含 dpr，无需改缓存逻辑。

DPR 阈值逻辑（约 L525-L530）：
```ts
const effectiveHardwareCursorMaxSize = Math.min(
  HARDWARE_CURSOR_MAX_SIZE,                                  // 96
  Math.floor(CHROMIUM_CURSOR_DEVICE_PX_LIMIT / cursorDevicePixelRatio) - HARDWARE_CURSOR_CANVAS_PADDING
);
```
其中 `CHROMIUM_CURSOR_DEVICE_PX_LIMIT = 128`（Chromium 自定义 cursor 的设备像素上限）。**此逻辑已经是按物理像素在算**（用 CSS px 的 canvasSize × dpr 是否超 128），本次栅格化改造后含义仍成立，无需修改此段，但需在 Task C 复核。

## 5. 实施任务

### Task A：`createCursorSvg` 接受 dpr 参数并按物理像素栅格化

将 `createCursorSvg` 改为额外接收 `dpr: number`，内部生成**物理像素分辨率**的 SVG，同时返回用 `image-set()` 声明密度的 cursor 样式。

具体要求：

1. 新签名：
```ts
function createCursorSvg(
  size: number,
  roundness: number,
  angle: number,
  texture: BrushCursorTexture | null | undefined,
  dpr: number
): string
```

2. **CSS px 与 device px 分离**。先按现有逻辑用 CSS px 算出 `canvasSizeCss`（即现在的 `canvasSize`，含偶数化）和 `centerCss = canvasSizeCss / 2`——**hotspot 用 CSS px**。再定义设备像素画布：
```ts
const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
let canvasSizeDevice = Math.ceil(canvasSizeCss * safeDpr);
if (canvasSizeDevice % 2 !== 0) canvasSizeDevice += 1;
```

3. SVG 的 `width`/`height` 用 `canvasSizeDevice`，但 **viewBox 保持 CSS px 坐标系** `0 0 ${canvasSizeCss} ${canvasSizeCss}`——这样内部所有形状坐标（center、r、path scale）沿用现有 CSS px 数值**无需改动**，viewBox→viewport 的放大由 SVG 自身完成，等效于按 dpr 超采样栅格化。shapeContent 的 `translate(${center}, ${center})` 里的 `center` 用 `centerCss`。

4. **描边宽度补偿**：`non-scaling-stroke`（texture 路径）与 ellipse 的 `stroke-width` 是相对 viewBox 用户单位（CSS px）解释的，viewBox 放大后描边会自动 ×dpr 变粗——这正是我们要的物理像素锐利描边，**strokeWidth 数值不要动**。（关键：不要为了"补偿"再乘 dpr，viewBox 已经处理了。）

5. 返回值改用 `image-set`（带 `url()` 回退，覆盖不支持的环境）：
```ts
const cursorUrl = `data:image/svg+xml;base64,${btoa(svg)}`;
const hotspot = `${centerCss} ${centerCss}`;
return `-webkit-image-set(url("${cursorUrl}") ${safeDpr}x) ${hotspot}, url("${cursorUrl}") ${hotspot}, none`;
```
说明：`-webkit-image-set` 是 WebView2/Chromium 稳定支持的前缀写法；第二段裸 `url()` 作为回退；末尾 `none` 保持加载期不闪烁。`safeDpr` 支持小数描述符（如 `1.5x`），Chromium 接受。

6. 同步更新测试 helper `__createCursorSvgForTest`（约 L308），加 `dpr` 参数并透传。

### Task B：更新调用点传入 dpr

`hardwareCursorStyle` useMemo 内（约 L641）的调用改为：
```ts
const created = createCursorSvg(
  screenBrushSize,
  brushRoundness,
  brushAngle,
  cursorTextureForHardware,
  cursorDevicePixelRatio
);
```
`cursorDevicePixelRatio` 已在同作用域存在且已是 useMemo 依赖，无需改依赖数组。

### Task C：复核 128 设备像素上限

确认 `effectiveHardwareCursorMaxSize` 计算（约 L525）在新栅格化下仍防止超限：现在实际提交给 OS 的位图是 `canvasSizeDevice ≈ canvasSizeCss × dpr` 设备像素，而 `canvasSizeCss ≈ screenBrushSize + padding`。原逻辑 `floor(128/dpr) - 6` 限制的正是 `screenBrushSize`，使 `screenBrushSize × dpr` 不超 ~128 - 余量。**逻辑正确，无需改动**，仅在实施报告中确认这一点即可。若实施者发现边界 off-by 风险，将 `HARDWARE_CURSOR_CANVAS_PADDING` 从 6 适当增大（不超过 12），但不要改动 128 常量。

### Task D：测试

更新 `src/components/Canvas/__tests__/useCursor.test.ts`：

1. 现有调用 `__createCursorSvgForTest(...)` 的用例补 `dpr` 参数（DPR=1 时行为应与旧一致：DPR=1 下 `canvasSizeDevice === canvasSizeCss`，viewBox 与 width 相等）。
2. 现有"even width"用例（`creates hardware cursor SVG with an even width`）在 DPR=1 下应仍通过；断言逻辑改为解析 SVG 的 `width` 属性为偶数即可。
3. 新增用例：**DPR=2 时 SVG width（device px）约为 viewBox 尺寸的 2 倍**。可解析 `<svg width="(\d+)" ... viewBox="0 0 (\d+)`，断言 `Number(width) === Number(viewBoxSize) * 2`（考虑偶数化，允许 `>=`）。
4. 新增用例：**返回样式包含 `image-set` 且 hotspot 用 CSS px**。断言 `__createCursorSvgForTest(48, 100, 0, null, 2)` 结果 `toContain('image-set(')` 且 hotspot 数值与 DPR=1 时相同（hotspot 不随 dpr 变化）。
5. `getLastBtoaInput` 相关的 LOD 断言用例不受影响，保持通过。

## 6. 明确不做的事

- 不改 DOM cursor（`CanvasSurface.tsx`）。
- 不改双模式架构、不改 `HARDWARE_CURSOR_MAX_SIZE=96` / `CHROMIUM_CURSOR_DEVICE_PX_LIMIT=128` 常量、不改 LRU 缓存机制与 cache key 结构。
- 不改 `BRUSH_CURSOR_STROKE` 描边数值。
- 不引入新依赖、不新建分支、不提交 commit、不做计划外重构。
- 不改 selection/eyedropper/transform/zoom 等其他 cursor。

## 7. 验收标准

1. `pnpm check:all` 全绿（typecheck + lint + test），无新增 error（既有 warning 不计）。
2. `useCursor.test.ts` 新增/更新用例全部通过。
3. grep 确认 `createCursorSvg` 返回值包含 `image-set`：
   `grep -n "image-set" src/components/Canvas/useCursor.ts` → 至少 1 处命中。
4. 代码审查确认：SVG `width` 用 device px、`viewBox` 用 CSS px、hotspot 用 CSS px（三者不可混用）。
5. 手动验证（验收人执行，`pnpm dev`，高 DPI 显示器）：缩小笔刷切到硬件 cursor 时，描边粗细/深浅与 DOM cursor 无可感知差异；不开 OBS 也清晰。

## 8. 实施顺序

A → B → C（复核，多为确认）→ D（测试）→ `pnpm check:all`。
