# 2026-03-11 WinTab Tail Grace 复盘：不是 hold 太短，而是 native_tick 没把证据喂给 hold

## 结论

这轮问题后半段的关键误区是：我们一开始把注意力放在 `tail grace` 判定阈值本身，怀疑是窗口太短或条件太严；但新的用户 trace 证明，真正的问题更前面。

最终根因是：

1. `dom pointerup / proximity_leave` 的 `tail grace` 依赖“最近一次 native consume / 最近一次正压 / 最近一次位移”这组三元证据。
2. `pointerup` 消费路径和 `native_pump` 路径都在更新这组证据。
3. 但 `native_tick` 主消费路径虽然已经在持续消费真实 WinTab 点并输出 `frontend.ingress.native_tick_consume`，却没有同步更新 `nativeTailEvidenceRef`。
4. 结果是：trace 里明明还能看到连续低压移动，`session_teardown` 上却经常出现 `tail_grace_last_native_consume_* = null`，导致 `tail grace` 根本没有机会命中。

所以这不是“hold 不够强”，而是“hold 看不见真实连续输入”。

---

## 现象

用户在 2026-03-11（Asia/Shanghai）反馈：

1. 主观体感已经比前几轮好很多。
2. 但仍然像“一长笔被拆成多段”，而不是稳定连续的一笔。
3. 新录 trace 后，肉眼和日志的感受不一致，需要重新按链路证据排查。

---

## trace 证据

新 trace 的关键特征不是连笔，而是重复切段：

1. 单条主观连续长笔在 trace 中仍被拆成多个 `stroke_id`，例如 `74..82`。
2. 每段之间都能看到真实的：
   - `frontend.pointerup.dom`
   - `frontend.ingress.session_teardown`
   - `frontend.recv.proximity_leave`
   - 下一段 `frontend.native_tick.stroke_start`
3. 说明问题仍然是“过早结束会话”，不是“把两笔错误合并成一笔”。

更关键的诊断信号是：

1. `frontend.ingress.session_teardown` 上，`tail_grace_last_native_consume_phase`、`tail_grace_last_positive_pressure_*`、`tail_grace_last_movement_*` 在多段样本里都是 `null`。
2. 但同一时间窗内，trace 又连续存在 `frontend.ingress.native_tick_consume`。
3. 这说明 `tail grace` 缺的不是输入，而是“最近输入证据没有写进它依赖的状态”。

---

## 根因

涉及文件：

1. `src/components/Canvas/usePointerHandlers.ts`
2. `src/components/Canvas/inputSession/nativeTailGrace.ts`

问题边界：

1. `nativeTailEvidenceRef` 是 `tail grace` 的唯一近因证据源。
2. 该证据源原本只在部分路径更新：
   - pointer move/native consume
   - pointer up/native consume
   - native pump consume
3. `useTabletStore.subscribe(...)` 里的 `native_tick` 主消费分支虽然已经在做：
   - `finalizeQueuedPoint`
   - 入队 `pendingPointsRef/inputQueueRef`
   - 打 `frontend.ingress.native_tick_consume`
4. 但没有同步调用 `noteAcceptedNativeEvidence(...)`。

因此：

1. UI 和画布能继续看到 native 点。
2. 但 `tail grace` 看不到这些点，只能基于空证据直接 teardown。

---

## 修复

### 1. 补齐 `native_tick` 主路径的 tail evidence 更新

文件：`src/components/Canvas/usePointerHandlers.ts`

在 `frontend.ingress.native_tick_consume` 对应分支补上：

1. `noteAcceptedNativeEvidence(...)`
2. `maybeCancelPendingNativeTailGraceFromNativeEvidence(...)`

这样 `pointerup` 和 `proximity_leave` 在判断是否应该短暂 hold 时，终于能拿到最近一批 `native_tick` 输入的真实证据。

### 2. 顺手做一次小范围 simplifier

同文件中新增：

1. `recordAcceptedNativeTailEvidence(...)`

它把“记录证据 + 尝试取消 pending tail grace”这对固定组合收拢成一个 helper，替代多个分支里重复的同构代码，减少以后再漏接一条消费路径的概率。

### 3. 回归测试补齐

文件：`src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`

新增测试场景：

1. `pointerdown` seed 为空。
2. 后续只通过 `native_tick` 推进 `down -> move`。
3. 此时 `dom pointerup` 仍应命中短窗口 tail grace，而不是立刻 `finishCurrentStroke()`。

这条测试直接卡住了本次修复的真实缺口。

---

## 验证

已通过：

1. `pnpm typecheck`
2. `pnpm test`
3. `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json`

结果：

1. `typecheck` 通过。
2. 全量测试通过。
3. verification 返回 `status: success`。

---

## 经验

1. `trace` 里“看到 consume”不等于“tail grace 能看到 consume”。控制逻辑依赖的状态源必须单独核对，不能只看表面 scope。
2. 当 `session_teardown` 的诊断字段大量为 `null` 时，优先怀疑“证据采集链路断了”，而不是直接怀疑“判定阈值不对”。
3. 对输入链这种多入口系统，所有主消费路径都必须接入同一套 evidence bookkeeping；只在一两条路径上补 trace 字段，很容易造成假阴性。
4. `code simplifier` 在这种场景里最有价值的，不是缩短代码，而是把“必须成对出现的行为”抽成 helper，减少下次再漏接支路。

---

## 后续建议

1. 后续再录一次“单笔蛇形长划、尾部轻压不断笔” trace，重点观察中途是否还会出现新的 `pointerup.complete + 新 stroke_id` 切段。
2. 如果仍有残余切段，下一步优先排查 `frontend.pointerdown.duplicate_adopted` 与真实 native stroke start 的时序关系，而不是再次调宽 tail grace 窗口。
3. 保持当前原则：优先修证据链和会话边界，不把问题重新推回 brush renderer。
