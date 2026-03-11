# 2026-03-11 usePointerHandlers 超长文件拆分计划

## 直接结论

可以拆，而且应该按“架构收口优先”来拆。

`src/components/Canvas/usePointerHandlers.ts` 当前约 4326 行，已经远超项目里“超过 500 行开始考虑拆分、超过 1000 行必须拆分”的约束。

这次拆分的目标不能只是“把大文件切成几个小文件”，而要顺手解决前面 review 里已经确认的三个结构问题：

1. `UnifiedSessionRouterV3 + useUnifiedInputIngress` 已经存在，但还没有成为唯一入队边界。
2. `usePointerHandlers.ts` 仍在多个分支直接写 `pendingPointsRef/inputQueueRef`，导致统一入口层只是“被调用”，不是“被收口”。
3. `useStrokeProcessor.ts` 仍通过 `clearPointBuffer()` 反向控制 ingress buffer 生命周期，入口层和渲染层边界还不够清晰。

所以这份计划的优化目标是：

1. 先冻结输入主链硬边界。
2. 再按边界拆文件。
3. 最后才追求行数下降。

---

## 架构判断

### 1. 当前实现已经具备的正确方向

当前并不是“没有 Krita 风格结构”，而是“核心骨架已经有了，但 orchestrator 还太重”。

已具备的部分：

1. Rust 侧已经先把原生输入规整成带 `stroke_id / phase / seq / host_time_us / device_time_us` 的统一事件。
2. 前端已经有 `useUnifiedInputIngress` 和 `UnifiedSessionRouterV3` 负责 session / gate / stale tail 过滤。
3. 笔刷数学主链已经有 `KritaPressurePipeline`，包含 builder / smoothing / sampling / mix 的 Krita-like 结构。

这说明目标不是重写架构，而是把已经存在的分层真正落实到文件和调用边界。

### 2. 当前实现最不符合原始设计的地方

问题不在“有没有统一入口”，而在“统一入口之后谁还能直接动主队列”。

当前 `usePointerHandlers.ts` 里仍有多处直接写：

1. `pendingPointsRef.current.push(...)`
2. `inputQueueRef.current.push(...)`
3. `pendingPointsRef.current = [...]`
4. `inputQueueRef.current = []`

这意味着：

1. session 路由已经集中，但 queue sink 仍然分散。
2. trace / tail grace / classic shift / native tick / pointerevent 各分支都保留了自己的入队细节。
3. 后续任何功能修复都还会继续把逻辑堆回 `usePointerHandlers.ts`。

结论：

1. 本次拆分必须把“唯一 queue sink”作为第一优先级。
2. 否则只是把大文件拆散，结构问题不会真正消失。

---

## 本次拆分的硬约束

本轮计划执行时，建议明确冻结以下规则：

1. `wintab / macnative / pointerevent` 必须继续先经过 `useUnifiedInputIngress`，不能新增旁路。
2. `pendingPointsRef / inputQueueRef` 只允许由一个 queue sink 模块写入，禁止在 `usePointerHandlers.ts` 各分支继续直接 push。
3. `native_pump` 继续只允许 debug 兜底，不能在拆分过程中“顺手变成正式主链”。
4. `clearPointBuffer()` 不应继续由 `useStrokeProcessor.ts` 在 finalize 阶段直接控制；入口 buffer 的 epoch / reset 应回到 ingress/session 层。
5. 旧的 `InputRouterV3` 不能继续作为新逻辑扩展点；要么标注 legacy-only，要么在拆分末期移除导出。

这五条比“拆成几个文件”更重要。

---

## 拆分目标

最终目标不是产生更多 helper，而是形成接近 Krita 的层次：

1. 输入适配层
   - Rust adapter / pointerevent sample
   - 只负责把平台事件转成统一输入事件
2. 入口会话层
   - `useUnifiedInputIngress`
   - 负责 gate、seq rewind、stale tail、active stroke cursor
3. 入队桥接层
   - 唯一 queue sink
   - 负责把“已通过入口的事件”转换成 `QueuedPoint`
4. 绘制消费层
   - `useStrokeProcessor`
   - 只消费 `QueuedPoint` 队列，不再反控 ingress buffer
5. 笔刷渲染层
   - `useBrushRenderer`
   - Krita-like pipeline + dab stamping

对应到 `usePointerHandlers.ts`，它最终只应保留：

1. DOM 事件入口
2. 工具分支总调度
3. 各子模块拼装

它不应继续充当：

1. native tail evidence 存储中心
2. queue sink 实现
3. session teardown 细节中心
4. classic shift 规则全集
5. eyedropper 采样状态机

---

## 优化后的可拆边界

### A. 第一优先级：唯一 queue sink

目标模块：

1. `inputSession/queuedPointSink.ts`

职责：

1. 接收已经通过 unified ingress 的 sample。
2. 统一执行 `finalizeQueuedPoint`、stationary jitter filter、session meta 附着。
3. 统一决定写入 `pendingPointsRef` 还是 `inputQueueRef`。
4. 统一记录 `window.__strokeDiagnostics?.onPointBuffered()`。

建议收口的内容：

1. 所有 `pendingPointsRef.current.push(...)`
2. 所有 `inputQueueRef.current.push(...)`
3. 所有 `pendingPointsRef.current = [...]` 的 seed/replay 初始化逻辑
4. 和入队直接相邻的 `finalizeQueuedPoint()` 调用

理由：

1. 这是目前最重要的结构缺口。
2. 先收口这一层，后续再拆 native tick / pointerevent / tail grace 才不会继续复制入队代码。
3. 这是最接近“统一入口真正成为唯一边界”的一步。

### B. 第二优先级：pointer session lifecycle

目标模块：

1. `inputSession/pointerSessionLifecycle.ts`

职责：

1. pointer capture / release
2. active pointer id 生命周期
3. begin / end pointer session
4. focus isolation / backend switch reset
5. teardown glue

建议收口的内容：

1. `beginPointerSession`
2. `endPointerSession`
3. `teardownUnifiedIngressStroke`
4. `resetNativeSessionRouter` 周边的 session reset glue

理由：

1. 这块边界清晰。
2. 和 queue sink 拆开后，主文件会先失去一层最重的状态管理噪音。

### C. 第三优先级：native tail evidence / teardown hold

目标模块：

1. `inputSession/nativeTailController.ts`

职责：

1. native tail evidence 聚合
2. pending tail grace timer 管理
3. hold / cancel / resolve 决策
4. teardown trace payload 构建

建议收口的内容：

1. `getNativeTailEvidenceSnapshot`
2. `noteAcceptedNativeEvidence`
3. `cancelPendingNativeTailGrace`
4. `resolvePendingNativeTailGrace`
5. `maybeHoldNativeTailTeardown`
6. `buildNativeTeardownTracePayload`

理由：

1. 这块最近刚修过，逻辑相对集中。
2. 已经天然位于 `inputSession/` 语义下。
3. 拆出后可以显著降低 `usePointerHandlers.ts` 的认知负担。

### D. 第四优先级：classic shift / ruler

目标模块：

1. `inputSession/classicShiftSession.ts`

职责：

1. classic anchor / constrain / skip
2. classic initial segment build
3. classic line end pressure resolve
4. classic diagnostics

理由：

1. 它独立度高。
2. 但和 queue sink 有交集，所以要在 queue sink 之后拆。

### E. 第五优先级：eyedropper session

目标模块：

1. `inputSession/eyedropperSession.ts`

职责：

1. eyedropper sampling scheduling
2. latest sample queue / commit
3. sampling cleanup

理由：

1. 不是输入主链核心。
2. 适合作为中后期降噪拆分。

### F. 最后再拆：native ingress handlers

目标模块：

1. `inputSession/nativeIngressHandlers.ts`

必要时再细分：

1. `nativeTickHandler.ts`
2. `nativePumpHandler.ts`
3. `pointerNativeBridge.ts`

职责：

1. `consumeNativeRoutedPoints('native_tick')`
2. `consumeNativeRoutedPoints('native_pump')`
3. `consumeNativeRoutedPoints('pointermove'/'pointerup'/'pointerdown.seed')`
4. `bootstrapNativeStrokeFromIngress`

理由：

1. 这块风险最高。
2. 只有在 queue sink、session lifecycle、tail controller 都已经独立后，才能安全抽离。

---

## 不建议的拆法

下面几种拆法看起来省事，但不推荐：

1. 只把一些纯函数挪到 `helpers.ts`
2. 先拆 classic shift / eyedropper，却保留分散入队
3. 先拆 `native_pump` 和 `native_tick`，但 queue sink 仍在主文件
4. 只追求把 `usePointerHandlers.ts` 降到 3000 行以内

原因：

1. 这样会让文件变短一点，但主风险仍在。
2. 以后修输入 bug 时，逻辑还是会继续回流到 orchestrator。

---

## 优化后的目标结构

建议目标结构如下：

1. `usePointerHandlers.ts`
   - orchestration only
   - 负责组装模块并对外暴露 DOM handlers
2. `inputSession/queuedPointSink.ts`
   - 唯一 `QueuedPoint` 入队入口
3. `inputSession/pointerSessionLifecycle.ts`
   - pointer session begin/end/capture/reset
4. `inputSession/nativeTailController.ts`
   - native tail evidence + hold/cancel/resolve
5. `inputSession/classicShiftSession.ts`
   - classic shift/ruler
6. `inputSession/eyedropperSession.ts`
   - eyedropper 状态机
7. `inputSession/nativeIngressHandlers.ts`
   - native tick / native pump / native bootstrap

同时建议补一个轻量接口层，避免模块之间继续互相拿一堆 `ref`：

1. `InputSessionSharedRefs`
2. `QueuedPointSinkApi`
3. `NativeTailControllerApi`
4. `PointerSessionLifecycleApi`

重点不是接口抽象漂亮，而是把参数面收窄，避免“拆了文件但每个函数还是 20 个参数”。

---

## Implementation Plan

### Phase 0：先冻结边界，不搬代码

目标：

1. 明确唯一 queue sink 规则。
2. 明确 ingress buffer 生命周期归属。
3. 明确旧 `InputRouterV3` 的处理策略。

动作：

1. 在计划和实现备注里写死“只有 queue sink 能写 `pendingPointsRef/inputQueueRef`”。
2. 盘点 `useStrokeProcessor.ts` 中哪些逻辑在反控 ingress buffer。
3. 标记 `InputRouterV3` 为 legacy-only，禁止继续扩展。
4. 输出 `usePointerHandlers.ts` 职责地图，给每段逻辑打标签。

验收：

1. 拆分边界先于代码迁移达成一致。
2. 后续拆分不会再以“顺手搬一点 helper”为单位推进。

### Phase 1：先落 `queuedPointSink`

目标：

1. 先把“统一入口后如何入队”收成唯一出口。

动作：

1. 新增 `inputSession/queuedPointSink.ts`
2. 把 `finalizeQueuedPoint + shouldAcceptQueuedPoint + queue write` 集中进去
3. 主文件所有直接 push/ref 赋值改为调用 sink API

验收：

1. `usePointerHandlers.ts` 不再直接写 `pendingPointsRef/inputQueueRef`
2. trace 与当前保持一致
3. 输入回归测试不变通过

### Phase 2：拆 `pointerSessionLifecycle + nativeTailController`

目标：

1. 把 session begin/end/reset 与 native tail hold 独立出去。

动作：

1. 新增 `inputSession/pointerSessionLifecycle.ts`
2. 新增 `inputSession/nativeTailController.ts`
3. 主文件只保留 orchestrator glue

验收：

1. tail grace 相关测试全部不变通过
2. backend switch / pointer capture / teardown 行为不回退

### Phase 3：调整 `useStrokeProcessor` 边界

目标：

1. 停止让渲染消费层反向控制 ingress buffer。

动作：

1. 把 `clearPointBuffer()` 的责任从 `useStrokeProcessor.ts` 挪回 session/ingress reset 流程
2. 明确 finalize 只处理 render queue 和 history，不直接清 ingress source
3. 对 `pendingPointsRef/inputQueueRef` 的清空规则做一次归属梳理

验收：

1. `useStrokeProcessor.ts` 不再直接承担 ingress buffer 生命周期控制
2. seq rewind / stale tail / stroke end 行为保持一致

### Phase 4：拆 `classicShiftSession + eyedropperSession`

目标：

1. 去掉主文件里与输入主链弱耦合但篇幅大的行为块。

动作：

1. 新增 `inputSession/classicShiftSession.ts`
2. 新增 `inputSession/eyedropperSession.ts`

验收：

1. classic shift 和 eyedropper 相关测试通过
2. 主文件主要保留 orchestration + tool dispatch

### Phase 5：最后拆 `nativeIngressHandlers`

目标：

1. 把 `native_tick / native_pump / pointer native bridge` 从 orchestrator 剥离。

动作：

1. 新增 `inputSession/nativeIngressHandlers.ts`
2. 让它依赖 unified ingress + queuedPointSink + session lifecycle API
3. 主文件只保留事件绑定与工具路由

验收：

1. `native_pump` 仍是 debug-only
2. `usePointerHandlers.ts` 最终压到 1000~1600 行区间
3. 输入主链结构与设计文档一致

### Phase 6：清理遗留和命名收口

目标：

1. 清理拆分后遗留的旧 router / 重复 helper / 参数噪音。

动作：

1. 处理 `InputRouterV3`
2. 去掉重复 trace helper
3. 确保新模块没有生成新的 1000+ 行文件

验收：

1. 不保留误导性的旧扩展入口
2. 模块命名和职责对齐

---

## 验证策略

### 必跑测试

1. `src/engine/kritaParityInput/__tests__/unifiedSessionRouterV3.test.ts`
2. `src/components/Canvas/__tests__/useUnifiedInputIngress.test.ts`
3. `src/components/Canvas/__tests__/nativeTailGrace.test.ts`
4. `src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`
5. `src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`

### 每阶段额外检查

1. 检查 `usePointerHandlers.ts` 内是否还存在新增的直接 queue write
2. 检查 `native_pump_primary_consume_rate` 没有异常升高
3. 检查关键 trace 口径是否还在

关键 trace：

1. `frontend.ingress.session_teardown`
2. `frontend.ingress.native_tick_consume`
3. `frontend.native_pump.consume`
4. `frontend.pointerup.dom`
5. `frontend.anomaly.native_stroke_tail_drop`
6. `frontend.buffer.seq_rewind_reset`

### 手工验证重点

1. WinTab 低压起笔不丢首 dab
2. proximity leave 不连笔
3. classic shift 直线起笔和收尾压力保持
4. pointerevent 与 native 混合场景不串 session

---

## Task List

1. 输出 `usePointerHandlers.ts` 职责地图，并标记所有 queue write 点。
2. 先实现 `queuedPointSink`，把唯一入队边界收口。
3. 再拆 `pointerSessionLifecycle` 与 `nativeTailController`。
4. 把 `useStrokeProcessor.ts` 对 ingress buffer 的反向控制移走。
5. 再拆 classic shift、eyedropper、native ingress handlers。
6. 末期处理 `InputRouterV3` 和重复 helper。
7. 每一阶段都执行输入链回归测试与 trace 口径检查。

---

## 验收标准

1. `usePointerHandlers.ts` 不再直接写 `pendingPointsRef/inputQueueRef`。
2. `useStrokeProcessor.ts` 不再直接承担 ingress buffer 生命周期控制。
3. `native_pump` 保持 debug-only，不变成默认主消费路径。
4. `InputRouterV3` 不再是可误用的活跃入口。
5. `usePointerHandlers.ts` 最终低于 1600 行，阶段性可接受上限 2000 行。
6. 新增模块单文件不超过 1000 行，超过 500 行就继续考虑二次拆分。
7. 输入链主测试、tail grace 测试、native offset 测试、classic pointerup 测试保持通过。
8. trace 口径不回退，尤其不能丢 `session_teardown / native_tick_consume / native_pump.consume / seq_rewind_reset / pointerup.dom`。

---

## Thought

1. 这次治理的核心不是“把 4326 行拆成几份”，而是把统一入口之后的边界真正钉死。
2. 当前最值得优先治理的不是 classic shift 或 eyedropper，而是 queue sink，因为它决定统一入口是不是名副其实。
3. 从 Krita-like 结构看，你们已经有不错的 brush core；这次拆分应该补的是 orchestration 层的边界，而不是再去改笔刷数学本身。
