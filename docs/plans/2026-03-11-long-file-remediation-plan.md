# 2026-03-11 超长文件拆分治理计划

## 直接结论

当前仓库的超长文件问题已经不是“格式整理一下”能解决的程度，而是核心模块职责边界持续膨胀后的维护性问题。

可以拆，而且应该拆；但不适合一次性大重写。更稳妥的做法是：

1. 先治理最核心、最重耦合、最影响回归效率的 7 个运行时代码文件。
2. `usePointerHandlers.ts` 已单独立计划，本文件补齐其余超长文件的治理方案。
3. 其余 1000 行以上但优先级稍低的文件，纳入第二梯队 backlog，按模块专题推进。

---

## 背景与判断依据

项目约束已经明确：

1. 单文件超过 500 行应开始考虑拆分。
2. 单文件超过 1000 行必须拆分。

截至 2026-03-11，仓库内排除 `target/`、`node_modules/`、`dist/` 等生成物后，运行时代码里仍有一批 1000 行以上文件，其中多份已经超过 2000 到 5000 行。  
这类文件的共同问题不是“代码写得丑”，而是：

1. orchestration、状态管理、I/O、诊断、UI glue 混在一起；
2. 修改一个局部行为时，需要在同文件内横跳多个 concern；
3. 测试与 trace 难以对齐到清晰边界，导致回归成本越来越高；
4. 新问题出现时，更容易继续往同一个大文件里堆逻辑。

因此，这次治理目标不是机械降行数，而是把职责重新收回到可验证、可定位、可演进的模块边界。

---

## 本次治理范围

### 已单独立计划

1. `src/components/Canvas/usePointerHandlers.ts`
   - 详见：`docs/plans/2026-03-11-usePointerHandlers-file-split-plan.md`

### 本文覆盖的第一梯队核心文件

1. `src/components/Canvas/index.tsx`：5071 行
2. `src/gpu/layers/GpuCanvasRenderer.ts`：3710 行
3. `src/gpu/GPUStrokeAccumulator.ts`：3162 行
4. `src/components/Canvas/useFreeTransformTool.ts`：2995 行
5. `src-tauri/src/abr/parser.rs`：2899 行
6. `src/components/DebugPanel/index.tsx`：2597 行
7. `src/components/Canvas/useLayerOperations.ts`：2456 行

### 第二梯队 backlog

1. `src/components/Canvas/useBrushRenderer.ts`：1937 行
2. `src/stores/settings.ts`：1714 行
3. `src/App.tsx`：1580 行
4. `src/components/Canvas/useGlobalExports.ts`：1545 行
5. `src-tauri/src/abr/cursor.rs`：1534 行
6. `src-tauri/src/bridge/runtime.rs`：1534 行
7. `src/stores/tool.ts`：1518 行
8. `src/components/SettingsPanel/index.tsx`：1449 行
9. `src-tauri/src/commands.rs`：1432 行
10. `src/utils/strokeBuffer.ts`：1393 行
11. `src/components/LayerPanel/index.tsx`：1332 行
12. `src/stores/brushLibrary.ts`：1191 行
13. `src/stores/file.ts`：1154 行
14. `src/engine/kritaParityInput/testing/gateRunner.ts`：1108 行
15. `src/components/Canvas/useMoveTool.ts`：1089 行

---

## 总体治理原则

### 1. 先拆边界，再搬代码

禁止直接做“切几个 util 文件、把长函数挪出去”式伪拆分。  
每次拆分都应该先回答三个问题：

1. 这个文件对外真正暴露的主入口是什么？
2. 文件内部有哪些可独立验证的职责块？
3. 拆出去之后，主文件应该保留 orchestration 还是彻底下沉为 façade？

### 2. 优先做低行为风险的分层

优先拆：

1. 纯 helper、diagnostics、adapters、session helper
2. UI shell 与 section/component 拆分
3. import/export、readback、history glue 等次主链逻辑

延后拆：

1. 输入主链核心热路径
2. GPU 合成热路径
3. Rust parser 主状态机核心分支

### 3. 每个阶段都必须保留可验证入口

拆分后不应让“从哪进、怎么测、哪里出问题”变得更模糊。  
每个阶段都要留下明确的验证口径：

1. 类型检查
2. 受影响模块的单测或回归测试
3. 输入链路 / GPU 链路 / ABR 导入链路的 smoke 验证

### 4. 目标是收敛职责，不是平均分文件

不是所有文件都要被切成 300 行。  
更现实的目标是：

1. 主 orchestration 文件控制在 600 到 1000 行附近；
2. 纯逻辑模块尽量控制在 300 到 800 行；
3. 极个别复杂核心模块可以暂时略高，但必须职责单一。

---

## 第一梯队文件拆分方案

## 1. `src/components/Canvas/index.tsx`

### 现状判断

这是画布前端总装配层，但现在已经不是“页面入口”，而是同时承担了：

1. Canvas UI orchestration
2. 选择 / 变换 / 图层 / 笔刷工具接线
3. GPU 预览与历史协调
4. 导出、快捷键、触摸手势、调试状态接线
5. 大量 ref、store selector、跨 hook glue

它过长的根因不是某一段算法复杂，而是“所有画布相关 wiring 都往这里汇总”。

### 建议拆分边界

优先拆成下面几层：

1. `CanvasRoot` / `CanvasOrchestrator`
   - 保留主组件入口、provider、顶层布局、最少量总调度
2. `canvasSession/`
   - 收画布会话级 wiring，例如 pointer、selection、transform、gesture 协调
3. `canvasGpu/`
   - 收 GPU preview、history preview、display sync、readback hook
4. `canvasUi/`
   - 收 overlay、cursor、selection frame、debug visual 等展示接线
5. `canvasCommands/`
   - 收导出、快捷键、全局命令桥接

### 推荐实施顺序

1. 先抽出纯展示层和 debug/export wiring。
2. 再抽出 GPU preview/history coordination。
3. 最后把 selection/transform session glue 收成独立 orchestration hook。

### 风险

1. `Canvas` 是多个 hook 的汇点，拆分时最容易把调用顺序和 ref 依赖打乱。
2. 如果把共享 ref 直接散落到多个文件，会把问题从“大文件”变成“隐式耦合”。

### 验收

1. `Canvas` 主文件降到 1000 行以内。
2. 顶层组件只保留布局、provider、主 hook 装配。
3. 现有 Canvas 交互 smoke 不回退。

---

## 2. `src/gpu/layers/GpuCanvasRenderer.ts`

### 现状判断

当前 `GpuCanvasRenderer` 同时承载：

1. 几何与 viewport 辅助函数
2. render pass / composite pass
3. preview pass
4. readback / export
5. 部分资源调度与状态缓存

这类“所有 GPU 画布输出都放进一个类”的模式，短期方便，但长期会让改 preview 时必须重新理解 export/readback，反之亦然。

### 建议拆分边界

建议保留 `GpuCanvasRenderer` 作为 façade，把内部职责拆成：

1. `GpuCanvasGeometry`
   - viewport、clip、transform、tile coverage 之类纯几何辅助
2. `GpuCanvasCompositePasses`
   - 主显示合成、图层混合、checkerboard/background 等输出
3. `GpuCanvasPreviewPasses`
   - 临时预览、selection/transform overlay、实时 brush preview
4. `GpuCanvasReadback`
   - snapshot、export、debug readback
5. `GpuCanvasResourceState`
   - pipeline/cache/bind group 等状态封装

### 推荐实施顺序

1. 先拆纯 geometry/helper。
2. 再拆 readback/export。
3. 最后再分离 preview passes 与 main composite passes。

### 风险

1. 过早拆 render hot path，容易引入 state 同步问题。
2. 如果 façade 过薄但内部公共状态没有收好，会导致 constructor 参数爆炸。

### 验收

1. 主类文件聚焦在公共入口与状态编排。
2. preview / readback / composite 的边界可独立定位。
3. 导出与画布显示结果保持一致。

---

## 3. `src/gpu/GPUStrokeAccumulator.ts`

### 现状判断

`GPUStrokeAccumulator` 是 GPU-first 笔触主链核心模块，但文件内已经混合了：

1. dab 提交与累积
2. dual brush / texture / wet edge 等笔刷效果适配
3. startup/downsample 决策
4. profiler / diagnostics / debug counters
5. 资源初始化与部分 shader/pipeline glue

它本质上已经从“笔触累积器”长成了“笔刷效果总控器”。

### 建议拆分边界

建议保留一个主类，对内拆成：

1. `strokeAccumulator/submitDabs.ts`
   - dab submit、batch flush、stroke 生命周期核心
2. `strokeAccumulator/effectsPipeline.ts`
   - dual brush、texture、wet edge 等效果适配
3. `strokeAccumulator/startupPolicy.ts`
   - startup / downsample / fallback 决策
4. `strokeAccumulator/diagnostics.ts`
   - profiler、timing、debug counters、trace snapshot
5. `strokeAccumulator/resources.ts`
   - GPU 资源初始化、缓存、lazy setup

### 推荐实施顺序

1. 先拆 diagnostics。
2. 再拆 startup policy 与纯资源 setup。
3. 最后才拆 effects pipeline。

### 风险

1. 主链热路径很敏感，不能为了行数强行引入额外抽象层。
2. 如果 effects pipeline 拆得过细，反而会增加调用栈与认知负担。

### 验收

1. 核心 stroke submit 热路径保持连续可读。
2. profiler/diagnostics 不再挤占主逻辑。
3. 相关笔刷效果行为不回退。

---

## 4. `src/components/Canvas/useFreeTransformTool.ts`

### 现状判断

当前自由变换工具 hook 同时承担：

1. projective / warp raster 逻辑
2. handle hit testing
3. selection mask / profile 计算
4. pivot、snap、gesture 决策
5. session state 与 history 协调

这说明它已经不是单一 hook，而是一个完整的工具子系统。

### 建议拆分边界

建议拆为：

1. `freeTransform/session/`
   - 当前 transform session、history、commit/cancel
2. `freeTransform/geometry/`
   - handles、hit test、pivot、snap、bounds helper
3. `freeTransform/render/`
   - projective / warp preview、raster helper
4. `freeTransform/selection/`
   - selection profile、mask、coverage helper
5. `freeTransform/useFreeTransformTool.ts`
   - 仅保留工具入口与 orchestration

### 推荐实施顺序

1. 先拆 geometry 与 selection helper。
2. 再拆 session/history。
3. 最后拆 projective/warp preview render。

### 风险

1. geometry 与 render 之间的数据结构如果没有统一 contract，会拆成一堆隐式 shape。
2. 变换预览与 commit 结果必须保持一致，不能只看 UI 层 smoke。

### 验收

1. hook 入口聚焦在工具生命周期与用户交互。
2. geometry、selection、render 可以独立阅读和测试。
3. 自由变换预览与最终提交结果一致。

---

## 5. `src-tauri/src/abr/parser.rs`

### 现状判断

这是典型的“随着格式兼容扩张而不断累积”的 parser 文件。  
当前 `AbrParser` 很可能同时承担：

1. header / version 解析
2. v1/v2 旧格式解析
3. v6 新格式解析
4. descriptor / samp / patt 等 section parser
5. brush builder / normalize / 最终组装

这类文件过长时，最大问题不是行数，而是“任何一次格式兼容修复都要重新通读全文件状态机”。

### 建议拆分边界

建议 Rust 侧按 parser pipeline 拆：

1. `abr/parser/header.rs`
   - header、version、共享 reader helper
2. `abr/parser/legacy.rs`
   - v1/v2 相关解析
3. `abr/parser/v6.rs`
   - v6 主解析路径
4. `abr/parser/sections/`
   - patt / descriptor / samp 等 section parser
5. `abr/parser/builder.rs`
   - brush normalize、builder、最终对象组装
6. `abr/parser/mod.rs`
   - 暴露统一入口

### 推荐实施顺序

1. 先抽 reader/helper 与 builder。
2. 再按版本拆 legacy 与 v6。
3. 最后把复杂 section parser 拆到子模块目录。

### 风险

1. 二进制 parser 很容易因为 reader offset 管理失误而引入隐性 bug。
2. 如果拆分时没有用 fixture 做回归，问题可能要到真实 ABR 文件才暴露。

### 验收

1. 版本分支与 section parser 边界清晰。
2. 现有 ABR 导入样本回归通过。
3. `parser.rs` 主入口不再包含所有细节实现。

---

## 6. `src/components/DebugPanel/index.tsx`

### 现状判断

当前 DebugPanel 既是面板壳，又内嵌了多个功能区与交互逻辑，包括：

1. draggable / resizable
2. benchmark stats / result section
3. diagnostic adapters
4. 各种 debug 开关与数据展示区块

这类文件适合优先拆，因为它通常不是最敏感的主链热路径，但可以立刻降低阅读噪音。

### 建议拆分边界

建议拆成：

1. `DebugPanel/index.tsx`
   - panel shell、装配、入口
2. `DebugPanel/hooks/`
   - drag/resize、panel persistence
3. `DebugPanel/sections/`
   - benchmark、stroke、GPU、input diagnostics 等 section
4. `DebugPanel/adapters/`
   - store → view model 的 debug adapter

### 推荐实施顺序

1. 先拆 drag/resize hooks。
2. 再拆 benchmark/result sections。
3. 最后拆 debug adapter 与共享 section props。

### 风险

1. section 拆出去后，容易出现 props drilling 失控。
2. 如果每个 section 都直接读 store，反而会造成依赖分散。

### 验收

1. 面板壳和各 section 之间职责清晰。
2. DebugPanel 主文件只保留布局和 section 组合。
3. 调试 UI 行为不变。

---

## 7. `src/components/Canvas/useLayerOperations.ts`

### 现状判断

当前图层操作 hook 混合了：

1. 图层增删改复制
2. selection fill
3. 导入 / 粘贴
4. history snapshot / GPU sync

它已经不是单纯的“图层操作”，而是把所有“会改图层”的行为都收进来了。

### 建议拆分边界

建议拆成：

1. `layerOperations/mutations.ts`
   - 新建、删除、重命名、复制、排序等基础 mutation
2. `layerOperations/importPaste.ts`
   - 导入图片、粘贴、外部内容注入
3. `layerOperations/selectionFill.ts`
   - selection fill、选区相关写入
4. `layerOperations/historyGpuSync.ts`
   - history snapshot、GPU sync、dirty range/update helper
5. `useLayerOperations.ts`
   - 对外暴露统一 API

### 推荐实施顺序

1. 先拆 history/GPU sync helper。
2. 再拆 import/paste。
3. 最后拆基础 mutation 与 selection fill。

### 风险

1. 图层写入与 history 提交的先后顺序不能被拆坏。
2. 如果 mutation helper 仍直接依赖大量闭包状态，拆分收益会被抵消。

### 验收

1. 基础 mutation 与导入/粘贴、history/GPU glue 分层清晰。
2. hook 对外 API 不变或只做极小幅兼容调整。
3. 图层历史、GPU 画布同步结果不回退。

---

## 第一梯队优先级排序

如果只排一条最实用的执行顺序，我建议：

1. `src/components/Canvas/index.tsx`
2. `src/gpu/layers/GpuCanvasRenderer.ts`
3. `src/gpu/GPUStrokeAccumulator.ts`
4. `src/components/Canvas/useFreeTransformTool.ts`
5. `src/components/DebugPanel/index.tsx`
6. `src/components/Canvas/useLayerOperations.ts`
7. `src-tauri/src/abr/parser.rs`

排序依据：

1. 前四个文件对前端主交互与 GPU 主链的日常维护影响最大。
2. `DebugPanel` 与 `useLayerOperations` 拆分收益高、行为风险相对可控。
3. `abr/parser.rs` 很重要，但更适合与 ABR fixture 回归一起作为专题推进。

---

## 第二梯队 backlog 建议

这部分文件也已经超过项目约束，但不建议本轮同时展开全面重构。  
更合适的做法是按专题收口：

### A. Canvas 工具链专题

1. `src/components/Canvas/useBrushRenderer.ts`
2. `src/components/Canvas/useGlobalExports.ts`
3. `src/components/Canvas/useMoveTool.ts`

建议：

1. 统一做成“主 hook + session/helper/render adapter”结构。
2. 避免每个工具各自长成独立巨型 hook。

### B. 应用入口与设置专题

1. `src/App.tsx`
2. `src/stores/settings.ts`
3. `src/stores/tool.ts`
4. `src/components/SettingsPanel/index.tsx`

建议：

1. 把 app shell、route/modal wiring、settings schema、settings UI sections 分层。
2. store 优先按 domain slice 拆，而不是按 action 名字硬切。

### C. Rust 桥接与命令专题

1. `src-tauri/src/bridge/runtime.rs`
2. `src-tauri/src/commands.rs`
3. `src-tauri/src/abr/cursor.rs`

建议：

1. 按 runtime/session、command domain、binary reader/helper 三类边界拆。
2. 与跨平台约束一起审视 `cfg` 粒度，避免拆完后平台条件更混乱。

### D. 数据缓冲与资源专题

1. `src/utils/strokeBuffer.ts`
2. `src/stores/brushLibrary.ts`
3. `src/stores/file.ts`
4. `src/engine/kritaParityInput/testing/gateRunner.ts`

建议：

1. 区分“核心数据结构”和“调试/测试/持久化 glue”。
2. 不要把 buffer 操作、序列化、统计逻辑继续放在同一个文件里。

### E. 面板 UI 专题

1. `src/components/LayerPanel/index.tsx`

建议：

1. 拆成 panel shell、tree/list、item row、context actions、drag state。

---

## 推荐实施节奏

### Phase 0：建立治理基线

目标：

1. 固定超长文件清单与优先级。
2. 先从已有单独计划的 `usePointerHandlers.ts` 开始，验证方法论可行。

产出：

1. 本文档
2. `usePointerHandlers` 单独计划文档
3. 对应 GitHub issue

### Phase 1：Canvas 入口与 UI glue 收口

范围：

1. `src/components/Canvas/index.tsx`
2. `src/components/DebugPanel/index.tsx`
3. `src/components/Canvas/useLayerOperations.ts`

目标：

1. 先解决“最影响阅读”的总装配与 UI glue 文件。
2. 在不触碰最敏感算法的前提下，建立稳定拆分模式。

### Phase 2：GPU 主链专题

范围：

1. `src/gpu/layers/GpuCanvasRenderer.ts`
2. `src/gpu/GPUStrokeAccumulator.ts`

目标：

1. 让渲染主链、预览、readback、diagnostics 分层。
2. 降低后续 GPU 功能继续向单文件堆积的风险。

### Phase 3：Canvas 复杂工具专题

范围：

1. `src/components/Canvas/useFreeTransformTool.ts`
2. 第二梯队中的 `useBrushRenderer.ts` / `useMoveTool.ts`

目标：

1. 把“巨型 hook”收敛成“工具入口 + session/geometry/render helper”范式。

### Phase 4：Rust 格式与桥接专题

范围：

1. `src-tauri/src/abr/parser.rs`
2. `src-tauri/src/bridge/runtime.rs`
3. `src-tauri/src/commands.rs`

目标：

1. 把 Rust 侧超长文件治理纳入同一套边界策略。
2. 配合 fixture / cargo check 做跨平台安全收口。

---

## 验收标准

本治理计划的验收，不应只看“文件是否拆开”，还要看拆开后是否更容易维护。

### 结构验收

1. 第一梯队文件均有明确拆分落点，不再继续膨胀。
2. 主 orchestrator / façade 文件职责清晰。
3. 新模块命名与目录边界能让人一眼看出职责。

### 规模验收

1. 第一梯队主文件原则上降到 1000 行以内。
2. 允许个别复杂文件暂时高于 1000 行，但必须有单一职责且有后续计划。
3. 不接受“主文件少了 500 行，但只是把实现搬到一堆匿名 util”。

### 行为验收

1. Canvas 主交互、GPU 预览、图层操作、自由变换、ABR 导入行为保持一致。
2. 相关回归测试、类型检查、受影响 smoke 验证可通过。
3. 输入链路与 GPU 链路问题定位比拆分前更直接。

---

## 不建议的做法

1. 不建议在一个 PR 里同时拆 3 个以上核心巨型文件。
2. 不建议先做“全仓库统一 util 抽取”，这会制造新的共享耦合。
3. 不建议只追求降行数而忽略 session、history、GPU state 这些真实边界。
4. 不建议把所有子逻辑都变成 hook；很多纯逻辑 helper 更适合普通模块。

---

## 下一步建议

1. 把本计划登记成一个 GitHub issue，作为超长文件治理总入口。
2. 继续以 `usePointerHandlers.ts` 作为第一个落地样板。
3. 样板验证稳定后，按 Phase 1 顺序推进 `Canvas/index.tsx`、`DebugPanel/index.tsx`、`useLayerOperations.ts`。

