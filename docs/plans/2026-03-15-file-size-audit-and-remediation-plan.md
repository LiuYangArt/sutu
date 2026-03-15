# 2026-03-15 代码文件体积审计与拆分治理计划

## 直接结论

当前仓库的长文件治理已经取得阶段性进展，但还没有达到“符合项目规范、后续不再反弹”的状态。

基于 2026-03-15 的实际扫描结果，在排除生成物、测试文件、语言包与 wasm 输出后：

1. 仍有 `21` 个代码文件超过 `1000` 行。
2. 仍有 `64` 个代码文件处于 `500-1000` 行区间。
3. 问题最集中的区域是 `Canvas` 编排层、GPU 绘制主链、Zustand 大 store、Tauri IPC/Bridge 聚合文件。

这说明当前问题已经从“少数超级巨型文件”变成了“两类问题同时存在”：

1. 少数核心 orchestrator 仍明显超标。
2. 一批次级模块已经逼近上限，如果没有 guardrail，很快会再次长回去。

因此，这一轮不建议继续做零散式“看到哪里长就切哪里”，而是按模块簇推进：

1. 先处理仍然超过 `1500` 行、且处于主链路径上的文件。
2. 再处理 `1000-1500` 行的聚合文件。
3. 最后为 `500-1000` 行文件建立预防性拆分边界，避免二次膨胀。

## 审计范围与口径

本次扫描目录：

1. `src/`
2. `src-tauri/src/`
3. `crates/`
4. `scripts/`
5. `.github/workflows/`

本次排除内容：

1. `node_modules/`
2. `target/`
3. `dist/`
4. `gen/`
5. `src/wasm/**`
6. `__tests__/` 与 `*.test.*`
7. `src/locales/*.json`

判定口径沿用项目规范：

1. 超过 `500` 行：应开始考虑拆分。
2. 超过 `1000` 行：必须拆分。

## 与 2026-03-11 相比的进展

上一轮治理并不是无效的，已经有几处明显收口：

1. `src/components/Canvas/useFreeTransformTool.ts`：`2995 -> 894`
2. `src/components/Canvas/useLayerOperations.ts`：`2456 -> 793`
3. `src/components/DebugPanel/index.tsx`：`2597 -> 128`
4. `src-tauri/src/abr/parser.rs`：`2899 -> 347`
5. `src/components/Canvas/index.tsx`：`5071 -> 3908`
6. `src/gpu/layers/GpuCanvasRenderer.ts`：`3710 -> 2132`

这说明当前最有效的方式不是“微调格式”，而是沿着明确职责边界做模块化拆分。  
也正因为已有成功案例，这一轮计划应优先复用已经证明有效的拆分思路。

## 当前超标文件总览

### 第一梯队：超过 1500 行，且位于运行时主链

1. `src/components/Canvas/index.tsx`：`3908`
2. `src/gpu/GPUStrokeAccumulator.ts`：`3037`
3. `src/gpu/layers/GpuCanvasRenderer.ts`：`2132`
4. `src/components/Canvas/useBrushRenderer.ts`：`1878`
5. `src/stores/settings.ts`：`1714`
6. `src/components/Canvas/usePointerHandlers.ts`：`1544`
7. `src/App.tsx`：`1537`
8. `src-tauri/src/bridge/runtime.rs`：`1534`
9. `src-tauri/src/abr/cursor.rs`：`1534`
10. `src/stores/tool.ts`：`1507`

### 第二梯队：1000-1500 行，属于聚合入口或高频业务层

1. `src/components/SettingsPanel/index.tsx`：`1495`
2. `src/components/Canvas/useGlobalExports.ts`：`1438`
3. `src-tauri/src/commands.rs`：`1432`
4. `src/utils/strokeBuffer.ts`：`1420`
5. `src/components/LayerPanel/index.tsx`：`1332`
6. `src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts`：`1274`
7. `src/stores/brushLibrary.ts`：`1194`
8. `src/stores/file.ts`：`1154`
9. `src/engine/kritaParityInput/testing/gateRunner.ts`：`1108`
10. `src/components/Canvas/useMoveTool.ts`：`1089`
11. `src/components/Canvas/useStrokeProcessor.ts`：`1024`

### 第三梯队：500-1000 行，已经接近上限

建议重点盯防以下文件，因为它们都在核心模块附近，最容易继续膨胀：

1. `src/stores/webBrushLibraryPersistence.ts`：`963`
2. `src/stores/tablet.ts`：`908`
3. `src/components/DebugPanel/hooks/useDebugPanelController.ts`：`901`
4. `src/components/Canvas/useFreeTransformTool.ts`：`894`
5. `src/components/Canvas/StrokeSplineOverlay.tsx`：`843`
6. `src/components/Canvas/useCursor.ts`：`821`
7. `src/stores/selection.ts`：`804`
8. `src/components/Canvas/useLayerOperations.ts`：`793`
9. `src/components/Canvas/inputSession/nativeIngressHandlers.ts`：`727`
10. `src/components/Canvas/useSelectionHandler.ts`：`674`

## 问题根因

这些文件变大的原因并不完全相同，但可以归纳成四类：

### 1. orchestrator 持续吸纳新职责

典型文件：

1. `src/components/Canvas/index.tsx`
2. `src/App.tsx`
3. `src/components/Canvas/usePointerHandlers.ts`

共同症状：

1. 主入口既做 wiring，又做状态决策，还保留大量 helper。
2. 新 feature 往往先接进入口文件，后续却没有再下沉。
3. 顶层 ref、effect、事件桥、store selector 长期堆积。

### 2. domain model、normalizer、persistence 混在同一个 store 文件

典型文件：

1. `src/stores/settings.ts`
2. `src/stores/tool.ts`
3. `src/stores/file.ts`
4. `src/stores/brushLibrary.ts`

共同症状：

1. 类型定义、默认值、normalize、持久化、action 全塞在一个文件里。
2. 任何新增字段都会推高文件长度。
3. 单测难以只验证某一层行为。

### 3. GPU/绘制核心把热路径、资源管理、诊断和兼容层一起承载

典型文件：

1. `src/gpu/GPUStrokeAccumulator.ts`
2. `src/gpu/layers/GpuCanvasRenderer.ts`
3. `src/components/Canvas/useBrushRenderer.ts`
4. `src/utils/strokeBuffer.ts`

共同症状：

1. 主链逻辑与 debug/readback/fallback 并存。
2. 兼容别名和过渡 API 长期留在主文件。
3. 热路径文件里混入大量非实时 concern。

### 4. Rust IPC/算法文件长期承担“总入口”角色

典型文件：

1. `src-tauri/src/commands.rs`
2. `src-tauri/src/bridge/runtime.rs`
3. `src-tauri/src/abr/cursor.rs`

共同症状：

1. 一个文件承接多个 feature domain。
2. 平台、协议、缓存、事件发送、错误收敛混在一起。
3. 改局部行为时，需要重新理解整个执行链。

## 拆分目标

本次治理不追求把所有文件都压到 300 行，而是追求“主文件职责单一、边界清晰、可继续演进”。

建议目标：

1. 顶层 orchestrator / facade 文件控制在 `600-1000` 行。
2. 纯逻辑模块控制在 `250-700` 行。
3. 高复杂度核心算法文件可以阶段性保留在 `700-1000` 行，但必须只有单一职责。
4. 不再新增“万能 `helpers.ts` / `utils.ts`” 作为垃圾桶。

## Implementation Plan

### Phase 1：继续收口 Canvas 与 GPU 主链

目标：优先处理改动收益最高、同时最影响开发效率的热点。

#### 1. `src/components/Canvas/index.tsx`

保留：

1. `Canvas` 组件入口
2. 顶层 provider / DOM 装配
3. 少量真正需要跨域协调的 orchestration

拆出方向：

1. `canvasRuntime/useCanvasDocumentLifecycle.ts`
2. `canvasRuntime/useCanvasGpuRuntime.ts`
3. `canvasRuntime/useCanvasTransformRuntime.ts`
4. `canvasRuntime/useCanvasSelectionRuntime.ts`
5. `canvasRuntime/useCanvasCommandExports.ts`

拆分依据：

1. 当前文件同时承载 document boot、GPU history、selection、transform、export、tiling preview。
2. 已经有 `canvasSession/`、`canvasUi/` 先例，继续沿目录语义下沉最稳妥。

#### 2. `src/components/Canvas/useBrushRenderer.ts`

保留：

1. `useBrushRenderer` 对外 API
2. 真正的 stroke 生命周期编排

拆出方向：

1. `brushRenderer/brushRendererConfig.ts`
2. `brushRenderer/brushRendererCpuBackend.ts`
3. `brushRenderer/brushRendererGpuBackend.ts`
4. `brushRenderer/brushRendererDabPipeline.ts`
5. `brushRenderer/brushRendererDiagnostics.ts`

拆分依据：

1. 当前文件同时包含 config 计算、GPU/CPU backend、dual brush、compat alias、diagnostics。
2. 文件中存在多处过渡 API 和 deprecated alias，应在拆分时顺手清理。

#### 3. `src/gpu/GPUStrokeAccumulator.ts`

保留：

1. `GPUStrokeAccumulator` façade
2. 与外部 pipeline 对接的稳定入口

拆出方向：

1. `strokeAccumulator/resources.ts`
2. `strokeAccumulator/submit.ts`
3. `strokeAccumulator/effects.ts`
4. `strokeAccumulator/downsamplePolicy.ts`
5. `strokeAccumulator/diagnostics.ts`

拆分依据：

1. 当前主文件仍混有资源初始化、效果分支、策略决策和 profiler。
2. 这类拆分对行为风险最低的是先移 diagnostics 与 resource setup。

#### 4. `src/gpu/layers/GpuCanvasRenderer.ts`

保留：

1. `GpuCanvasRenderer` 主类
2. layer stack façade 与少量总调度

拆出方向：

1. `gpuCanvasRendererPreview.ts`
2. `gpuCanvasRendererResourceState.ts`
3. `gpuCanvasRendererViewport.ts`
4. `gpuCanvasRendererCommit.ts`

说明：

1. readback、color effects、transform 已经拆出，但主文件仍然过长。
2. 说明“拆了一部分”还不够，接下来要继续把 preview 与资源状态分离。

#### 5. `src/components/Canvas/usePointerHandlers.ts`

处理策略：

1. 不另起炉灶，直接沿用 `docs/plans/2026-03-11-usePointerHandlers-file-split-plan.md`。
2. 本轮只补一句硬要求：继续禁止任何新逻辑绕过 `inputSession/` 目录边界。

### Phase 2：收口 store / App shell / 面板聚合文件

#### 1. `src/stores/settings.ts`

建议拆成：

1. `settings/schema.ts`
2. `settings/defaults.ts`
3. `settings/normalizers.ts`
4. `settings/aiSettings.ts`
5. `settings/store.ts`
6. `settings/persistence.ts`

关键要求：

1. `useSettingsStore` 只保留状态 shape 与 action 装配。
2. `normalize*` 与 `DEFAULT_*` 不再继续堆在 store 主文件。

#### 2. `src/stores/tool.ts`

建议拆成：

1. `tool/schema.ts`
2. `tool/defaults.ts`
3. `tool/brushProfiles.ts`
4. `tool/normalizers.ts`
5. `tool/store.ts`

关键要求：

1. Brush profile 相关逻辑从 live runtime store 中剥离。
2. 颜色/最近色板/texture cursor metadata 不再全部共享一个文件。

#### 3. `src/App.tsx`

建议拆成：

1. `app/useAppBootstrap.ts`
2. `app/useAppShortcutRuntime.ts`
3. `app/useBridgeFrameRuntime.ts`
4. `app/useAutosaveLifecycle.ts`
5. `app/useSettingsPanelSync.ts`

关键要求：

1. `App.tsx` 只保留壳层布局与顶层 hook 装配。
2. Bridge 相关逻辑必须整体下沉，避免继续把画布外部协作流程塞进壳层。

#### 4. `src/components/SettingsPanel/index.tsx`

建议拆成：

1. `tabs/AppearanceSettingsTab.tsx`
2. `tabs/GeneralSettingsTab.tsx`
3. `tabs/TabletSettingsTab.tsx`
4. `tabs/BrushSettingsTab.tsx`
5. `SettingsSidebar.tsx`

说明：

1. 目前单文件同时定义四个 tab 组件和主面板壳层，已经很典型地违反了“组件文件应按视图边界拆分”。

#### 5. `src/components/LayerPanel/index.tsx`

建议拆成：

1. `LayerList.tsx`
2. `LayerRow.tsx`
3. `LayerContextMenu.tsx`
4. `LayerRenameDialog.tsx`
5. `useLayerBatchActions.ts`

说明：

1. 这类 UI 聚合文件拆分风险低，适合作为穿插任务，快速降低超标数量。

### Phase 3：Rust IPC 与算法文件专项收口

#### 1. `src-tauri/src/commands.rs`

建议拆成：

1. `commands/document.rs`
2. `commands/tablet.rs`
3. `commands/filesystem.rs`
4. `commands/brush_library.rs`
5. `commands/patterns.rs`
6. `commands/benchmark.rs`
7. `commands/mod.rs`

关键要求：

1. `mod.rs` 只做导出与注册。
2. command 的 domain 边界必须和前端调用语义一致，避免再次堆成总入口。

#### 2. `src-tauri/src/bridge/runtime.rs`

建议拆成：

1. `bridge/runtime/core.rs`
2. `bridge/runtime/manager.rs`
3. `bridge/runtime/worker.rs`
4. `bridge/runtime/framed_reader.rs`
5. `bridge/runtime/frame_cache.rs`
6. `bridge/runtime/transport_negotiation.rs`

关键要求：

1. `BridgeRuntimeManager` 与 `worker_main` 分开。
2. 协议握手、frame decode/cache、event emit 分开。

#### 3. `src-tauri/src/abr/cursor.rs`

建议拆成：

1. `abr/cursor/outline.rs`
2. `abr/cursor/contour.rs`
3. `abr/cursor/simplify.rs`
4. `abr/cursor/lod.rs`
5. `abr/cursor/quality.rs`
6. `abr/cursor/tests.rs`

关键要求：

1. LOD 生成与 contour 提取不要再放在一个文件里。
2. 测试模块单独收纳，避免继续挤压主算法文件。

## Task List

### A. 立即执行

1. 先处理第一梯队中的 `Canvas/index.tsx`、`useBrushRenderer.ts`、`GPUStrokeAccumulator.ts`、`settings.ts`。
2. 对每个文件先做“边界冻结”小文档或 PR 描述，禁止边拆边改业务行为。
3. 每次 PR 只处理 `1-2` 个文件，不做跨多个热点的混合改动。

### B. 本月内完成

1. 完成 `App.tsx`、`tool.ts`、`commands.rs`、`SettingsPanel/index.tsx` 的主拆分。
2. 把 `1000+` 文件数量从 `21` 压到 `12` 以下。
3. 把所有新拆出的目录边界补进 `.codebase_index.md`。

### C. 持续治理

1. 对 `800+` 文件建立 watch list。
2. 新功能禁止直接往第一梯队文件继续堆代码。
3. 任何超过 `900` 行的文件，在继续新增逻辑前必须先评估拆分。

## 执行规则

### 1. 拆分顺序

必须遵循：

1. 先抽离纯 helper / diagnostics / persistence。
2. 再抽离 domain-specific controller。
3. 最后缩减主 orchestrator。

不建议：

1. 先在主文件里做大规模行为调整，再顺手拆文件。
2. 用一个新的 `helpers.ts` 接住所有被挪出的逻辑。

### 2. 验收标准

每次拆分至少满足：

1. 主文件职责更单一，而不是只减少行数。
2. 对外 API 不变，或变更范围可控且成对更新调用点。
3. 相关测试、类型检查或 smoke 验证可覆盖拆分后的入口。

### 3. 规模控制

建议把单次 PR 控制在：

1. 单热点文件或同目录的一组紧密文件。
2. 以“迁移代码 + 小量接线”为主，不掺杂需求开发。

## 风险与注意事项

1. `Canvas`、`GPUStrokeAccumulator`、`GpuCanvasRenderer` 都在热路径上，不能为了行数强行加抽象层。
2. `settings.ts`、`tool.ts`、`file.ts` 这类 store 文件拆分时，最容易出现 circular dependency，需要先冻结依赖方向。
3. `commands.rs` 与 `bridge/runtime.rs` 拆分后要严格保持 Rust `#[cfg(...)]` 约束，不要引入“跨平台声明、单平台使用”问题。
4. 已经拆到 `800-900` 行附近的文件不能放任回涨，否则会回到重复治理。

## 建议的完成判定

这一轮治理完成，至少应满足：

1. 所有 `1500+` 文件都有明确拆分 owner 与子模块边界。
2. `1000+` 文件数量从 `21` 下降到 `10-12`。
3. 所有 `500-1000` 的核心热点文件都已有明确“下一刀切哪里”的记录。
4. 新增代码不再默认写入 `Canvas/index.tsx`、`App.tsx`、`settings.ts`、`tool.ts`、`commands.rs` 这类聚合文件。

## 置信度

本计划置信度为中高。

原因：

1. 行数统计与文件分布是基于实际仓库扫描，不是猜测。
2. 重点文件的职责边界结合了当前代码符号分布与既有拆分目录。
3. 但本次没有逐段通读所有超长文件，所以某些二级子模块命名可以在落地前微调。

