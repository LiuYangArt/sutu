# Issue #122：按图层 Alpha 建立选区 — Handoff 实施计划

> 日期：2026-07-17  
> Issue：[LiuYangArt/sutu#122](https://github.com/LiuYangArt/sutu/issues/122)  
> 状态：已实施（2026-07-17，commit `d4548467`）；本文件是下一位 Agent 的自包含 handoff 计划  
> 当前分支：`master`；制定计划时工作区无已有改动  
> 目标交互：在图层面板中 `Ctrl/Cmd + 左键` 点击图层缩略图，以该图层的原始像素 Alpha 替换当前选区。

## 0. 实施结果（2026-07-17 补充）

- 按本计划 §5-§7 全量落地，改动文件与 §6 表一致；算法契约、store 事务、hook、手势、i18n 与 knowledge 文档均已完成。
- 目标测试 41/41 通过（`selection.layerAlpha.test.ts` 14、`useLayerAlphaSelection.test.tsx` 7、`LayerPanel.multiSelect.test.tsx` 20）；`pnpm build:dev` 通过；`code-change-verification --profile standard` 的 typecheck 通过，test 仅失败于 HEAD 既有用例 `useMoveTool.test.ts`（已用 HEAD 基线复现证明与本次无关）。
- 浏览器验收通过：蚂蚁线贴合笔触、空图层清选区、Undo 恢复、active/多选不变；截图存于 `artifacts/issue-122/`。
- 与计划的一处语义确认：背景图层 Ctrl+点击得到全画布选区（因其全不透明，与 Photoshop 行为一致），经产品确认保持现状。
- 已知遗留：e2e 页面内动态 import `selection.ts` 会得到第二 store 实例，验收断言应以 `.selection-overlay` 像素或 DOM 为准。

## 1. 结论先行

本任务不需要新增一套选区或蚂蚁线算法。现有代码已经具备：

- `selectionMask: ImageData`：灰度 Alpha 是真实选区权重；
- `resolveSelectionGeometryFromMask()` / `traceMaskToPaths()`：从 mask 派生 bounds 和蚂蚁线路径；
- `SelectionOverlay`：绘制现有 selectionPath；
- `GpuCanvasRenderer.readbackLayerExport()`：按图层做显式 GPU→CPU readback；
- `selectionMaskBuildId`、Worker adapter、selection history：异步选区提交和 Undo/Redo 基础设施。

建议实现一条明确的“图层 Alpha → 选区 mask”命令链：

```text
Ctrl/Cmd + thumbnail click
        |
        v
LayerPanel 只发出 layerId
        |
        v
Canvas-owned layer-alpha selection hook
        |
        +-- GPU 显示：readbackLayerExport(layerId)
        |
        +-- CPU 显示：sync pending tiles -> layer.ctx.getImageData()
        |
        v
Selection mask operation Worker
        |
        |  RGB 规范化为白色；Alpha 原样保留
        |  Alpha>0 求 bounds；Alpha>128 派生近似 contour
        v
useSelectionStore 原子替换 mask/path/bounds
        |
        +-- 一条 selection history
        +-- SelectionMaskGpu 走现有订阅上传
        +-- SelectionOverlay 走现有路径显示蚂蚁线
```

该链路是用户明确触发的非实时编辑操作，允许一次显式 readback；不得把 readback 放进 render、hover、thumbnail refresh 或笔触实时链。

## 2. Issue 需求摘要

Issue 要求：

1. 在图层列表中 `Ctrl + 左键` 点击缩略图时，以目标图层 Alpha 生成选区。
2. 实心图层应产生与形状一致的边界。
3. 模糊/半透明区域必须在最终 selection mask 中保留 Alpha 权重。
4. 蚂蚁线只需近似，不要求与软 mask 完全一致。
5. 连续点击不同图层时，最终选区必须对应最后一次点击。
6. 非目标手势保持现有图层选择/切换行为。

Issue 可用以下命令读取（仓库可能是私有的，匿名网页会返回 404）：

```powershell
gh issue view 122 --repo LiuYangArt/sutu --json number,title,body,state,labels,comments,url
```

## 3. 已确认的当前实现

### 3.1 图层面板交互冲突

- `src/components/LayerPanel/LayerPanelItem.tsx`
  - 整行 `.layer-item` 的 `onClick` 调用 `onActivate(layer.id, event)`。
  - `.layer-thumbnail` 当前没有自己的点击处理。
- `src/components/LayerPanel/index.tsx`
  - `handleLayerActivate` 把 `Ctrl/Cmd + 行点击`用于图层多选 toggle。
  - `Shift + 行点击`用于范围选择。

因此必须只在缩略图命中目标手势时 `stopPropagation()`；不能改整行 handler，否则会破坏图层多选。

### 3.2 选区真实状态与蚂蚁线

- `src/stores/selection.ts`
  - `selectionMask` 是 0–255 Alpha 权重；
  - `selectionPath` 只用于蚂蚁线；
  - `selectionMaskBuildId` 已承担异步 stale-result guard；
  - `createSnapshot/applySnapshot` 已接入历史。
- `src/stores/selectionGeometry.ts`
  - `calculateMaskAlphaBounds` 以 Alpha>0 计算真实 bounds；
  - `resolveSelectionGeometryFromMask` 调用 `traceMaskToPaths` 派生路径。
- `src/utils/selectionAlgorithms.ts`
  - 当前 contour 阈值是 Alpha>128，符合“mask 精确、蚂蚁线近似”的 Issue 语义。
- `src/components/Canvas/SelectionOverlay.tsx`
  - 已按 `selectionPath` 绘制黑白虚线，无需新增 overlay。

结论：不要复用或复制 brush-tip 轮廓算法；直接复用现有 mask→geometry seam。

### 3.3 GPU/CPU 像素来源

- `src/gpu/layers/gpuCanvasRendererReadback.ts`
  - `readbackLayerExport` 读取目标图层原始 tile，不应用图层 visibility、opacity 或 blend mode。
- `src/components/Canvas/canvasRuntime/useCanvasGpuDisplayAndExportHelpers.ts`
  - 已封装 `exportGpuLayerImageData(layerId)`。
- `src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts`
  - 已有 `syncGpuLayerToCpu(layerId)`，可保证 CPU renderer 在 fallback 路径上读取最新图层。
- `src/components/Canvas/useGlobalExports.ts` 的 `__getLayerImageDataRaw` 是导出/持久化桥，不适合作为 UI 功能依赖：
  - GPU display 不活跃时它可能返回 null；
  - 文件已接近 1000 行；
  - 它会把 UI 行为和持久化 seam 混在一起。

结论：新增 Canvas-owned 小 hook，不从 LayerPanel 直接调用 persistence export helper。

### 3.4 Worker 与历史

- 真正被使用的是：
  - `src/stores/selectionMaskOperations.ts`
  - `src/workers/selectionFeather.worker.ts`
- `src/workers/selectionMask.worker.ts` 当前没有调用方，是旧实现；不要复活第二套 Worker 协议。
- `src/stores/history.ts` 已有 `pushSelection(before)`。
- `src/components/Canvas/useSelectionHandler.ts` 展示了正确模式：先捕获 before，异步成功并原子提交后再 push 一条 history。
- `guardSelectionMutation` 会先结束 floating selection session；新入口必须走该 guard，不能直接 `useSelectionStore.setState` 绕过。

## 4. 产品语义（实施时按此锁定）

| 场景 | 预期行为 |
| --- | --- |
| `Ctrl/Cmd + 左键`点缩略图 | 用目标图层 Alpha **替换**当前选区 |
| 普通左键点缩略图 | 冒泡到现有行点击逻辑，切换活动图层 |
| `Ctrl/Cmd + 左键`点行的非缩略图区域 | 保持现有图层多选 toggle |
| `Shift + 左键`点缩略图 | 保持现有范围选择 |
| `Ctrl/Cmd + Shift/Alt + 缩略图` | 第一版不作为载入 Alpha 手势，继续现有行选择语义 |
| 点击隐藏/锁定/背景图层缩略图 | 允许读取；这是只读操作 |
| 目标图层 opacity / blend / visible | 不参与；使用原始像素 Alpha |
| 当前 selectionMode 是 add/subtract/intersect | 不参与；该手势始终是 replace/new |
| 当前 Feather 设置 | 不参与；图层自身 Alpha 已是最终软权重 |
| 自动填充选区开关 | 不触发自动填充 |
| 当前工具 | 不切换工具 |
| 当前 activeLayer / 多选集合 | 不改变 |
| 全透明图层 | 得到“无选区”；若此前有选区则清空，并进入历史 |
| 半透明图层 | selectionMask 保留每像素 Alpha；蚂蚁线以现有 >128 阈值近似 |
| 快速连续点不同缩略图 | latest-request-wins；旧 readback/Worker 结果不得覆盖新结果 |
| readback/Worker 失败 | 保留之前的稳定选区，清 pending，显示本地化错误 toast，不写历史 |

macOS 继续支持 `Meta/Cmd`，与现有图层多选实现保持一致。

## 5. 模块与接口设计

### 5.1 UI 事件边界

修改 `LayerPanelItem.tsx`：

- 增加 `onLoadAlphaSelection(id)` prop。
- 给缩略图加 `data-testid="layer-thumbnail"`。
- 缩略图 click 仅在以下条件全部满足时拦截：
  - `event.button === 0`
  - `event.ctrlKey || event.metaKey`
  - `!event.shiftKey && !event.altKey`
- 命中时 `preventDefault + stopPropagation`，调用 `onLoadAlphaSelection`。
- 未命中时不做任何事，让事件冒泡到现有 `onActivate`。

修改 `LayerPanel/index.tsx`：

- 新增薄 handler，只调用 Canvas bridge：
  `window.__canvasLoadLayerAlphaSelection?.(layerId)`。
- 不预先 `setActiveLayer`，不修改 `selectedLayerIds`。
- Promise 必须显式处理；错误由 Canvas hook记录上下文并 toast，LayerPanel 不 silent catch。
- bridge 缺失是异常状态，使用统一错误 toast，不能退回缩略图 data URL（缩略图分辨率不足且 Alpha 不可靠）。

这不是可编辑键盘快捷键，不注册 command，也不新增并行 keydown 路由。

### 5.2 Canvas-owned orchestration hook

新增建议文件：

`src/components/Canvas/canvasRuntime/useLayerAlphaSelection.ts`

建议接口：

```ts
interface UseLayerAlphaSelectionParams {
  width: number;
  height: number;
  gpuDisplayActive: boolean;
  layerRendererRef: RefObject<LayerRenderer | null>;
  gpuRendererRef: RefObject<GpuCanvasRenderer | null>;
  syncGpuLayerToCpu: (layerId: string) => Promise<boolean>;
  pushToast: (message: string, options: { variant: 'error' | 'info' }) => void;
  t: (key: string) => string;
}

type LayerAlphaSelectionStatus = 'applied' | 'empty' | 'stale';

function useLayerAlphaSelection(params): void;
```

hook 的 effect 注册并清理：

```ts
window.__canvasLoadLayerAlphaSelection =
  (layerId: string) => Promise<LayerAlphaSelectionStatus>;
```

在 `src/components/Canvas/canvasRuntime/shared.ts` 的 `Window` 声明中加入该签名。

读取逻辑：

1. 先向 selection store 预留 replacement request，拿到 `requestId` 与稳定 `before` snapshot；该步骤内部执行 `guardSelectionMutation('load-layer-alpha-selection')`。
2. 若 `gpuDisplayActive && gpuRendererRef.current`：
   - 调 `gpuRenderer.readbackLayerExport({ layerId, chunkSize: 2048 })`。
3. 否则：
   - `await syncGpuLayerToCpu(layerId)`；
   - 从 `layerRendererRef.current.getLayer(layerId).ctx.getImageData(0, 0, width, height)`读取。
4. 检查 requestId 仍是当前请求；stale 则丢弃，不 toast、不写历史。
5. 交给 selection store/operation adapter 处理 Alpha。
6. 成功后仅写一条 selection history。
7. 失败时给错误补充 `layerId/requestId/sourceMode/size`上下文，恢复旧稳定状态并 toast。

GPU readback 抛错时不要无声切到 CPU；该异常应走失败恢复。CPU 只是在 GPU display 不活跃时的正常路径。

### 5.3 Selection store 的显式 replacement 生命周期

不要在 hook 中散落 `useSelectionStore.setState`。在 `src/stores/selection.ts` 增加职责明确的动作，命名可调整，但语义必须等价：

```ts
beginLayerAlphaSelection(): {
  requestId: number;
  before: SelectionSnapshot;
};

commitLayerAlphaSelection(
  requestId: number,
  source: ImageData
): Promise<'applied' | 'empty' | 'stale'>;

failLayerAlphaSelection(
  requestId: number,
  before: SelectionSnapshot
): void;
```

硬规则：

- begin：
  - 先 `guardSelectionMutation`；
  - 终止旧 active selection mask Worker；
  - capture 稳定 before；
  - 增加 `selectionMaskBuildId`；
  - `selectionMaskPending=true`；
  - 在 readback/Worker 完成前保留旧的 mask/path/bounds，避免界面闪空。
- commit：
  - 只有 buildId 匹配才能落地；
  - 一次 set 原子提交 `hasSelection/mask/path/bounds/pending/revision/showMarchingAnts`；
  - 空 Alpha 原子提交为无选区；
  - stale 不修改状态。
- fail：
  - 只有 buildId 匹配才恢复 before 并清 pending；
  - 不吞掉异常，调用方记录上下文并 toast。
- 新请求在旧请求未完成时复用最早的稳定 before，避免把 `pending=true` 快照写进历史。
- 成功后：
  - 若 before 有选区或结果非空，push 一条 `selection` history；
  - empty→empty 不写 no-op history；
  - stale/fail 不写 history。

如果实际编码时更适合把 before/request bookkeeping 放进 hook，可这样做，但 store 的 durable state mutation仍必须经公开 action，且上述竞态语义不可变。

### 5.4 扩展现有 SelectionMaskOperation

在 `src/stores/selectionMaskOperations.ts` 的 union 增加：

```ts
{
  kind: 'replace-from-layer-alpha';
  source: ImageData;
}
```

结果继续复用现有：

```ts
{
  mask: ImageData;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
}
```

在活跃 Worker `src/workers/selectionFeather.worker.ts` 增加对应协议：

1. source 尺寸必须与文档尺寸一致；不一致抛带尺寸上下文的错误。
2. 原地规范化 buffer，避免第二个全画布 RGBA allocation：
   - Alpha>0：R/G/B=255，A 保持源值；
   - Alpha=0：RGBA=0。
3. Alpha>0 扫描 bounds。
4. 用现有 `traceMaskToPaths` 产生近似路径（现有阈值 >128）。
5. 把同一个 buffer transfer 回主线程。

对 `replace-from-layer-alpha`，source 是独占的 readback/getImageData 结果，adapter 可以 transfer ownership；不要像现有 base selection mask 一样先 clone。现有 selectionMask 仍不得被 detach。

不要启用旧的 `src/workers/selectionMask.worker.ts`，也不要同时运行两套 active job coordinator。

## 6. 建议改动文件

| 文件 | 改动 |
| --- | --- |
| `src/components/LayerPanel/LayerPanelItem.tsx` | 缩略图精确命中 modifier-click，阻止事件冒泡 |
| `src/components/LayerPanel/index.tsx` | 调用 Canvas bridge；保留现有 row 多选 |
| `src/components/Canvas/canvasRuntime/useLayerAlphaSelection.ts` | 新增 GPU/CPU 像素读取、latest-wins、历史与 toast 编排 |
| `src/components/Canvas/index.tsx` | 传入 renderer/sync 依赖并安装新 hook |
| `src/components/Canvas/canvasRuntime/shared.ts` | 声明 Window bridge |
| `src/stores/selection.ts` | replacement request 生命周期和原子状态提交 |
| `src/stores/selectionMaskOperations.ts` | 新 operation kind、transfer/stale/error 处理 |
| `src/workers/selectionFeather.worker.ts` | 原地 Alpha→selection mask 与 geometry 派生 |
| `src/locales/en-US.json` | 错误/空图层提示 key（若产品决定显示空提示） |
| `src/locales/zh-CN.json` | 与 en-US 同步 |
| `src/components/LayerPanel/__tests__/LayerPanel.multiSelect.test.tsx` | 交互冲突回归 |
| 新增 selection/hook 测试 | soft alpha、empty、history、failure、latest-wins |
| `docs/knowledge/features/layers.md` | 补充该交互 |
| `docs/knowledge/features/selection-tool.md` | 补充“从图层透明度载入选区” |

不要修改 Rust、原生输入链路、UnifiedSessionRouterV3、笔刷实时链或快捷键 registry。

## 7. 实施顺序

### Task 1：先锁算法契约

为 `replace-from-layer-alpha` 写测试，再实现 operation：

- 2×2/4×4 fixture 验证 Alpha 0/64/128/255 原样进入 selection mask；
- RGB 输入值不得影响 mask；
- bounds 只看 Alpha>0；
- 蚂蚁线路径允许忽略 Alpha≤128；
- 全透明输入返回 `hasSelection=false/mask=null/path=[]/bounds=null`；
- 尺寸错误抛上下文化异常。

验收：不涉及 React 时即可稳定证明“真实软 mask”和“近似轮廓”已分离。

### Task 2：实现 store replacement 事务

实现 begin/commit/fail 与 requestId：

- 测 latest request 覆盖 earlier request；
- 测 stale 结果不能落地；
- 测 pending 期间旧稳定选区仍保留；
- 测失败恢复旧选区；
- 测成功 revision/buildId 单调增长；
- 测 empty 清除已有选区；
- 测 history 只由成功最终请求产生。

### Task 3：接 Canvas 像素来源

实现新 hook：

- GPU active 只调 `readbackLayerExport`；
- CPU mode 先 sync，再读目标 layer ctx；
- target layer 不存在时失败并恢复；
- GPU 失败不 silent fallback；
- 快速请求 A/B，A 晚返回时不能覆盖 B；
- effect unmount 后 bridge 清理且异步结果不能落地。

### Task 4：接 LayerPanel 手势

- 添加 thumbnail test id/handler；
- 只拦截精确 `Ctrl/Cmd + primary click`；
- 普通缩略图点击继续激活；
- Ctrl 行点击继续多选；
- Shift 缩略图点击继续范围选择；
- modifier thumbnail load 后 activeLayerId、selectedLayerIds、anchor 不变；
- 锁定/隐藏图层仍可触发。

### Task 5：文案与知识文档

若实现错误或空图层提示，至少同步：

- `selection.layerAlpha.error`
- `selection.layerAlpha.empty`（可选；若不显示则不新增）

更新 layers/selection knowledge 文档，不写入 `deprecated/`。

## 8. 自动化测试矩阵

### LayerPanel

1. plain thumbnail click → 现有 active layer 切换。
2. Ctrl thumbnail click → bridge 收到正确 layerId；行选择 handler 不触发。
3. Meta thumbnail click → 与 Ctrl 相同。
4. Ctrl row body click → 仍切换多选。
5. Shift thumbnail click → 仍走范围选择。
6. Ctrl+Shift thumbnail → 不触发 load-alpha，保持现有选择逻辑。
7. target layer locked/hidden → bridge 仍被调用。

### Selection operation/store

1. 实心矩形 Alpha → bounds/path 与形状一致。
2. 软边 Alpha → mask 精确保留 64/128/255。
3. Alpha 全 0 → 清空选区。
4. 两个不相连岛 → mask 全部保留，path 可含多个 contour。
5. 带洞形状 → mask 正确；蚂蚁线按现有算法允许近似。
6. A 慢/B 快 → 最终为 B。
7. Worker error → before 完整恢复、pending=false。
8. successful load → Undo 恢复 before，Redo 恢复 loaded selection。
9. 载入时不触发 selection auto-fill。
10. 载入后现有 brush/fill/transform 继续消费同一 selectionMask。

### GPU/CPU adapter

1. GPU active → 不调用 CPU `getImageData`/sync。
2. CPU active → 调一次 sync，再读目标图层。
3. 使用 raw layer Alpha：visibility/opacity/blend 不改变结果。
4. 读取明确由点击触发；render/rerender 不增加 readback 次数。

## 9. 手动验收

启动前先确认 URL：`http://localhost:1420`。使用可见终端运行：

```powershell
pnpm dev:frontend
```

用 Codex 内置浏览器验证本地页面：

1. 新建实心图层，Ctrl 点缩略图：蚂蚁线贴合形状。
2. 用软笔刷画半透明边缘，载入后：
   - 蚂蚁线可近似；
   - 用该选区填充/绘画时软权重可见。
3. 当前激活 A，Ctrl 点 B 缩略图：选区来自 B，但 active layer 仍是 A。
4. 隐藏、锁定 B 后仍可载入其 Alpha。
5. Ctrl 点行非缩略图区域仍是多选。
6. 连续快速点 A/B/C，最终稳定对应 C，无旧结果闪回。
7. 全透明图层会清空旧选区；Undo 恢复旧选区。
8. GPU 模式与 CPU fallback 模式结果一致。
9. 大画布上操作只在点击时发生一次 readback/Worker job，空闲和绘画期间无持续任务。
10. skysphere 文档先按文档平面 Alpha 处理；球面视图使用现有 projection。若只有跨 seam 蚂蚁线近似问题，记录为独立 follow-up，不在本任务复制投影系统。

## 10. 验证命令

本任务修改 `src/**`，必须执行 `code-change-verification`。

先跑目标测试（文件名按实际新增文件调整）：

```powershell
pnpm vitest run src/components/LayerPanel/__tests__/LayerPanel.multiSelect.test.tsx
pnpm vitest run src/stores/__tests__/selection.layerAlpha.test.ts
pnpm vitest run src/components/Canvas/canvasRuntime/useLayerAlphaSelection.test.tsx
```

Worker 由 Vite 单独打包，目标测试通过后还要跑 frontend build：

```powershell
pnpm build:dev
```

最后执行标准验证：

```powershell
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

若触碰范围扩展到 Rust，再按仓库规则追加 Rust 检查；按本计划不应触碰 Rust。

交付时报告：

- `status`
- `summary`
- 目标测试结果
- `build:dev` 结果
- verification JSON 的 status/failed_checks/warnings
- 手动验收结果与截图/artifact 路径
- `next_action`（仅在确有遗留时）

## 11. 风险与失败处理

### 全画布内存

当前 selectionMask 本身就是全画布 RGBA `ImageData`，因此本任务无法在不重构选区数据模型的前提下做到纯 sparse mask。降低峰值的方法：

- GPU/CPU source buffer 视为独占，直接 transfer 到 Worker；
- Worker 原地改 RGB，保留 Alpha；
- 不 clone source；
- 不同时保留 thumbnail/data URL 中间物；
- stale source 尽快释放引用。

把 selectionMask 改成 tiled/alpha-only 是独立架构任务，不要夹带进 #122。

### 轮廓算法

当前 Moore contour 对洞、多岛和超大 mask 可能不完美，但 Issue 已允许蚂蚁线近似。只要最终 mask 正确，第一版不要重写 Marching Squares。若自动测试暴露死循环或灾难性复杂度，才单独缩小复现并治理。

### 异步竞态

只靠“Worker 返回时看一下 requestId”不够；readback 也在 Worker 之前异步。requestId 必须在点击开始时预留，并覆盖 readback + Worker 全链。

### floating selection

图层 Alpha 载入是 selection mutation。必须先通过 `guardSelectionMutation`结束/锚定现有 floating selection；否则可能留下悬浮像素与新 selectionMask 不一致。

### 错误恢复

- 旧稳定选区在 pending 期间保留；
- 当前 request 失败才清 pending/恢复；
- stale request 不得恢复旧快照，以免覆盖更新；
- 不允许 `.catch(() => null)`；
- toast 使用 i18n key；
- 日志包含 layerId、requestId、来源模式和尺寸。

## 12. 明确不做

- 不实现 Shift/Ctrl 的选区 add/subtract/intersect 组合手势。
- 不修改 Photoshop 式 50% 警告语义之外的选区规则。
- 不把 LayerPanel 直接依赖 GPU renderer。
- 不从缩略图图片反推 Alpha。
- 不新增长期 `keydown` 监听。
- 不新增第二套 selection store/overlay/Worker coordinator。
- 不重构为 tiled selection mask。
- 不修改笔刷输入/渲染主链。
- 不创建分支、不提交、不推送，除非用户另行明确要求。

## 13. 建议 Skills

实施 Agent 应使用：

1. `code-change-verification`：源代码完成后的强制验证。
2. `browser:control-in-app-browser`：启动 `http://localhost:1420` 后做 UI/视觉与交互验收。
3. `windows-patch-fallback`：Windows 文件编辑。
4. 如仅需复核方案，可用 `code-review`；不需要输入链路取证 skill，本任务不涉及 WinTab/PointerEvent 一致性。