# Artboard ↔ Canvas 桌面端切换性能优化 Handoff 计划

> 状态：部分实施（核心路径与自动化验证完成；真实 Tauri 性能验收待采集）
>
> 日期：2026-07-18
>
> 审计基线：`74d7b4f`（实施前必须重新检查 `git status` 并保留无关改动）
>
> 适用范围：macOS / Windows Tauri 桌面端，主格式 `.sutu`，同时保持 Web runtime 语义正确
>
> 优先级：P0 Return，P1 Enter，P1 性能观测
>
> 建议 skills：`diagnosing-bugs`、`code-change-verification`、`verification-before-completion`

## 0. Handoff 速览

### 0.1 一句话目标

把 `Canvas -> Artboard` 从“先完整导出、再切界面”改成“先返回可交互 Artboard，再按 generation 安全提交快照”，并让同一 Canvas 的 warm re-enter 真正复用已驻留的可编辑会话。

### 0.2 当前确定结论

1. Return 是最高收益点：`returnToBoardAction()` 在切换 `appMode` 前等待全图层 PNG、thumbnail、flattened PNG 和多次深拷贝。
2. Enter 已移除前台 board persist barrier，也有 LazyCanvas 预热和隐藏挂载；但 warm cache 仍会同步 clone、重挂 document shell，并在下一帧完整 hydrate。
3. 2026-04-14/17/19 计划中“后台 return commit 已完成”的描述已被 2026-04-22 workspace runtime 重构反转；不得按旧进度表恢复代码。
4. 现有 `artboard-perf` 只能做人工趋势诊断：关键计时没有覆盖 React commit/paint，report 中两个 return label 没有生产打点。
5. 本机没有可用的历史 Tauri NDJSON 样本；实施者必须先建立真实基线，不能以一次浏览器点击耗时作为性能承诺。

### 0.3 完成定义

- Return 点击后不再等待 full snapshot 才显示 Artboard；真实 first paint P95 `< 50ms`。
- 未修改 Canvas 命中 zero-change fast path，不做 raster readback、PNG encode 或 snapshot clone。
- dirty return 后 Artboard 可立即选择、移动，并可进入其他 Canvas；后台提交不覆盖新会话。
- 同一 item 的 warm re-enter 在 resident session 有效时跳过 shell remount 和 layer hydrate；first interactive P95 `< 120ms`。
- 后台失败进入 `retrying/unsynced`，不回滚已显示 preview，不丢 dirty ownership。
- 性能报告能区分 runtime、warm/cold、canvas size、layer count、return path，并能以阈值失败退出。
- 最小功能测试、桌面 Tauri 样本和 `code-change-verification` 最高必要 profile 全部通过。

## 1. 文档关系与边界

### 1.1 本文取代的旧实施结论

下列文档仍可作为历史设计背景，但其进度和文件清单不是当前事实：

- `docs/plans/2026-04-14-artboard-canvas-desktop-web-parity-plan.md`
- `docs/plans/2026-04-17-desktop-artboard-canvas-performance-optimization-plan.md`
- `docs/plans/2026-04-19-canvas-return-dirty-tile-optimization-plan.md`

特别注意：旧 `src/artboard/returnCommit.ts`、`returnCommitState`、zero-change fast path 和后台 return commit 已被删除。本文要求按当前 workspace runtime 重新建立窄 contract，禁止机械 cherry-pick 或照搬旧实现。

### 1.2 范围内

1. `artboard-browse -> artboard-inline-edit` 的用户可感知 enter 延迟。
2. `artboard-inline-edit -> artboard-browse` 的用户可感知 return 延迟。
3. Return snapshot/preview/persist 的 generation、ownership、失败重试和重复点击保护。
4. 同一 Canvas 的 resident editable session fast path。
5. 真实 paint/interactive 指标、固定 fixture、报告阈值和 macOS Tauri smoke。

### 1.3 范围外

1. Artboard item move/pan/zoom 的新一轮架构重构；现有 transient interaction 保持不变。
2. 笔刷渲染、输入路由、WinTab/macnative/PointerEvent 主链。
3. PSD/ORA 独立文件工作流重构。
4. 大 board 启动时从 eager snapshot 转为 on-demand transport；见 §11 后续项。
5. 为了性能改成吞异常、silent fallback 或降低 preview 正确性。

## 2. 当前代码事实

### 2.1 Enter 数据流

```text
Toolbar command / item double-click
  -> ArtboardWorkspace.flushTransientRuntime()
  -> store.enterSelectedCanvas()
  -> resolveWarmCanvasProjectData() + snapshot/payload clone
  -> activateLinkedCanvasEntry()
       -> mountProjectShellIntoDocument()（warm 时仍同步执行）
       -> appMode = artboard-inline-edit
       -> requestAnimationFrame(startCanvasHydrationJob)
  -> hydrateProjectLayerImages()
       -> __loadLayerImages（逐层 decode/draw/thumbnail）
       -> composite
  -> canvasEntryState = ready
  -> background board persist
```

关键证据：

- 入口会先 flush transient，但不是持久化屏障：`src/components/Artboard/ArtboardWorkspace.tsx` 的 `handleEnterSelectedCanvas`、`handleItemDoubleClick`。
- cache resolve 在 `enter click -> mode switch` 计时开始前发生：`src/artboard/storeCanvasNavigation.ts::enterSelectedCanvasAction`。
- warm shell 在 `appMode` 切换前同步 mount：`src/artboard/linkedCanvasSession.ts::activateLinkedCanvasEntry`。
- warm data 仍完整 hydrate：`src/artboard/canvasEntry.ts::startCanvasHydrationJob`。
- loader 当前逐层处理并同步更新 layer thumbnail：`src/components/Canvas/useGlobalExportsLayerLoader.ts`。
- Canvas 模块/组件在 browse idle 后隐藏挂载，但这只是 warm shell，不是 warm editable session：`src/hooks/useArtboardCanvasWarmup.ts`、`src/App.tsx`。

### 2.2 Return 数据流

```text
Toolbar Return to Artboard
  -> store.returnToBoard()
  -> returnToBoardAction()
       -> await buildCurrentProjectSnapshot({
            includeThumbnail: true,
            includeFlattenedImage: true,
            includeLayerPngBytes: true
          })
            -> finalize active Canvas readback state
            -> N raster layer GPU readback + PNG encode
            -> independent thumbnail composite/readback/encode
            -> independent flattened composite/readback/encode
       -> flattened PNG -> base64 preview
       -> clone snapshot into managedSnapshots
       -> clone snapshot into canvasProjectDataCache
       -> appMode = artboard-browse
       -> queued persist
```

关键证据：

- 前台 barrier：`src/artboard/storeCanvasNavigation.ts::returnToBoardAction`。
- full snapshot 构建：`src/artboard/projectBridge.ts::buildCurrentProjectSnapshot`。
- raster/flatten/thumbnail 导出：`src/components/Canvas/useGlobalExports.ts`。
- preview 同步构建：`src/artboard/runtimeSnapshot.ts::applySnapshotToBoard`、`src/artboard/utils.ts::resolvePreviewDataUrl`。
- Return button 直接 fire-and-forget，无 in-flight guard：`src/components/Toolbar/index.tsx`。
- `displayPreviewCanvases` 和 `__getFlattenedImageDisplayCanvas` 已提供 live preview seam：`src/components/Artboard/ArtboardItemCard.tsx`、`src/components/Canvas/useGlobalExports.ts`。

### 2.3 当前缓存与持久化事实

1. `snapshotCache.ts` 的 desktop LRU 上限为 3，但 get/touch/return 都会深拷贝 snapshot/payload。
2. `cloneProjectSnapshot()` 会复制 raster byte arrays；大画布/多层下会增加主线程和内存峰值。
3. `canvasDirtyTiles` 已跟踪 GPU stroke dirty tiles，但不能单独证明 document 未修改；图层 metadata、resize、floating edit 等也会修改文档。
4. `persistQueue.ts` 只合并 board persist job，不拥有 Canvas snapshot/readback 的 generation，也不能防止旧 return 覆盖新 enter。
5. 当前 internal/autosave 首先写 IndexedDB workspace；桌面 `.sutu` 写入只在明确的 desktop save 路径发生。不得把“background persist 已排队”等同于“新 snapshot 已安全持久化到 `.sutu`”。

## 3. 必须保持的不变量

1. 进入 inline edit 前仍必须 `flushTransientRuntime()`，避免 board viewport/transform 丢失。
2. 活动 stroke、floating selection/transform 必须在 readback contract 定义的边界完成或安全冻结；不能读到挖洞但未合成浮层的像素。
3. Artboard preview 必须包含最新可见合成结果；thumbnail 不能替代主 preview 的高清 contract。
4. 后台任务只能提交自己 generation/item/session 的结果；过期任务必须丢弃结果，但不得误清新 generation 的 dirty 状态。
5. 任意时刻只有一个 owner 可以读写全局 Canvas document/renderer；后台任务与进入另一 item 不能并发使用同一可变 renderer。
6. persist 成功后才能清除对应 generation 的 dirty ownership；失败必须保留可重试数据。
7. Web 与 Tauri 共用的 core 状态机必须保持一致；平台持久化差异留在 adapter/persistence 层。
8. 不新增长期并行的 UI/shortcut 分发路径；Return 仍由 unified command/UI action 进入 store action。
9. 开发阶段 let it crash：边界错误补充 itemId/generation/phase 后 rethrow；只有 background orchestration 边界可以转成明确的 `unsynced` 产品状态。

## 4. 目标架构

### 4.1 Return：Foreground transition 与 Background commit 分离

新增一个小而明确的 return runtime 模块，建议位置：

```text
src/artboard/returnRuntime.ts
  beginReturnTransition()
  startReturnCommit()
  isReturnGenerationCurrent()
  settleReturnCommit()
  retryReturnCommit()
```

建议状态：

```ts
interface ArtboardReturnRuntimeState {
  generation: number;
  itemId: string;
  phase: 'transitioning' | 'capturing' | 'persisting' | 'retrying';
  startedAtMs: number;
  error: string | null;
}
```

不要把二进制 snapshot、canvas 或 GPU resource 存进 Zustand。runtime state 只表达 ownership/generation/phase；重 payload 由闭包或模块级 job 持有，任务完成后释放。

目标顺序：

```text
click
  -> reject duplicate return for same active session
  -> reject unsafe active stroke/floating transition, or synchronously freeze a stable owner token
  -> capture resident-session token + generation（不做像素 readback/PNG encode）
  -> appMode = artboard-browse（Artboard 下一次 paint 可见）
  -> keep Canvas hidden and leased to this return generation
  -> background job finalizes readback state and obtains immutable display/snapshot data
  -> publish displayPreviewCanvases[itemId] when ready
  -> background snapshot/dirty payload build
  -> update managed snapshot/cache/preview head iff generation current
  -> persist via queue
  -> clear dirty ownership iff same generation persisted
  -> release Canvas lease or transfer it to same-item resident session
```

### 4.2 Enter：Resident editable session

引入显式 resident session contract，禁止用“Canvas 组件还挂着”隐式推断可复用：

```ts
interface ResidentCanvasSession {
  boardId: string;
  itemId: string;
  generation: number;
  documentRevision: string;
  state: 'ready' | 'leased-for-return' | 'invalid';
}
```

最小 fast-path 条件必须同时满足：

1. boardId/itemId 匹配。
2. Canvas workspace/renderer 仍挂载且 loader ready。
3. resident generation 没有被过期 commit、其他 item enter、load/new/open/reset 失效。
4. document dimensions/layer identity 与 session token 一致。
5. 没有 unresolved return failure 需要独占同一 renderer。

命中时：只恢复 linked session、viewport/presentation 和 command chrome，直接将 `canvasEntryState='ready'`；不得再执行 `mountProjectShellIntoDocument()` 或 `hydrateProjectLayerImages()`。

未命中时：保留现有 cold/warm snapshot hydrate 路径，不做 silent resident fallback。

### 4.3 Zero-change return

zero-change 判定不得只看 dirty tiles。建议在 enter ready 时记录 durable entry token：

```ts
interface CanvasEntryRevisionToken {
  documentDirty: boolean;
  documentShapeHash: string; // size/dpi/layer ids/order/visibility/opacity/blend
  layerBitmapRevisions: Record<string, number | null>;
  pendingResizeGeneration: number | null;
  floatingEditGeneration: number | null;
}
```

Return 时重新计算并比较；只有所有维度一致、无 active stroke/floating edit、无 pending resize 时才允许 zero-change。命中后：

- 立即切 browse；
- 复用 entry preview/snapshot；
- 不标记 dirty，不启动 raster export；
- 仍更新 recent linked-session reference；
- resident session 保持 `ready`，便于快速重进。

## 5. 分阶段实施计划

### Phase 0：建立可信测量闭环

#### 目标

先让每个后续改动有能变红/变绿的真实信号。

#### 改动

1. 在最早 UI action 处启动 enter/return flow，而不是 cache resolve 或 hydration job 内才开始。
2. 在 `App`/`AppCanvasWorkspace`/`ArtboardWorkspace` 的 layout effect 后安排双 rAF，记录：
   - `enter click -> canvas shell painted`
   - `enter click -> first interactive stroke ready`
   - `return click -> artboard painted`
   - `return click -> artboard pointer enabled`
   - `return click -> preview head published`
   - `return click -> durable persist settled`
3. 给 snapshot 子阶段增加：stroke/floating finalize、layer export、flatten readback、thumbnail、preview encode、clone/cache、persist。
4. 每条记录固定带：`runtime`、`board_item_count`、`canvas_width/height`、`layer_count`、`cache_state/source`、`return_path`、`generation`、`status`。
5. 扩展 `scripts/artboard-perf-report.mjs`：
   - `--baseline <file>` 对比；
   - `--thresholds <file>` 或内置 versioned threshold；
   - 样本不足 20 或超阈值非零退出；
   - 统计 failure count/rate；
   - 为 parser/aggregation/threshold 增加 node 单测。
6. 新增固定 Artboard navigation fixture/runner。首版可用内部 test hook 驱动 store action，但 paint 指标必须来自真实 Tauri WebView，不得只靠 jsdom。

#### 文件

- `src/artboard/perf.ts`
- `src/artboard/storeCanvasNavigation.ts`
- `src/App.tsx`
- `src/AppCanvasWorkspace.tsx`
- `src/components/Artboard/ArtboardWorkspace.tsx`
- `scripts/artboard-perf-report.mjs`
- 新增 `scripts/artboard-navigation-benchmark.mjs` 或等价窄 runner
- 对应 Vitest/Node tests 与 macOS Tauri smoke

#### 基线矩阵

每个 case 至少 20 次，cold/warm 分开进程或显式清 cache：

| Case | Runtime | Board | Canvas | Layers | Path |
| --- | --- | ---: | ---: | ---: | --- |
| A | Tauri macOS | 20 items | 1920×1080 | 1 | warm enter / clean return |
| B | Tauri macOS | 20 items | 2048×2048 | 10 | warm enter / dirty return |
| C | Tauri macOS | 20 items | 4096×4096 | 20 | warm enter / dirty return |
| D | Tauri macOS | 20 items | 2048×2048 | 10 | cold enter |
| E | Web | 同 B | 同 B | 同 B | parity reference |

#### 验收

- 同一次点击的 flowId 能贯穿 action、paint、interactive、preview、persist。
- report 中不再存在“默认列出但生产代码不发”的 label。
- runner 可重复执行，输出 NDJSON/JSON report 到 `artifacts/artboard-navigation/`（目录已被 gitignore）。

### Phase 1：Return immediate transition + generation guard

#### 目标

先移除“full snapshot 完成后才切 UI”的确定性屏障，不同时做 dirty-tile 深化。

#### 改动

1. 把 current `returnToBoardAction()` 拆为 foreground transition 和 background job。
2. foreground 只做安全 ownership/token 检查、mode switch、selection/session UI state 更新和 generation 发布；不得执行像素 readback、flatten、PNG encode 或全量 clone。若 active edit 无法同步冻结为稳定 owner token，本次 return 必须显式拒绝/短暂留在 Canvas，不能读半完成状态。
3. Canvas 在 background job 完成前保持 hidden mounted，不能因 browse render 条件卸载。
4. 增加 duplicate click/in-flight guard；第二次 Return 对同一 linked session 是 no-op，不能并发 full export。
5. job 的每次异步边界后检查 boardId/itemId/generation；过期结果不得 set store。
6. 进入另一 item 时：
   - 若旧 job 尚未完成且依赖全局 renderer，必须先完成 immutable capture 后释放 lease；
   - 未完成 immutable capture 时，新 enter 显式等待/显示 shell，不得让两个 owner 并发读写 renderer。
7. 后台错误更新 `itemSyncStatuses[itemId]` 为 `retrying/unsynced`，保留 retry payload/dirty ownership；不得把 app 切回 Canvas。
8. 任务结束、取消、HMR/unmount 时清理 lease 和暂存 display canvas。

#### 文件

- 新增 `src/artboard/returnRuntime.ts`
- `src/artboard/storeCanvasNavigation.ts`
- `src/artboard/types.ts`
- `src/stores/artboard.ts`
- `src/App.tsx`
- `src/components/Toolbar/index.tsx`
- `src/components/Artboard/ArtboardWorkspace.tsx`
- `src/components/Artboard/ArtboardItemCard.tsx`

#### 测试

1. snapshot promise 未 settle 时，`appMode` 已是 browse。
2. 同 session 连续点击 Return 只启动一个 job。
3. Return A 后立即 enter B：A 完成不能覆盖 B 的 linked session/document/cache。
4. A generation 1 失败、generation 2 成功：generation 1 不能清 generation 2 dirty state。
5. background error 保留 Artboard 可交互并设置 unsynced。
6. hidden Canvas lease 生命周期恰好 acquire/release 一次。

### Phase 2：Live preview + zero-change fast path

#### 目标

Return 当帧有最新视觉反馈；clean return 不做任何 raster export。

#### 改动

1. 将 `__getFlattenedImageDisplayCanvas` 作为“immutable display copy” contract 使用；如果返回值仍可能依赖 live renderer，先在 export seam 内 clone 后再发布。
2. foreground transition 后优先写 `displayPreviewCanvases[itemId]`；持久化 preview URL 仍在后台生成。
3. snapshot 成功后以 durable preview URL 替换 live canvas，并释放旧 canvas 引用。
4. 实现 §4.3 revision token；clean 命中后跳过 display readback、layer PNG、flatten PNG 和 persist dirty write。
5. 文档 metadata 修改、resize、floating edit、GPU-only paint 都必须使 token 失效。

#### 文件

- `src/components/Canvas/useGlobalExports.ts`
- `src/stores/fileCanvasExport.ts`
- `src/artboard/storeCanvasNavigation.ts`
- `src/artboard/runtimeSnapshot.ts`
- `src/stores/document.ts` 或新增只读 revision helper
- `src/stores/canvasDirtyTiles.ts`
- floating edit/session 只读 generation seam

#### 测试

1. clean return 不调用任何 export function。
2. metadata-only layer change 不误判 clean。
3. GPU stroke dirty tile、resize、floating edit 均走 dirty path。
4. live preview 包含 floating content，且切到 durable URL 不闪空白。
5. old display canvas 在 item 删除、board 切换、job settle 后释放。

### Phase 3：Background snapshot 降本与 dirty-tile contract

#### 目标

在 UI 已快速返回的基础上，降低后台任务对 Artboard 交互和下一次 enter 的资源争用。

#### 改动顺序

1. 复用一次 flattened readback：由同一 immutable composite 派生 live preview、thumbnail 和 flattened PNG，删除当前 thumbnail/flatten 两次独立 composite/readback。
2. layer PNG 使用 bitmap revision cache：未变 layer 复用 entry snapshot bytes，只导出 revision 变化的 raster layer。
3. 对 `.sutu` dirty return 恢复 slim shell + dirty tile payload，但必须以当前 workspace repo/persist contract 重做：
   - 先 capture dirty tile snapshot；
   - 生成 payload 后再把 ownership 移交给 persist generation；
   - persist 成功才 reset 对应 tile；
   - resize、layer topology change、无法取得 payload 时明确走 full snapshot path。
4. PNG encode/readback 分片或放到可用的 worker/native adapter；不得用连续微任务饿死 browse frame。
5. 明确 Web IndexedDB 与 desktop `.sutu` 两层持久化结果，分别记录 settled/error，不能混成一个 `success`。

#### 文件

- `src/artboard/projectBridge.ts`
- `src/artboard/returnRuntime.ts`
- `src/artboard/desktopSaveOptions.ts`
- `src/artboard/sutuSavePayload.ts`
- `src/artboard/persistence.ts`
- `src/stores/fileCanvasExport.ts`
- `src/stores/canvasDirtyTiles.ts`
- 必要的 `src-tauri/src/workspace/*`，若 contract 确实需要扩展

#### 测试

1. 20-layer snapshot 中只变 1 layer，只导出 1 layer。
2. thumbnail/flatten/live preview 共享一次 composite readback。
3. dirty tile persist 失败后 retry payload 仍在；成功后恰好清一次。
4. resize/topology/floating edit 无法安全增量时明确 full path，不产生混合快照。
5. Artboard browse frame 在后台 commit 期间仍满足 P95 预算。

### Phase 4：Resident editable session fast re-enter

#### 目标

完成 Return 优化后，再让同一 Canvas 的快速往返真正跳过 hydrate。

#### 改动

1. 建立 §4.2 resident session token 和 invalidation API。
2. browse hidden Canvas 保持相同 document/renderer，不再由 warmup effect 的时序决定是否可复用。
3. same-item enter 命中 fast path 后直接恢复 inline presentation、viewport、toolbar/side panels 和 input readiness。
4. 以下事件必须 invalidate：enter other item、new/open/restore board、document reset、resident job unrecoverable failure、renderer/device loss、Canvas unmount/HMR。
5. miss path 继续走当前 snapshot cache + hydrate；对 miss reason 打点。
6. 完成 resident path 后再评估是否值得：
   - 预加载 Canvas chrome；
   - layer decode 有界并行；
   - layer thumbnail 延后到面板可见。

#### 文件

- 新增 `src/artboard/residentCanvasSession.ts`
- `src/artboard/linkedCanvasSession.ts`
- `src/artboard/canvasEntry.ts`
- `src/artboard/storeCanvasNavigation.ts`
- `src/hooks/useArtboardCanvasWarmup.ts`
- `src/App.tsx`
- `src/AppCanvasWorkspace.tsx`
- `src/components/Canvas/useGlobalExportsLayerLoader.ts`（仅后续低优先项）

#### 测试

1. return A -> enter A 命中 resident，不调用 shell mount/hydrate。
2. return A -> enter B 必须 miss，加载 B 正确。
3. A background generation 过期不能 invalidate 新 A session。
4. device loss/unmount 后必须 miss，不能复用失效 GPU resource。
5. resident fast path 保留 history、selection、viewport 和 active layer 语义；若产品决定只保留文档像素而重置 transient UI，必须先在本文决策记录中更新。

### Phase 5：Acceptance gate 与清理

1. 固定并提交 benchmark threshold schema，不提交本机大型 artifacts。
2. 删除旧/失真的 perf labels 和临时 debug hooks。
3. 检索并清除 `[DEBUG-*]`/临时 generation logs。
4. 更新：
   - `docs/testing-strategy.md` 的运行命令、日志和 artifact 路径；
   - 必要时更新 `docs/architecture.md` 的 navigation ownership；
   - 将本文状态改为 Implemented，记录 commit 与最终 P50/P95。
5. 运行最高必要验证层级；Strict 后不要重复 Standard/check:all。

## 6. 性能目标与失败门槛

| 指标 | Warm 目标 | Cold/dirty 目标 | 说明 |
| --- | ---: | ---: | --- |
| enter click -> shell painted | P95 `< 80ms` | P95 `< 150ms` | 从 UI action 最早入口计时 |
| enter click -> first interactive | P95 `< 120ms` | P95 `< 350ms` | ready 且输入实际可消费 |
| return click -> Artboard painted | P95 `< 50ms` | P95 `< 50ms` | 不等待 snapshot |
| return click -> pointer enabled | P95 `< 60ms` | P95 `< 60ms` | 可选择/移动 item |
| return click -> preview head | P95 `< 120ms` | P95 `< 300ms` | live canvas 或 durable preview |
| durable persist settled | P95 `< 1200ms` | 分场景报告 | 不能阻塞 UI；失败率单列 |

规则：

1. 样本数 `< 20` 不得给 P95 通过结论。
2. dev debug build 只能用于瓶颈诊断；acceptance 数字以固定 macOS release/dev-release profile 为准。
3. 阈值比较必须使用同一机器、fixture、viewport 和 build profile。
4. 任一数据正确性测试失败时，性能数字无效。

## 7. 验证命令

实施者应按实际改动选择最高必要层级；预计会触及 `src/**` 和 `scripts/**`，必须执行 `code-change-verification`。

### 7.1 快速迭代

```bash
pnpm -s vitest run \
  src/artboard/__tests__/storeCanvasNavigation.test.ts \
  src/artboard/__tests__/linkedCanvasSession.test.ts \
  src/artboard/__tests__/persistQueue.test.ts \
  src/components/Artboard/ArtboardWorkspace.test.tsx \
  src/AppCanvasWorkspace.test.tsx
```

新增 module 后将其测试显式加入此组。

### 7.2 项目验证

```bash
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

若改动触及 Rust workspace/persistence contract，standard 之外按 skill 输出运行 Rust lib tests；合并前使用：

```bash
pnpm verify:strict
```

### 7.3 性能采样

```bash
# Tauri WebView 中启用后重启
localStorage.setItem('sutu.artboardPerf', '1')

pnpm benchmark:artboard-report -- --file '/absolute/path/artboard-perf-....ndjson' --json
pnpm benchmark:workspace
```

Phase 0 完成后，以新增 navigation runner 命令取代人工点击；最新报告和 trace 写入：

```text
artifacts/artboard-navigation/<session>/
```

## 8. 必须新增的回归场景

### 8.1 正确性矩阵

1. clean/dirty × 1/20 layers × 2K/4K canvas。
2. pixel edit、layer metadata edit、layer reorder、resize、floating edit、undo/redo 后 return。
3. return 后立即：move item、select other item、enter same item、enter other item、explicit save、app exit。
4. background capture/persist 在每个 await 点失败或过期。
5. Web IndexedDB success + desktop `.sutu` failure，反向组合也需有明确状态。

### 8.2 Race 矩阵

1. double Return。
2. Return A -> Enter B -> A job completes。
3. Return A generation 1 -> Enter A -> Return A generation 2 -> generation 1 completes/fails。
4. Return capture 中 board 被 open/new/restore。
5. Return capture 中 Canvas unmount/HMR/device lost。

### 8.3 视觉与资源矩阵

1. preview 含 blend/opacity/hidden/group/floating content。
2. live canvas -> durable URL 无空白帧、无旧 preview 回闪。
3. resident fast path 不重复注册输入/command/global export hooks。
4. 反复往返 50 次后 Canvas/GPU/ArrayBuffer 内存不持续线性增长。

## 9. 风险与缓解

### P0：旧后台任务覆盖新 Canvas

- 缓解：generation + renderer lease + 每个 async 边界检查。
- 禁止：仅靠 `linkedSession !== null` 或 itemId 判断；same item 也会有新 generation。

### P0：快速 UI 牺牲数据安全

- 缓解：foreground 只转移 presentation；dirty ownership 直到 persist success 才清。
- 禁止：mode switch 后立刻 reset dirty tiles 或销毁 resident renderer。

### P0：zero-change 误判

- 缓解：document shape、bitmap revisions、resize、floating generation 组合 token。
- 禁止：只检查 `document.isDirty` 或 dirty tile count。

### P1：live preview 仍触发昂贵 readback

- 缓解：Phase 1 先分离 UI，Phase 2/3 再测 display canvas 获取成本并复用 composite。
- 如果 live preview 无法在 `< 120ms` 获得，先显示 entry preview，异步替换；不能重新阻塞 return paint。

### P1：resident session 内存过高

- 缓解：首版只保留当前/最近一个 session；后台 job settle 或 memory pressure 时失效。
- 不要一开始实现多 Canvas GPU resident LRU。

### P1：persist 状态名义成功但 `.sutu` 未写

- 缓解：分别记录 workspace cache 和 desktop durable target；UI status 以用户当前文件的 durable target 为准。

## 10. 实施顺序与提交建议

保持提交可独立审查，每个 commit 都要有对应测试：

1. `test(perf): add real artboard navigation paint metrics`
2. `feat(artboard): split return transition from background commit`
3. `fix(artboard): guard return jobs by generation and renderer lease`
4. `perf(artboard): add live preview and clean return fast path`
5. `perf(artboard): reuse snapshot readback and dirty layer payloads`
6. `perf(artboard): reuse resident canvas session on warm enter`
7. `test(artboard): add navigation benchmark thresholds`
8. `docs(artboard): record final navigation performance results`

不要在同一提交同时引入 return 状态机、dirty-tile backend contract 和 resident enter；这三类错误的回归面不同，必须能单独回退和 bisect。

## 11. 延后但已识别的优化

以下不是本文完成阻塞项：

1. 桌面 open 当前 `importDesktopBoardRuntimeToWorkspace()` 会 eager load 全部 managed snapshots 并写入 IndexedDB；大 board 的启动/内存成本应另立 shell-first + selected/on-demand transport 计划。
2. `snapshotCache.ts` 的 number-array/structuredClone 边界可改为 immutable binary ownership，但需先冻结跨 Web/Tauri serialization contract。
3. layer decode 有界并行、thumbnail 延迟生成和 Canvas chrome 预热，只在 Phase 4 后数据仍显示为瓶颈时实施。
4. Windows/macOS release profile 的长期 nightly 门禁可在本地 runner稳定后接 CI。

## 12. 开放问题与默认决策

当前没有阻塞实施的产品开放问题。默认采用以下决策；若实现者要改变，必须先更新本文并说明数据：

1. Return 的第一优先级是 Artboard 可见/可交互，preview 可以稍后在 120/300ms 预算内更新。
2. 后台失败不自动返回 Canvas；保留 Artboard、显示 unsynced，并允许 retry。
3. resident session 首版只支持最近一个 Canvas。
4. same-item resident re-enter 保留 document history、selection、active layer 和 viewport；如发现安全不变量无法满足，显式 miss 并走 hydrate，不做部分恢复。
5. `.sutu` dirty-tile 深化在 generation-safe Return 完成后实施，不为追求写盘数字阻塞 Phase 1 UI 收益。

## 13. 最终交付格式

实施完成时回复必须包含：

- `status`：success / partial / blocked
- `summary`：各 Phase 完成情况与行为变化
- `verification`：每条命令、退出码、关键结果
- `performance`：fixture/build profile/sample count/P50/P95/max/baseline delta
- `correctness`：generation、zero-change、dirty failure、resident fast path 的回归证据
- `artifacts`：NDJSON、JSON report、trace/screenshot 的绝对路径
- `risks`：仍存在的正确性或平台风险
- `next_action`：唯一明确下一步
- `retry_command`：失败时可直接重跑的命令
