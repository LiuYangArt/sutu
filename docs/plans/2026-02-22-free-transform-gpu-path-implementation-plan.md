# Free Transform GPU 路径落地方案（参考 Move / Gradient）

**日期**: 2026-02-22  
**状态**: Draft（待评审）  
**关联文档**:
- `docs/plans/2026-02-21-free-transform-photoshop-alignment-design.md`
- `docs/plans/2026-02-22-free-transform-move-shared-floating-session-implementation-plan.md`
- `docs/postmortem/2026-02-22-free-transform-gpu-b1-rollout-regression-chain.md`
- `docs/postmortem/2026-02-21-free-transform-selection-seam-and-fringe.md`
- `docs/postmortem/2026-02-22-free-transform-move-cross-tool-floating-session-regression.md`
- `docs/postmortem/2026-02-11-gpu-gradient-fullchain-rollout-bugs.md`

---

## 0. 直接结论

推荐采用**方案 B（分阶段真 GPU）**，并按两步推进：

1. **B1（先交付）**：`scale/rotate/skew/distort/perspective` 走 GPU 预览 + GPU 提交，`warp` 临时保留 CPU fallback。  
2. **B2（补齐，防坑优先）**：`warp` 补上 GPU mesh/cell 变换路径，但先固化 B1 实战暴露的不变量（会话语义、alpha 语义、preview 生命周期、提交真值来源），再推进 warp 预览/提交，避免反复返工。

不建议先做“Move 式 CPU 预览 + GPU tile 同步”作为终态，因为核心瓶颈仍在 CPU 光栅化循环，收益有限。

---

## 1. 现状与瓶颈（基于代码现状）

当前 Free Transform 性能差，主要不是显示端，而是变形计算端：

1. `useFreeTransformTool` 在 `pointermove` 期间频繁执行 `applyPreview`，每次都走 CPU 像素级变换与整层 `putImageData`。  
2. `renderProjectiveTransformedImage` / `renderWarpTransformedImage` 为 CPU 双层循环 + 双线性采样 + AA 子采样，复杂度随选区面积和网格细分上升。  
3. `transformSelectionMaskProjective` / `transformSelectionMaskWarp` 仍是 CPU 路径。  
4. `GpuCanvasRenderer` 已有 `GpuTransformRenderParams` 与 `tileTransformComposite.wgsl`，但 `renderLayerStackFrameWithTransformPreview` / `commitTransform` / `transformSelectionMask` 仍是 stub。  
5. 与 `move`、`gradient` 对比，Free Transform 缺少 GPU 预览与 GPU commit 的正式通路。

---

## 2. 目标与验收标准

## 2.1 产品目标

1. Free Transform 拖拽预览连续，不出现明显卡顿/跳帧。  
2. 与当前功能行为保持一致（包含共享 `FloatingSelectionSession` 语义）。  
3. 预览阶段禁止 GPU->CPU readback。

## 2.2 工程验收

1. Free Transform 有独立 GPU 预览入口与 GPU 提交入口，失败可回退 CPU。  
2. 历史、选区、跨工具会话行为与现有回归测试语义一致。  
3. 关键路径新增自动化测试：preview、commit、fallback、history finalize、mask transform。  
4. 以 4K 画布为基线，非 warp 模式预览性能显著优于当前 CPU 路径（以项目内 profiling 记录为准）。
5. B2 warp 路径在“拖拽中 + 松手静止”两种状态都持续可见，不出现变空/残影。  
6. B2 warp 路径提交后不出现 dark fringe、seam、二次挖空回归。

---

## 3. 方案选型

## 3.1 方案 A：CPU 变形 + Move 式 GPU 脏 tile 同步

效果：

1. 延续当前 CPU 变形结果，只把“显示同步”改成 GPU dirty-tile 上传。  
2. 实施快，改动集中在 Canvas 合成层。

问题：

1. 主要成本仍在 CPU 光栅化，不解决根因。  
2. `warp` 大选区场景收益有限。

结论：可作为短期止血，不适合本轮目标。

## 3.2 方案 B：分阶段真 GPU（推荐）

效果：

1. B1 先覆盖非 warp 模式，快速得到可感知性能提升。  
2. B2 再补 warp，最终 Free Transform 全链路走 GPU。  
3. 风险可控，可按 PR 小步发布并随时回滚。

代价：

1. 需要补齐 `GpuCanvasRenderer` transform pass 与 Free Transform hook 的 GPU 桥接。  
2. 需要补变换参数转换、dirty-rect 和 mask 变换链路测试。

结论：收益/风险比最好，适合当前阶段。

## 3.3 方案 C：一次性全量重写（含 warp）

效果：

1. 一次到位，最终形态最完整。

问题：

1. 变更面太大，回归风险高。  
2. 难以快速验证问题归因，迭代周期长。

结论：不作为当前落地路径。

---

## 4. 推荐架构（方案 B）

## 4.1 总体数据流

1. Free Transform 会话启动时，建立/复用共享浮层语义（`base + floating + selection`）。  
2. 预览拖拽阶段只更新 GPU transform 参数，不再每帧回写 CPU `ImageData`。  
3. 提交阶段调用 GPU `commitTransform` 回写目标 layer tiles。  
4. 选区 after mask 由 GPU transform mask 生成（B1 可临时 CPU fallback，B2 切 GPU 主路径）。  
5. 任一 GPU 失败立即回退原 CPU 路径，保持可用性。

## 4.2 关键设计点（参考 Move / Gradient）

1. **参考 Move**：使用 dirty rect + tile 粒度更新，避免全画布同步。  
2. **参考 Gradient**：提供 `GPU preview + GPU commit + CPU fallback` 三段式闭环。  
3. **参考 Gradient postmortem 经验**：所有 GPU history capture 路径必须 `finalize`，避免撤销退化。

## 4.3 `GpuCanvasRenderer` 侧改造

1. 实装 `renderLayerStackFrameWithTransformPreview`。  
2. 实装 `commitTransform`：按 dirty tiles 提交并返回 tile 列表。  
3. 实装 `transformSelectionMask`：输出变换后的 mask（B1 可先 fallback CPU）。  
4. 把 transform pass 抽到独立模块，避免继续膨胀 `GpuCanvasRenderer.ts`。

建议新增：

1. `src/gpu/layers/transform/TransformCompositePass.ts`  
2. `src/gpu/layers/transform/transformParams.ts`  
3. `src/gpu/layers/transform/transformMaskPass.ts`（B2）

## 4.4 Free Transform Hook 侧改造

1. `useFreeTransformTool` 新增 GPU 分支能力：  
   - `renderGpuTransformPreview`  
   - `commitGpuTransform`  
   - `clearGpuTransformPreview`
2. `pointermove` 改为 RAF 合帧调度（与 `useGradientTool` 一致），同帧只渲染一次。  
3. CPU `applyPreview` 保留为 fallback，不再作为默认主路径。

## 4.5 Warp 路径策略（B2）

1. 把 warp 网格转换为 GPU cells（或等价三角片段参数）。  
2. 每个 cell 用逆映射采样 source，并做目标区域内判定，避免 bbox 过绘。  
3. `preview` 使用低成本采样，`commit` 使用高质量采样分支（沿用 `quality` 语义）。

## 4.6 B2 防坑不变量（先冻结，再编码）

> 以下约束来自 2026-02-22 的真实回归。B2 任一 PR 若违反，直接视为未通过，不进入下一阶段。

1. **浮层会话合同不变**：`sourceCanvas/baseImage` 语义固定为“已挖空 base”，预览/提交路径禁止再次 `destination-out`。  
2. **采样与混合统一 premul**：warp 路径禁止 straight-alpha 双线性；必须使用 premultiplied 采样与 source-over。  
3. **preview 生命周期稳定**：进入 Free Transform 后，非拖拽时也必须持续可见；`clearGpuTransformPreview` 只能在 `commit/cancel/exit` 等显式终止事件触发。  
4. **提交后会话真值唯一**：共享会话重建必须来自“提交后的 `afterImage + selectionAfter.mask`”，禁止用中间态 `base + transformedFloating` 直接回写会话。  
5. **跨工具自动提交不可回滚**：切层/切工具/卸载时必须走 auto-commit；禁止因 effect 依赖重绑触发 `restoreSource`。  
6. **shader/绑定契约强校验**：WGSL `@binding` 与 TS bindGroupLayout 必须一一对应，避免“shader 改了但 layout 没改”导致隐性错误。

---

## 5. 影响文件（预估）

## 5.1 必改

1. `src/components/Canvas/useFreeTransformTool.ts`  
2. `src/components/Canvas/index.tsx`  
3. `src/gpu/layers/GpuCanvasRenderer.ts`  
4. `src/gpu/shaders/tileTransformComposite.wgsl`

## 5.2 建议新增

1. `src/components/Canvas/transformGpuBridge.ts`（会话状态 -> GPU 参数转换）  
2. `src/gpu/layers/transform/TransformCompositePass.ts`  
3. `src/gpu/layers/transform/transformMaskPass.ts`（B2）  
4. `src/gpu/layers/GpuCanvasRenderer.transform.test.ts`

## 5.3 类型与测试

1. `src/gpu/types.ts`（补齐 transform 参数契约）  
2. `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`  
3. `src/gpu/layers/tileTransformCompositeShader.test.ts`

---

## 6. 分阶段 Task List

## P0 - 门禁与基线（先做）

1. [ ] 冻结 Free Transform GPU 化范围：B1 先不含 warp。  
2. [ ] 增加性能基线脚本/日志点（preview frame 耗时、commit 耗时、fallback 次数）。  
3. [x] 增加运行时开关：`__gpuTransformPipelineV1`（已接入并于 2026-02-22 切为默认开启）。

## P1 - 非 Warp GPU 预览

1. [ ] 实装 `renderLayerStackFrameWithTransformPreview`。  
2. [ ] `useFreeTransformTool` 接入 GPU preview 回调。  
3. [ ] `pointermove` 改 RAF 合帧，不再每事件强制渲染。  
4. [ ] 失败回退 CPU 预览并记录原因。

## P2 - 非 Warp GPU 提交

1. [ ] 实装 `commitTransform` dirty-tile 提交。  
2. [ ] 在 `commitSession` 中优先走 GPU commit，失败回退 CPU。  
3. [ ] 提交后同步 CPU layer（readback committed tiles），保持历史/缩略图一致。  
4. [ ] 保持现有 `pushTransform` 历史语义不变。

## P3 - B2.0 防坑前置（不做功能增量）

1. [ ] 把「4.6 防坑不变量」逐条落为测试/断言（至少 1 条不变量 = 1 个可失败用例）。  
2. [ ] 增加 preview 生命周期用例：`Ctrl/Cmd+T` 进入后不拖拽、拖拽后松手、再次拖拽，内容均持续可见。  
3. [ ] 增加会话真值来源用例：commit 后共享会话必须由 `afterImage + selectionAfter.mask` 重建。  
4. [ ] 增加 alpha 语义守卫：warp 相关 shader 禁止 straight-alpha 采样路径。  
5. [ ] 增加运行时诊断快照（dev only）：记录 `preview-active/clear-reason/fallback-reason/session-owner`。

## P4 - B2.1 Warp GPU 预览（仅预览，不提交）

1. [ ] 定义 `warp -> GPU cells` 参数协议（先支持最小可用网格，再扩展细分）。  
2. [ ] shader 增加 cell 区域判定；cell 外必须直接返回 base，避免 bbox 过绘。  
3. [ ] warp preview 接入 GPU，并维持 `preview-active` 直到显式结束。  
4. [ ] preview 失败自动回退 CPU，且 fallback 原因可观测（日志 + metrics）。  
5. [ ] 手测 gate：大选区 warp 连续拖拽 30 秒，无“松手即变空/残影/原图回显”。

## P5 - B2.2 Warp GPU 提交 + Selection Mask GPU 变换

1. [ ] warp commit 接入 GPU dirty-tile 提交（仅写 dirty，禁止全画布回写）。  
2. [ ] commit 后按 `afterImage + selectionAfter.mask` 重建共享会话，保证 finalize 不产生 seam/回填。  
3. [ ] 实装 `transformSelectionMask` GPU 路径，`selectionAfter` 优先 GPU，CPU 仅 fallback。  
4. [ ] 校验软边与硬矩形语义一致，避免边缘细缝和暗边回归。  
5. [ ] history capture/finalize 保证对称，禁止撤销链路退化。

## P6 - 清理、灰度与默认策略

1. [x] `__gpuTransformPipelineV1` 已默认开启（2026-02-22，B1 阶段完成）。  
2. [ ] B2 引入独立子开关（如 `__gpuTransformWarpV1`），先灰度 warp，再全量。  
3. [ ] 清理无效的 transform CPU 主路径分支（保留 fallback 最小面）。  
4. [ ] 补文档与 postmortem（含 B2 专项回归与验收数据）。

---

## 7. 验证方案

## 7.1 自动化测试（新增/扩展）

1. `useFreeTransformTool`:  
   - GPU preview 分支命中时不走 CPU `setLayerImageData` 热路径。  
   - GPU commit 失败会回退 CPU commit。  
   - 跨工具共享会话语义保持不变（Transform -> Move）。  
   - `Ctrl/Cmd+T` 进入后、拖拽松手后、再次拖拽前，内容持续可见（防“松手即变空”）。  
   - 切层/切工具触发 auto-commit 时，不得触发回滚。  
   - commit 后共享会话重建来源必须是 `afterImage + selectionAfter.mask`。  
2. `GpuCanvasRenderer.transform`:  
   - dirtyRect 对应 tile 提交正确。  
   - partial tile 提交不污染 dirty 外像素。  
   - history capture/finalize 对称。  
   - warp cell 外像素不得被写入（防 bbox 过绘）。  
3. `tileTransformCompositeShader`:  
   - selection 采样坐标 clamp。  
   - quality 分支存在。  
   - 采样/混合保持 premul 语义（防 dark fringe）。  
   - cell/quad 内外判定正确（B2）。  
4. `move/free-transform` 共享会话回归：  
   - 连续两次 Move 拖动不允许二次 `destination-out`。  
   - Transform 提交后 finalize 不允许出现 seam/回填。

建议命令：

```bash
pnpm -s typecheck
pnpm -s vitest run src/components/Canvas/__tests__/useFreeTransformTool.test.ts
pnpm -s vitest run src/components/Canvas/__tests__/movePreviewGpuSync.test.ts src/components/Canvas/__tests__/useGradientTool.test.ts
pnpm -s vitest run src/gpu/layers/tileTransformCompositeShader.test.ts src/gpu/layers/GpuCanvasRenderer.transform.test.ts
```

## 7.2 手工验证（逐步）

1. 非 warp 基线：创建带透明边缘图形 -> `Ctrl/Cmd+T` -> 拖拽角点、边中点、`Ctrl/Cmd` + 点（skew/distort）各 3 次。  
预期：进入工具后内容不变空；拖拽中可见；松手后仍可见；提交后无残影/无原图回显。

2. warp 连续交互（B2 完成后）：进入 warp，连续拖拽不同控制点 30 秒，再停止 5 秒观察静止画面。  
预期：停止后内容仍显示；无“松手即消失”；无暗边、无细缝、无脏块残留。

3. 重叠高风险场景：白色形状在高饱和背景上 warp 后与原区域重叠并提交。  
预期：重叠边缘无 dark fringe（不出现比背景更深的轮廓线）。

4. 跨工具链路：`Transform -> Commit -> Move 连续拖动两次 -> 切层 -> 再 Undo/Redo`。  
预期：不出现二次挖空、seam、回填；auto-commit 生效且可逆。

5. 选区语义：矩形硬边与软边、lasso 软边分别执行 warp + commit。  
预期：边缘语义保持一致，不出现“矩形底边细缝”回归。

## 7.3 日志与诊断（手测必抓）

1. 开启诊断后，至少采集以下快照：  
`window.__gpuTransformPipelineV1Metrics?.()`  
`window.__gpuTransformDiagSnapshot?.()`  
`window.__gpuTransformDiagEvents?.().slice(-200)`
2. 重点筛查事件：  
`renderGpuFrame:while-transform-preview-active`（应连续出现）  
`clearGpuTransformPreview`（只能出现在 commit/cancel/exit）  
`fallback|cpu-path-with-transform-preview`（出现即需定位原因）
3. 若复现“松手即变空”，必须附同一时段的事件序列，确认是否发生了非预期 `clearGpuTransformPreview`。

---

## 8. 风险与缓解

1. **风险：边缘 tile scissor 越界引发 GPU validation error**  
缓解：复用 `displayViewport` clamp 思路，对 transform pass 的 viewport/scissor 做硬裁剪并补边缘单测。

2. **风险：GPU history finalize 漏掉导致撤销降级**  
缓解：commit 路径统一 `try/finally finalize`，并在测试中断言 finalize 被调用。

3. **风险：共享浮层会话语义被破坏（再次挖空）**  
缓解：保留 `base/floating` 合同，严格禁止二次 `destination-out`；复用 `Transform -> Move 连拖` 回归链路。

4. **风险：preview 生命周期被错误清理（松手即变空）**  
缓解：冻结 `clearGpuTransformPreview` 触发条件，只允许 `commit/cancel/exit`；补生命周期事件断言测试。

5. **风险：提交后会话真值来源错误导致 seam/回填**  
缓解：强制使用 `afterImage + selectionAfter.mask` 重建共享会话，并加像素一致性测试。

6. **风险：warp 路径复用 straight-alpha 造成 dark fringe**  
缓解：warp shader 复用 premul 采样/混合基线，禁止 straight-alpha 双线性回退。

---

## 9. 回滚策略

1. 保留 CPU transform 完整路径作为兜底。  
2. 运行时开关支持一键关闭 GPU transform。  
3. 任一阶段上线后若出现稳定性问题，直接回退到上一阶段默认配置，不影响基础可用性。

---

## 10. 里程碑建议（按 PR 拆分）

1. PR-1：P0 + P1（非 warp GPU preview + 开关 + 测试）。  
2. PR-2：P2（非 warp GPU commit + history/selection 对齐）。  
3. PR-3：P3（B2.0 防坑前置：不变量测试、诊断、生命周期守卫）。  
4. PR-4：P4（B2.1 warp GPU preview）。  
5. PR-5：P5（B2.2 warp GPU commit + mask GPU + history 对齐）。  
6. PR-6：P6（灰度、清理、文档与复盘）。

---

## 11. 计划置信度与疑虑

**计划置信度**: 0.88

疑虑点：

1. `warp` cell 参数组织与 shader 裁剪策略，仍需在 P4 阶段先做小样本性能/正确性验证。  
2. 多图层 transform 的 GPU 路径是否与当前单层性能目标冲突，建议先以单层/单选区路径完成上线，再扩到多层联合变形。  
3. 高 DPI + 大选区 + 软边 mask 组合场景下，warp commit 的 tile dirty 估算是否足够稳定，需在 P5 重点验收。
