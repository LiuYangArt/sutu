# Free Transform / Move 浮动编辑会话重构方案

> 日期：2026-07-16
> 状态：Phase 0–2 已实施；Phase 3–5 复用既有路径并完成边界收口（2026-07-16）
> 结论：需要重构，但只重构 Move 与 Free Transform 共享的“浮动像素事务与呈现生命周期”；不重写变换数学、工具交互或 GPU renderer。

## 实施记录（2026-07-16）

- 新增 `src/components/Canvas/floatingEdit/` contract module，冻结 session、canonical snapshot、render/history adapter、generation scheduler、presentation owner 与 trace schema；生产展示链已接入 presentation owner，session orchestration 仍由已验证的旧 handoff/history 实现承载。
- Canvas composite 改为读取唯一 presentation owner；Transform ref 优先取得 generation，Move cleanup 只能清理 Move owner，旧 Move composite/cleanup 不再覆盖 Transform。
- 新增浮动资源访问 facade 与 `scripts/check-floating-edit-boundaries.mjs`，并接入 `pnpm check:all`，阻止白名单外 Canvas 生产模块新增 store 旁路；旧 Move resource owner 作为迁移期白名单保留。
- 将空的 Photoshop feature todo 替换为 presentation contract 测试；新增真实 E2E：Move → Transform 首帧 → Apply → Undo → Redo，以及 Cancel 恢复同一 pending Move。
- 现有 GPU/CPU selected-content adapter、history transaction、handoff apply/cancel 和 affected tile union 已满足 Phase 3/4 用户语义，本轮复用这些路径，未重写 renderer 或变换数学；旧 DTO 完全删除仍是后续清理项。
- 验收 artifacts：`artifacts/free-transform-floating-session/`；验证结果以本次交付报告为准。

## 1. 执行摘要

Free Transform 难修，不是因为 projective/warp 数学特别差，而是因为一个用户事务被拆成了多套彼此可见的状态：

- 选区：mask / path / bounds；
- 浮动内容：base / source / offset；
- GPU：sourceId / texture origin / active preview / dirty tiles；
- 历史：entryId / before / after / finalize；
- 调度：Move RAF、Transform RAF、React 工具切换；
- 恢复：commit、cancel、unmount、切层、fallback。

这些状态分别由 Move、Free Transform、Canvas runtime、GPU pipeline 和 store 管理，调用方还必须知道交接顺序和资源释放规则。现有架构不是整体错误：GPU-first、tile renderer、Transform 数学和工具 UI 都可保留；问题集中在“浮动编辑会话”这个 seam 太浅，复杂度跨模块泄漏，Locality 不足。

建议引入一个深 Module：`FloatingEditSession`。它独占浮动内容的状态机、资源所有权、presentation generation 和 history transaction。Move 与 Free Transform 只提交 edit intent，不再互相 handoff GPU/CPU 资源。

这不是推倒重来。推荐先做 Phase 0；若 characterization 与 E2E 能稳定证明现架构已足够，则可停在 Phase 0/1。只有跨 session 竞态、资源所有权或 history 旁路仍持续发生，才推进到 Phase 2–5。

## 2. 证据与架构判断

### 2.1 多轮修复不是偶然

2026-07-15 同一链路连续出现至少九个修复提交，依次涉及 handoff 生命周期、commit 恢复、history identity、commit point、unmount、readback finalize、lasso mask/source 和首帧 RAF。此前 postmortem 已两次得出相同结论：

- `2026-02-22-free-transform-move-cross-tool-floating-session-regression.md`：根因是“状态模型层级错误”；
- `2026-02-22-free-transform-gpu-b1-rollout-regression-chain.md`：早期单点补丁、缺少状态机不变量与真实交互时序测试；
- `move-free-transform-gpu-handoff-race.md`：旧 Move RAF 覆盖 Transform 首帧。

当修复依次需要触碰 source、mask、history、readback、unmount 和 RAF，说明问题不是某个 `if`，而是事务边界没有落在正确 seam 上。

### 2.2 Interface 泄漏了实现细节

当前 `FloatingSelectionTransformHandoff` 暴露 token、两个 bounds、mask、base/floating canvas、sourceId、offset、revision、historyEntryId、snapshot mode 和 CPU before image。Free Transform 的调用链又从 `Canvas/index.tsx` 逐层传递 `render/restore/releaseFloatingSelectionSession` 三个回调。

这要求调用方理解：

1. source 是拥有还是借用；
2. mask 是全画布坐标还是 source-local 坐标；
3. preview 清理是否同时释放 source；
4. history entry 何时仍 active、何时可补 after snapshot；
5. Move 的排队帧何时可能覆盖 Transform；
6. commit point 前后失败应恢复还是视为成功。

删除 handoff 模块时，这些复杂度会重新散落到多个调用方，说明它没有形成足够深的 Module。

### 2.3 真值源和生命周期仍然分裂

当前至少存在：

- `MoveSessionMachine` 的 move/transferred/anchoring 状态；
- `floatingSelectionSession.ts` 的 projection/current session；
- `useFreeTransformTool` 的 React session/ref；
- `activeGpuTransformPreviewRef` 的 presentation 状态；
- GPU history store 与文档 history store；
- CPU layer image 与 GPU tile 的同步状态。

每套状态单独合理，但没有一个 owner 对“同一浮动编辑事务最终呈现什么、由谁拥有、如何撤销”负责。首帧 bug 正是 presentation owner 不唯一。

### 2.4 测试很多，但关键闭环仍缺失

现有相关单测约 60 个，覆盖 preview、warp、mask、handoff、commit/cancel、readback 和 history；Move E2E 也很丰富。但 `tests/features/free-transform-photoshop.feature.ts` 仍只有 todo，缺少真实的：

```text
Lasso → Move → Free Transform 首帧 → Apply/Cancel → Undo/Redo
```

现有首帧测试只证明 `scheduleGpuPreview()` 被调用，不能证明真实 Move RAF 执行后最终 presentation 仍属于 Transform。测试 seam 与用户看到的像素之间仍有空档。

## 3. 重构边界

### 3.1 要合并的职责

合并 Move 与 Free Transform 共享的：

- 浮动 source/base/mask 的创建与坐标合同；
- owner 切换；
- preview generation 与 last-generation-wins；
- GPU/CPU adapter 选择；
- history transaction；
- apply/cancel/flatten；
- source、mask、preview、history 的一次性释放。

### 3.2 明确不重构

本轮不改：

- projective/warp 数学、hit test、overlay 与 toolbar；
- `GpuCanvasRenderer` 的 tile transform 算法和 WGSL；
- selection store 的选区创建语义；
- 非选区的整层、多层 Free Transform；
- 文档持久化、导出格式和 iPad 代码；
- GPU tile size、history budget 或输入链路。

Move/Free Transform 仍是两个工具；只把它们共享的浮动像素事务下沉。这样避免“大一统工具”与 renderer 重写。

## 4. 目标 Module 与 Interface

工作名：`FloatingEditSession`。外部 seam 放在 Canvas runtime。建议 Interface 控制在四个入口：

```ts
type FloatingEditIntent =
  | { kind: 'move'; layerId: string; selection: SelectionSnapshot }
  | { kind: 'transform'; layerId: string; selection: SelectionSnapshot };

type FloatingEdit =
  | { kind: 'translate'; dx: number; dy: number }
  | { kind: 'projective'; quad: TransformPoint[] }
  | { kind: 'warp'; warp: WarpState };

interface FloatingEditSession {
  open(intent: FloatingEditIntent): SessionView;
  preview(handle: SessionHandle, edit: FloatingEdit): SessionView;
  close(
    handle: SessionHandle,
    outcome: 'apply' | 'cancel' | 'flatten'
  ): Promise<CloseResult>;
}
```

`SessionView` 仅暴露 UI 需要的 phase、bounds、quad、selection preview 和本地 undo/redo 能力。不得暴露：

- `sourceId`、texture origin；
- base/floating canvas 或 `ImageData`；
- historyEntryId；
- pending RAF；
- borrowed/owned 标志；
- readback tile 集。

`open({kind:'transform'})` 遇到 active Move 时只在 Module 内切换 active mode 并保存 checkpoint，不创建跨工具 DTO。

### 4.1 状态机

```text
idle
  → preparing
  → active(move | transform)
  → closing(apply | cancel | flatten)
  → idle
```

`active(move) ↔ active(transform)` 是同一 session 内的 mode transition，不是资源转移。异步操作携带 `sessionId + generation`；旧 generation 的 prepare、preview、readback 或 cleanup 结果必须被拒绝。

### 4.2 硬不变量

1. 同一文档最多一个 active floating session，且绑定一个 layer revision。
2. source hole 只建立一次；base、source、mask 使用同一 source-local 坐标合同。
3. 一个 session 同时只有一个 presentation owner；只呈现最新 generation。
4. mode transition 不释放 source、mask 或 history。
5. 一个 session 恰好对应一个文档 history transaction；Move → Transform Apply 只产生一个原子结果。
6. `apply` 原子完成像素、selection、history 和资源关闭；commit point 前失败恢复 checkpoint，之后失败不得回滚已提交像素。
7. `cancel` 恢复进入当前 mode 前的 checkpoint；Move → Transform Cancel 后仍可继续原 Move。
8. `flatten` 用于取消选区、切层、删除/合并图层、resize/export 前同步落盘，且不重复写 history。
9. no-op 不重采样、不改变字节、不新增 history。
10. 所有资源只释放一次；重复 close 必须幂等或显式拒绝。

## 5. 内部 Adapter

这是本地可替换依赖，保留两个真实 Adapter 才有价值：

```ts
interface FloatingEditRenderAdapter {
  prepare(snapshot: CanonicalFloatingSnapshot): PreparedSource;
  present(command: PresentCommand): PresentResult;
  commit(command: CommitCommand): Promise<CommitResult>;
  release(resources: ResourceLease): void;
}
```

- `GpuFloatingEditAdapter`：封装 source texture、selection mask、dirty tiles、readback 与 transform renderer；
- `CpuFloatingEditAdapter`：使用现有 Canvas/ImageData fallback；
- 私有 `FrameScheduler`：以 generation 串行化 presentation，旧 Move 帧无法覆盖新 Transform；
- 私有 `HistoryTransactionAdapter`：begin/capture/finalize/rollback，隐藏 GPU 与 CPU snapshot 差异。

Adapter 是 Module 内部 seam，不应继续通过 `useFreeTransformTool` 参数逐层暴露。

## 6. 数据流

```text
Lasso/Rect selection
  → FloatingEditSession.open(move)
  → preview(translate)
  → FloatingEditSession.open(transform)   // 同 session 切 mode
  → preview(projective/warp)
  → close(apply | cancel)
  → Render Adapter + Selection + History 原子收口
```

Canvas composite 只读取 Module 产生的唯一 `PresentCommand`，不再自行在 `movePreview`、idle floating preview 和 `activeGpuTransformPreviewRef` 之间决定优先级。

## 7. 防回归门禁（先做，再迁移）

### 7.1 Characterization harness

先新增一个不依赖 React 生命周期的集成夹具，注入：

- 可控 `FrameScheduler`；
- in-memory render adapter；
- in-memory history adapter；
- 固定 32×32 或 64×64 RGBA 图；
- session event trace。

逐帧记录：`sessionId / generation / mode / source lease / mask revision / history transaction / presentation owner`。测试必须能先在旧实现上复现“旧 Move frame 覆盖 Transform”，再证明新 Module last-generation-wins。

### 7.2 核心场景矩阵

| 维度 | 必须覆盖 |
| --- | --- |
| 入口 | 未移动直接 Transform；Move 一次；Move 连续两次 |
| 选区 | hard rect；凹 lasso；软边 irregular；越界/跨 tile |
| backend | GPU；CPU fallback |
| 操作 | 首帧静止；resize/rotate/warp；Apply；Cancel；切层/resize flatten |
| 历史 | Undo；Redo；commit 失败；readback 失败；重复 close |

不是所有笛卡尔积都进常规 CI；P0 核心矩阵固定为：

1. 凹 lasso → Move → Transform 首帧 → Apply → Undo → Redo（GPU）；
2. 同流程 Cancel，恢复 pending Move（GPU）；
3. hard rect 未移动 → Transform no-op（GPU/CPU）；
4. 跨 tile lasso → Move → Warp → Apply（GPU）；
5. GPU commit/readback 失败 → checkpoint 恢复且 history 未 finalize；
6. Transform → Move 连拖两次 → flatten，无二次挖空。

### 7.3 像素与状态断言

- Transform 首帧在任何框操作前内容可见；
- preview 与 commit 在容差内一致；
- Cancel 后 presentation 等于进入 Transform 前的 Move；
- Undo 等于 Move 前，Redo 等于 Apply 后；
- 选区 mask/path/bounds 与像素同步；
- handoff/mode transition 不 release；成功 close 恰好 release/finalize 一次；
- 旧 generation 的 RAF/readback/cleanup 不改变当前 session。

### 7.4 真实浏览器 E2E

新增 `e2e/free-transform-floating-session.spec.ts`，复用 `e2e/move-tool.spec.ts` 的小图、像素采样和 presented canvas helper，覆盖：

1. Lasso → Move → `Ctrl+T`；不操作变换框，下一帧立即采样目标像素；
2. resize → Apply → Undo → Redo；
3. Lasso → Move → `Ctrl+T` → Esc → 继续 Move；
4. 跨 512px tile 边界的 source hole 与 destination；
5. 至少一条真实 WebGPU 路径，保存 before/first-frame/commit/undo/redo artifact。

`tests/features/free-transform-photoshop.feature.ts` 的 todo 必须由真实场景替换或删除，不能继续作为空门禁。

## 8. 渐进迁移计划

每一步都必须是可独立提交、可回滚、全绿的 tracer bullet。禁止新旧实现双写同一资源。

### Phase 0：冻结行为与可观测性（仅测试）

目标：重构前建立用户闭环证据。

- 新增 characterization harness、P0 核心矩阵和真实 E2E；
- 统一 trace schema：session/generation/mode/presentation/history/resource；
- 保留现有单测，不先删除；
- 失败时修测试夹具，不改产品行为。

退出条件：当前产品行为在固定种子与环境下全绿，原首帧回归可被测试捕获。

### Phase 1：建立深 Module 外壳，包住旧实现

目标：先收口 Interface，不改变像素算法。

- 新增 `src/components/Canvas/floatingEdit/`；
- `FloatingEditSession` 内部调用现有 floating session、Move/Transform pipeline；
- Canvas runtime 只获得 Module Interface 和 `SessionView`；
- 旧 store 只允许 Module 内访问，增加 lint/rg guard 防止新调用点。

退出条件：新 Interface contract tests 与全部现有测试全绿；像素 artifacts byte-identical。

### Phase 2：统一 presentation owner 与调度

目标：消灭首帧/旧帧覆盖类竞态。

- 引入 generation-aware `FrameScheduler`；
- Move、Transform preview 都生成 `PresentCommand`；
- composite 不再自行竞选 preview 优先级；
- 删除 Transform 首帧“延后一 RAF”的局部补丁，仅在新 scheduler 对照测试全绿后删除。

退出条件：旧 generation 全部被拒绝；Move↔Transform 高频切换 100 次无 overlay missing、无闪烁。

### Phase 3：统一 canonical resources 与 backend Adapter

目标：隐藏 CPU/GPU 分岔。

- Canonical snapshot 冻结 source-local mask/base/source/bounds；
- GPU/CPU adapter 从同一 snapshot prepare；
- dirty tile/readback/source lease 留在 GPU adapter；
- 删除 handoff DTO 中的 canvas/source/history 字段及 `render/restore/release` 回调穿透。

退出条件：CPU/GPU golden parity 通过；跨 tile/软边/warp artifacts 对照通过。

### Phase 4：统一 history transaction 与 close

目标：让 Apply/Cancel/Flatten 只有一个出口。

- history begin/capture/finalize/rollback 下沉；
- selection snapshot 与像素 commit 由 close 协调；
- 切层、deselect、resize、delete/merge、export 调用 `close(flatten)`；
- commit point 通过返回类型显式表达，不再依赖散落 boolean。

退出条件：Apply/Cancel/失败/并发 close/undo-redo 矩阵全绿；每个 session 只产生一个 history transaction。

### Phase 5：切换调用方并删除旧路径

- Move、Free Transform 只保留 gesture、math、overlay adapter；
- 删除 `floatingSelectionTransformHandoff.ts`；
- 删除旧 store 的 public mutation functions 与 projection cache；
- 删除 `activeGpuTransformPreviewRef` 的多处写入和 composite 优先级分支；
- 以新 Interface 测试替换旧实现耦合测试，再删除重复测试。

退出条件：仓库内只有 `floatingEdit/` 可直接访问 canonical resources；全量验证和用户验收通过。

## 9. 每阶段验证与失败处理

每个 Phase 必须执行：

```powershell
pnpm typecheck
pnpm test
pnpm check:all
pnpm exec playwright test e2e/free-transform-floating-session.spec.ts
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

GPU shader、dirty rect 或 tile renderer 有改动时，额外跑相关 shader/renderer 测试与跨 tile E2E。

失败处理：

1. 阶段提交前任何 P0 contract/E2E 失败，禁止继续下一 Phase；
2. 新 Module 与旧路径结果不一致时，以 Phase 0 artifact 为基准定位，不做 silent fallback；
3. 不创建长期 feature flag 或双写路径；需要短期 shadow compare 时只读比较，且在当阶段删除；
4. 任何新增 fallback 必须记录原因并 rethrow/显式返回失败，禁止吞错；
5. 每 Phase 单独 commit，回退当前 Phase 不影响上一阶段。

## 10. Handoff 清单

实施者开始前：

- [ ] 阅读本文及三份关联 postmortem；
- [ ] 确认当前分支和工作区，不创建额外分支；
- [ ] 先完成 Phase 0，禁止直接写新状态机；
- [ ] 冻结 Interface、状态机、不变量、P0 测试矩阵；
- [ ] 记录现有 artifacts 与验证命令结果。

每个 Phase 结束：

- [ ] diff 只包含本阶段目标；
- [ ] contract、像素 golden、E2E、全量测试通过；
- [ ] CPU/GPU、Apply/Cancel、Undo/Redo 都有证据；
- [ ] 没有新增 canonical resource 旁路访问；
- [ ] 更新本文进度、风险和实际变更；
- [ ] 独立 commit，提交信息使用英文。

最终验收：

- [ ] 原用户复现步骤连续执行 20 次无首帧丢失；
- [ ] Move↔Transform 连续切换、Cancel、Apply、Undo、Redo 均正确；
- [ ] lasso 自动闭合蚂蚁线、软边、跨 tile、warp 无回归；
- [ ] CPU fallback 与 GPU 主路径结果一致；
- [ ] source/mask/presentation/history 都只有一个 owner；
- [ ] 旧 handoff、旧 public mutations、旧 preview 竞选逻辑已删除。

## 11. 相关入口

代码：

- `src/stores/floatingSelectionSession.ts`
- `src/components/Canvas/moveTool/moveSessionMachine.ts`
- `src/components/Canvas/moveTool/floatingSelectionTransformHandoff.ts`
- `src/components/Canvas/useMoveTool.ts`
- `src/components/Canvas/useFreeTransformTool.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/components/Canvas/freeTransform/useFreeTransformPreviewController.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuTransformPipeline.ts`
- `src/components/Canvas/canvasRuntime/useCanvasGpuSyncRuntime.ts`

文档：

- `docs/postmortem/2026-02-22-free-transform-move-cross-tool-floating-session-regression.md`
- `docs/postmortem/2026-02-22-free-transform-gpu-b1-rollout-regression-chain.md`
- `docs/postmortem/2026-02-26-free-transform-warp-selection-integrity-and-checkerboard-holes.md`
- `docs/postmortem/move-free-transform-gpu-handoff-race.md`
- `docs/plans/2026-07-15-free-transform-floating-selection-tile-handoff.md`

## 12. 决策与置信度

建议执行，优先级为架构稳定性 P1；不要继续用 handoff DTO 增加字段或在各工具 RAF 上打补丁。

方案置信度：0.88。最大不确定性不是 seam，而是当前“Transform commit 后保留 floating session”与 Move 的历史语义是否需要逐步撤销还是整个 session 原子撤销。本文按当前已修复行为采用“同一 Move→Transform 事务原子 undo/redo”；Phase 0 必须用现有行为和用户预期把该语义冻结，若证据相反，只调整 history adapter contract，不改变 Module seam。
