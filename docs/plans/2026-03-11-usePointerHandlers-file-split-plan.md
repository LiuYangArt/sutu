# 2026-03-11 usePointerHandlers 超长文件拆分计划

## 直接结论

可以拆，而且应该拆。

`src/components/Canvas/usePointerHandlers.ts` 当前约 4326 行，已经远超项目里“超过 500 行开始考虑拆分、超过 1000 行必须拆分”的约束。  
这不是单纯“代码有点长”的问题，而是职责已经明显混合：

1. DOM pointer 事件分发
2. native ingress 消费
3. session 生命周期管理
4. tail grace / teardown 诊断
5. classic shift/ruler 手势
6. eyedropper 采样
7. window fallback / blur / 非画布锁
8. 各类 trace、recovery、state bookkeeping

继续只做“压缩写法”意义不大。可以做少量收口，但压缩本身最多只会让文件短一点，不会让职责边界变清晰。

---

## 现状判断

### 1. 这个文件是否还能只靠“压缩”解决

不能。

原因：

1. 主要问题不是重复代码过多，而是职责过多。
2. 当前很多 `useCallback/useEffect` 彼此共享大量 `ref` 和 session 状态，阅读成本高于单段代码长度本身。
3. 即使继续抽 5 到 10 个 helper，文件很可能仍然在 3000 行以上，仍不符合仓库约束。

结论：

1. 可以做小范围 simplifier。
2. 但 simplifier 只能作为拆分前的整理动作，不能替代拆分本身。

### 2. 是否适合直接大拆

适合，但要按“先切职责边界，再搬代码”做渐进式拆分，不能一次性重写。

风险点：

1. 这个文件处于输入主链路，回归风险高。
2. `native_tick / native_pump / pointerdown/move/up` 多条路径之间共享状态较多。
3. 盲拆最容易把 trace、teardown、tail grace、classic shift 的隐性耦合拆断。

所以本次建议不是“一次拆完”，而是分 3 到 5 个阶段逐步拆。

---

## usePointerHandlers 当前可拆边界

基于当前文件结构，优先建议按下面顺序拆：

### A. 低风险先拆：纯输入会话工具与 trace 证据

目标模块：

1. `inputSession/nativeTailEvidence.ts`
2. `inputSession/pointerSessionLifecycle.ts`

可迁移内容：

1. `getNativeTailEvidenceSnapshot`
2. `noteAcceptedNativeEvidence`
3. `cancelPendingNativeTailGrace`
4. `buildNativeTeardownTracePayload`
5. `maybeHoldNativeTailTeardown`
6. `maybeCancelPendingNativeTailGraceFromNativeEvidence`
7. `beginPointerSession`
8. `endPointerSession`
9. `teardownUnifiedIngressStroke`

理由：

1. 这部分逻辑虽然关键，但边界相对清楚。
2. 已经存在 `inputSession/` 目录，语义上自然。
3. 本轮修复刚好把这块逻辑补全，现在正适合收口。

### B. 第二优先级：classic shift / ruler 手势

目标模块：

1. `inputSession/classicShiftSession.ts`

可迁移内容：

1. classic gesture diagnostics
2. axis lock threshold
3. classic point constrain / skip
4. line-end pressure resolve

理由：

1. 这是独立度很高的一组行为。
2. 目前混在主输入链里，拉高了阅读噪音。
3. 这块拆出去后，主文件会立即清爽很多。

### C. 第三优先级：eyedropper 会话

目标模块：

1. `inputSession/eyedropperSession.ts`

可迁移内容：

1. `startEyedropperSession`
2. `commitEyedropperSample`
3. `sampleLatestEyedropperPoint`
4. `scheduleEyedropperSampling`
5. `queueEyedropperSample`
6. 对应 refs 与 cleanup

理由：

1. eyedropper 不是主绘制链核心逻辑。
2. 但现在在同一文件里占了明显篇幅。
3. 拆出去几乎不会改变 `brush` / `move` / `selection` 主路径语义。

### D. 最后再拆：native ingress 主消费路径

目标模块：

1. `inputSession/nativeIngressHandlers.ts`
2. 或按职责再拆成：
   - `nativeTickSubscription.ts`
   - `pointerNativeHandlers.ts`

可迁移内容：

1. `processPointerMoveNative`
2. `bootstrapNativeStrokeFromIngress`
3. `processPointerUpNative`
4. `processPointerDownNative`
5. `useTabletStore.subscribe(...)` 中的 `native_tick` 消费逻辑
6. `native_pump` fallback 路径

理由：

1. 这是体量最大、风险最高的一块。
2. 它和 `tail grace`、session 生命周期、selection/move/gradient/transform 分支耦合最深。
3. 应该放在前面几个边界收干净之后再做。

---

## 拆分后的目标结构

建议目标不是把所有逻辑都塞进更多 hook，而是形成“主 orchestrator + 小模块”的结构：

1. `usePointerHandlers.ts`
   - 保留为 orchestration 层
   - 只负责拼接各子模块、输出 `handlePointerDown/Move/Up/Cancel`
2. `inputSession/pointerSessionLifecycle.ts`
   - pointer capture、session begin/end、finish、focus isolation
3. `inputSession/nativeTailEvidence.ts`
   - tail grace evidence、teardown trace payload、hold/cancel 决策
4. `inputSession/classicShiftSession.ts`
   - classic shift/ruler 相关逻辑
5. `inputSession/eyedropperSession.ts`
   - eyedropper 独立状态机
6. `inputSession/nativeIngressHandlers.ts`
   - native tick / native pump / native pointer path 消费

目标不是“一个 concern 一个文件”到极致，而是先把最明显的 4 到 6 组职责拆开。

---

## 当前项目中的超长文件

以下只统计仓库内真实源码/文档，已排除 `target/`、`node_modules/`、`dist/` 等生成物。

### 代码文件（最值得优先治理）

1. `src/components/Canvas/index.tsx`：5071 行
2. `src/components/Canvas/usePointerHandlers.ts`：4326 行
3. `src/gpu/layers/GpuCanvasRenderer.ts`：3710 行
4. `src/gpu/GPUStrokeAccumulator.ts`：3162 行
5. `src/components/Canvas/useFreeTransformTool.ts`：2995 行
6. `src-tauri/src/abr/parser.rs`：2899 行
7. `src/components/DebugPanel/index.tsx`：2597 行
8. `src/components/Canvas/useLayerOperations.ts`：2456 行
9. `src/components/Canvas/useBrushRenderer.ts`：1937 行
10. `src/stores/settings.ts`：1714 行
11. `src/App.tsx`：1580 行
12. `src/components/Canvas/useGlobalExports.ts`：1545 行
13. `src-tauri/src/abr/cursor.rs`：1534 行
14. `src-tauri/src/bridge/runtime.rs`：1534 行
15. `src/stores/tool.ts`：1518 行
16. `src/components/SettingsPanel/index.tsx`：1449 行
17. `src-tauri/src/commands.rs`：1432 行
18. `src/utils/strokeBuffer.ts`：1393 行
19. `src/components/LayerPanel/index.tsx`：1332 行
20. `src/stores/brushLibrary.ts`：1191 行
21. `src/stores/file.ts`：1154 行
22. `src/engine/kritaParityInput/testing/gateRunner.ts`：1108 行
23. `src/components/Canvas/useMoveTool.ts`：1089 行

### 测试文件（也偏长，但优先级低于运行时代码）

1. `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`：2235 行
2. `src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`：1695 行
3. `src/components/Canvas/__tests__/useBrushRendererOpacity.test.ts`：1333 行
4. `src/components/Canvas/__tests__/usePointerHandlers.test.ts`：1230 行
5. `src/components/Canvas/__tests__/useMoveTool.test.ts`：1079 行

### 文档文件（长，但不影响运行时维护成本）

1. `docs/research/ps_brush_deepresearch.md`：10012 行

结论：

1. `usePointerHandlers.ts` 不是唯一超长文件，但它是当前最值得优先处理的一个。
2. 原因不是它最长，而是它处在输入主链核心位置，且多职责耦合最重。

---

## 拆分优先级建议

如果只排一个治理顺序，我建议是：

1. `src/components/Canvas/usePointerHandlers.ts`
2. `src/components/Canvas/index.tsx`
3. `src/gpu/layers/GpuCanvasRenderer.ts`
4. `src/gpu/GPUStrokeAccumulator.ts`
5. `src/components/Canvas/useFreeTransformTool.ts`

理由：

1. 前两者是前端主交互入口，阅读和回归成本最高。
2. 中间两者属于 GPU 主链路核心，但更适合单独做专题拆分。
3. `useFreeTransformTool.ts` 也很长，但局部性比 `usePointerHandlers.ts` 更强。

---

## Implementation Plan

### Phase 1：先做无行为变更的边界整理

目标：

1. 不改变逻辑，只把重复的数据结构、参数对象、trace helper 整理出来。
2. 为后续搬模块减少函数签名噪音。

动作：

1. 收口 native tail evidence 相关类型和 helper。
2. 收口 classic shift 相关 helper。
3. 收口 pointer session lifecycle helper。

验收：

1. 行为零变化。
2. `usePointerHandlers.ts` 先从 4300+ 降到 3500 左右。

### Phase 2：拆出 `nativeTailEvidence + pointerSessionLifecycle`

目标：

1. 把这轮刚补强的 session/tail grace 逻辑搬出主文件。

动作：

1. 新增 `inputSession/nativeTailEvidence.ts`
2. 新增 `inputSession/pointerSessionLifecycle.ts`
3. 主文件改为 orchestration 调用

验收：

1. tail grace 相关测试全部不变通过。
2. `usePointerHandlers.ts` 再降到 2800~3200 行区间。

### Phase 3：拆出 classic shift / eyedropper

目标：

1. 去掉和主绘制链弱耦合但篇幅大的功能块。

动作：

1. 新增 `inputSession/classicShiftSession.ts`
2. 新增 `inputSession/eyedropperSession.ts`

验收：

1. classic shift、eyedropper 相关测试通过。
2. 主文件进一步降到 2200~2600 行。

### Phase 4：拆 native ingress handlers

目标：

1. 把 `native_tick / native_pump / pointer native` 处理收成单独模块。

动作：

1. 新增 `inputSession/nativeIngressHandlers.ts`
2. 仅让主文件保留对工具分支的最终分发

验收：

1. 输入链 trace 与既有回归测试保持一致。
2. `usePointerHandlers.ts` 最终压到 1000~1600 行以内。

### Phase 5：连带治理后续超长文件

目标：

1. 把这次拆分形成的方法复用到其他超长文件。

优先候选：

1. `src/components/Canvas/index.tsx`
2. `src/gpu/layers/GpuCanvasRenderer.ts`
3. `src/gpu/GPUStrokeAccumulator.ts`

---

## Task List

1. 先为 `usePointerHandlers.ts` 输出职责地图，确认每段代码归属的 concern。
2. 先拆 session lifecycle 与 tail evidence，这两块风险最低、收益最高。
3. 再拆 classic shift 和 eyedropper，减少主文件噪音。
4. 最后才拆 `native_tick / native_pump` 主路径，避免一次搬太多状态。
5. 每拆一阶段都必须保留 trace 口径与现有输入回归测试。

---

## 验收标准

1. `usePointerHandlers.ts` 不再超过 2000 行，最终目标低于 1600 行。
2. 新增模块按职责命名，不制造新的“超长 helper 文件”。
3. 输入链主测试、tail grace 测试、native offset 测试、classic pointerup 测试保持通过。
4. trace 口径不回退，尤其不能丢 `session_teardown / pointerup.dom / native_tick_consume / proximity_leave` 这几组关键证据。

---

## Thought

1. 这类文件不适合只做“压缩”，因为真正的维护成本来自职责耦合，不是字符数。
2. 当前最好的策略不是豪赌一次性大拆，而是先把本轮刚稳定的 session/tail grace 逻辑独立出去，逐步把主文件降回 orchestration 层。
3. 从治理收益看，`usePointerHandlers.ts` 的优先级高于仓库里其他超长文件，因为它既长、又热、又在高风险输入链中央。
