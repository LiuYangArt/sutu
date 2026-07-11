# Issue #237 方案 C：Krita 式浮动选区移动（取代方案 A 的逐手势提交架构）

> 日期: 2026-07-11
> 状态: 待实施
> 取代: `docs/plans/2026-07-10-issue-237-floating-selection-semantics-fix-plan.md`（方案 A）的 §3/§4 全部实施内容。方案 A 已实施部分中，以下资产**保留复用**：浮动会话跨手势持久化 store、GPU source 纹理复用、selection mask 会话同步、失败分支诊断日志、`e2e/move-floating-large.spec.ts` 大文档安全网（断言需按 §6 调整）。以下**废弃删除**：`gpuMoveRepositionCommit.ts` 的 reposition（restore→paste→capture）机制、每手势像素 commit 与每手势历史条目、384MB 预算 hack（`GpuStrokeHistoryStore` 最小预算恢复原值）。
> 参考实现: F:\CodeProjects\krita（已完成源码调研，结论见 §2；实施者可直接查证）
> 回退基线: Phase 2 之前的逐手势全量重提取实现功能正确（仅性能不达标），本方案以 feature gate 控制，gate 关闭即回到该行为。

## 1. 为什么推翻方案 A

方案 A（每次松手把浮层烙进图层 + 抓 tile 快照）在 4000x4000 实测中暴露三个由设计导致的必然缺陷：
1. **预算爆炸**：每手势历史快照几十~上百 MB，连续移动 5~8 次耗尽 `GpuStrokeHistoryStore` 预算，commit 硬失败（用户 console 实锤：`beginStroke!=gpu (budget)`）。
2. **重摆 commit 复杂度**：restore→paste→capture 的坐标/快照生命周期反复出错（错误挖除、透明残留、泄漏）。
3. **预览基准分歧**：commit 用累计偏移、预览与蚂蚁线各自计算，拖动中内容与蚂蚁线错位。

Krita/Photoshop 的移动之所以快且稳，不在 CPU/GPU，而在**移动期间不做像素工作**：图层像素整个会话只写两次（挖洞、合并）。

## 2. Krita 架构调研结论（可移植模型）

来源：`plugins/tools/basictools/kis_tool_move.cc`、`plugins/tools/basictools/strokes/move_selection_stroke_strategy.cpp`、`libs/image/kis_indirect_painting_support.cpp`。

生命周期：
```
首次拖动开始（一次性 init）:
  1. 分配 bounds-sized 浮动 device，经 selection mask bitBlt 拷入选中像素
  2. 对原图层 clearSelection() —— 挖洞，tile-diff 记录进事务
  3. 浮动 device 挂为图层的 temporary target（与笔刷落笔前预览同机制），合成器自动叠加
每次 pointermove: 仅更新浮动 device 的 x/y + 标脏 旧∪新 区域。零像素拷贝。
mouse-up: 仅累计 offset。stroke 不结束，浮层跨手势存活；下次拖动复用，不再挖洞。
锚定触发（工具切换/Enter/选区或图层变化/点击画布外/析构）→ finishStroke：
  mergeToLayer 一次性贴回（tile-diff 事务）+ 选区 offset 命令
  → 挖洞 cmd + 合并 cmd + 选区偏移 cmd 打包为【一条】undo 宏条目
取消（Esc）→ cancelStroke：丢弃浮层、回滚挖洞事务、恢复选区位置，无合并。
导出/保存遇到浮动状态：强制先 merge（FinalMergeSuspender 机制），导出永不见"半挖"状态。
```

关键点：**整个浮动会话 = 一条 undo 记录**；中间 N 次移动是临时视图状态，不进历史。

## 3. 目标架构（映射到 Sutu GPU tile 渲染器）

| Krita 概念 | Sutu 实现 |
|---|---|
| bounds-sized 浮动 device | 现有 GPU transform source 纹理（bounds-sized，已跨手势保活）+ 现有 bounds-sized floatingCanvas CPU 镜像 |
| 挖洞（一次） | 会话开始：`commitTransform({skipDestinationPaste:true})` 现有挖洞 pass 写真实 tiles；同时捕获 pre-cut tile 快照（唯一一次 before 捕获） |
| temporary target 合成 | 拖动中：现有 `renderLayerStackFrameWithTransformPreview`；**手势间 idle**：常规合成帧在浮动会话存活时同样叠加该 transform preview（新增：composite 调度检查活动浮动会话并注入 transform） |
| pointermove 仅改 offset | 现状已满足（transform uniform） |
| mouse-up 不合并 | 移除逐手势像素 commit 与历史 push；仅更新累计 offset + `commitMoveByOffset`（选区几何，无像素）；**不 bump 破坏会话复用的 revision**（沿用已实现的回写机制） |
| 锚定 merge | 一次 `commitTransform`（paste at final offset）；捕获 post-merge tiles |
| 一条 undo 宏 | 单条 history entry：{pre-cut 快照, post-merge after 快照, selectionBefore/After}。用现有 `snapshotMode:'gpu'` stroke entry 表达：before=pre-cut，after=post-merge，dirtyRect=初始 bounds ∪ 最终 dest。undo 一步回到挖洞前，redo 一步到最终位置 |
| 取消 | 恢复 pre-cut 快照 + 释放浮层 + 恢复选区，无历史条目 |
| 导出强制 merge | 所有 export/save/readback 入口前：活动浮动会话先 anchor（复用 `finalizeFloatingSelectionSession`） |

预算特性：每会话恒定 2 份快照，与移动次数无关。**384MB 预算 hack 必须回滚**以证明这一点。

## 4. 实施任务

### T1: 会话核心改造
- 会话开始（首次拖动）：挖洞一次 + pre-cut 快照存入浮动会话（复用 `commitGpuMoveInitialPlacement` 的挖洞半段，删除其 paste/dest-before 逻辑）。
- mouse-up：删除 `commitMoveSelectionGpu` 的逐手势调用与 `pushStroke`；只更新会话累计 offset、选区几何、蚂蚁线。
- **idle 叠加渲染**：`compositeAndRender` / GPU 帧调度在浮动会话活动时注入 transform preview（同一偏移源，从会话读取）。这是新增的最大改动点；预览、idle、锚定三者共用"会话累计 offset + 手势内 delta"单一来源，从根上消除蚂蚁线错位。
- 删除 `gpuMoveRepositionCommit.ts` reposition 路径及其测试中对应断言。

### T2: 锚定/取消与触发点
- anchor 实现于 `finalizeFloatingSelectionSession`：merge commit + 单条历史 push + 清理（纹理/mask/会话）。
- cancel（Esc）：apply pre-cut 快照 + 清理，无历史。
- 触发点接线（方案 A 调研清单直接可用）：deselect/Ctrl+D、Escape、工具切换（`useMoveTool.ts` 工具变更 effect）、active layer 变化、layer 删除、undo/redo 前、导出/保存/readback 前、`App.tsx` 新建文档、`useLayerOperations` 画布 resize。统一走同一 anchor 入口，缺一即 bug。
- Free Transform 接管选区时先 anchor（transform 沿用其现有 commit-at-apply 语义）。

### T3: 历史与预算
- 单条 entry 复用现有 GPU stroke 契约；`useLayerHistoryNavigation` 无需新分支。
- 回滚 384MB 预算 hack。
- 预算耗尽的兜底仍需存在（会话开始时 beginStroke!=='gpu' → 本会话历史走 CPU snapshot，显式 warn，功能不失败）。

### T4: 测试更新
- `e2e/move-floating-large.spec.ts` 断言调整：10 次移动 + 锚定（Ctrl+D）后——初始洞、最终位置、中间位置背景全部正确；**undo 一次 = 回到挖洞前完整原图**（语义变化：不再逐手势回退）；历史长度：一个会话 +1。
- 新增拖动中对齐断言：手势 ≥2 拖动中，浮动内容渲染位置 == 选区 bounds + 当前偏移（截图像素采样，锁死蚂蚁线错位）。
- 新增 idle 断言：手势间（松手后未锚定）画面 = 带洞底图 + 浮层于累计偏移处；此时导出（quick export API）结果与画面一致（强制 merge 生效）。
- 小文档 6 用例中涉及"每手势一条历史"的断言同步改为会话语义。
- 单测：mouse-up 不调用 commitTransform/pushStroke；anchor 恰好一次 merge + 一条 entry；cancel 恢复 pre-cut；预算不随移动次数增长。

### 验收命令
```bash
pnpm -s vitest src/components/Canvas/__tests__/useMoveTool.test.ts src/stores/__tests__/floatingSelectionSession.test.ts src/components/Canvas/canvasRuntime/useCanvasGpuMovePreviewPipeline.test.tsx src/gpu/layers/GpuCanvasRenderer.transform.test.ts src/gpu/layers/GpuStrokeHistoryStore.test.ts --run
pnpm -s exec tsc --noEmit
pnpm -s playwright test e2e/move-tool.spec.ts e2e/move-floating-large.spec.ts --workers=1
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

## 5. 行为规格（验收基准，来自产品确认 + Krita 对标）

1. 首次移动挖一次洞；之后任意次移动不再触碰图层像素。
2. 拖动中与手势间，浮动内容与蚂蚁线始终一致（同一偏移源）。
3. 取消选区/切工具/Enter → 合并一次。Esc → 回滚到挖洞前。
4. Undo 一步 = 整个移动会话回退（挖洞前原图）。【与 2026-07-10 方案文档"逐手势回退"的差异：采纳 Krita 模型，中间移动为临时状态。此点已在 handoff 中标注，如产品不接受需单独立项做逐手势 undo，不得阻塞本方案】
5. 浮动期间导出/保存所见即所得（强制 merge）。
6. 性能：拖动帧、首帧、锚定、undo 全部沿用既有门槛；移动次数不影响历史预算。

## 6. 禁止项

- 不得保留 reposition（restore→paste→cap过）路径作为 fallback——删干净，双路径是本 issue 反复回归的根源。
- 不得逐手势写图层像素或逐手势 push 历史。
- 不得用调大预算解决任何问题。
- 不得改变拖动热路径的既有 GPU preview 机制（Phase 1 成果）。
- CPU fallback（WebGPU 不可用）沿用 Phase 2 之前的旧路径，不参与本次改造。
- 保留 `SELECTION_MASK_EDGE_PAD_*`、`MOVE_PREVIEW_DIRTY_PAD` 语义（`docs/postmortem/2026-02-10-move-selection-preview-clip-corruption.md`）。

## 7. 实施顺序与阶段门

1. T1 会话核心（含 idle 叠加渲染）→ 单测 + 小文档 e2e 绿。
2. T2 锚定/取消触发点 → 触发点专项单测绿。
3. T3 历史/预算 → 预算恒定断言绿。
4. T4 全量测试矩阵 + 大文档 e2e → 全绿后人工真机验收（4000x4000、3 图层、鼠标连续移动 10+ 次、中途 Esc/Ctrl+D/undo）。
5. `pnpm check:all` + standard verification；`playwright-report/` 不入库。

## 8. 交付格式

`status` / `summary`（各 T 完成度）/ `verification`（命令+结果）/ `correctness`（§5 六条逐条结论）/ `next_action` / `retry_command`
