# 2026-03-11 Issue 214 输入会话重构阶段复盘：会话丢点与“已输入未出 dab”分层收敛

## 结论

本轮用户实录 trace 证明了两件事：

1. 会话层“中段大段丢失”的主因之一，来自 native wait 场景下的会话重置过于激进，会在 `latest_native_seq == read_cursor_seq` 的正常等待窗口误触发 rebase，导致在笔触中段切断。
2. 即使输入已进入前端消费链，也可能在采样阶段出现 `pipeline_dabs_count = 0`，表现为“程序收到了输入，但画布没落笔”。

因此本轮不是单点修复，而是分两层收敛：

1. 先收敛输入会话边界（减少误切断、减少跨笔尾包污染）。
2. 再补“有压感但 pipeline 暂时不产 dab”的最小可见性兜底。

---

## 现象

用户在 2026-03-10 ~ 2026-03-11（Asia/Shanghai）连续反馈：

1. 原有回归修复后，断笔有所改善但仍有中段缺失。
2. 低压段更容易触发“输入到了但画不出来”。
3. 打开新开关后体感有改善，需要 trace 证据确认是否真实生效。

---

## 根因分层

### 1) 会话层（Stage A）

1. `pointermove` 在 native stream 正常等待下一包时，`latest_native_seq == read_cursor_seq` 可能被误判为空转异常。
2. 异常路径触发 rebase teardown，会把正在进行中的会话拆断。
3. proximity leave 之后的 native tail（move/up）可能污染下一笔 seed。

### 2) 采样/发射层（Stage B）

1. 已进入消费链的输入，在某些 pressure/spacing/timing 组合下会出现 `pipeline_dabs_count = 0`。
2. 这类点如果没有恢复策略，会形成“已输入但未出 dab”的体感断段。
3. 该现象不等价于会话丢点，需要独立计数与独立恢复。

---

## 本轮修复

### 1) 会话层稳定化

涉及：

1. `src/components/Canvas/usePointerHandlers.ts`
2. `src/components/Canvas/useUnifiedInputIngress.ts`
3. `src/engine/kritaParityInput/unifiedSessionRouterV3.ts`

要点：

1. 引入 native wait streak + cooldown，避免在合法等待窗口立刻 rebase。
2. 仅在连续 `native_empty` 且满足阈值时执行 rebase 恢复，减少误切断。
3. 新增 stale-tail isolation：proximity leave 或相关 teardown 后，丢弃 pre-down native tail，直到下一次真实 `down` 解锁。

### 2) “有压感必出 dab”开关落地

涉及：

1. `src/stores/settings.ts`
2. `src/components/SettingsPanel/index.tsx`
3. `src/components/Canvas/index.tsx`
4. `src/components/Canvas/useBrushRenderer.ts`

要点：

1. 删除旧参数 `lowPressureAdaptiveSmoothingEnabled`（不读取、不生效、不显示）。
2. 新增 `pressureInputGuaranteesDab` 开关。
3. 开关开启时：当 `pipeline_dabs_count = 0` 且 `pressure > 0`（down/move）时注入 1 个 dab。
4. 注入 dab 仍进入原笔刷参数链（size/flow/opacity/transfer/shape 等继续生效），不是 raw bypass。

---

## 验证

自动化（已通过）：

1. `pnpm -s typecheck`
2. `pnpm exec vitest run src/stores/__tests__/settings.test.ts src/components/Canvas/__tests__/useBrushRendererOpacity.test.ts src/components/Canvas/__tests__/useBrushRenderer.strokeEnd.test.ts`
3. `pnpm exec vitest run src/engine/kritaParityInput/__tests__/unifiedSessionRouterV3.test.ts src/components/Canvas/__tests__/useUnifiedInputIngress.test.ts src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`

trace 侧证据（2026-03-11 新录制）：

1. 针对 `pipeline_dabs_count = 0 && pressure > 0` 的事件，`pressure_input_guarantees_dab_injected = true`。
2. 同批事件 `dabs_count > 0`，说明兜底分支确实在生产 dab。

---

## 经验

1. “输入到了但没画出来”不能只按会话层排查，必须把 Stage A（会话）和 Stage B（dab 发射）分账。
2. recovery 开关上线后，trace 分析脚本必须同步更新 recovery 口径，否则会出现“功能生效但报表显示 unrecovered”的误导。
3. 输入链修复优先遵循最小破坏原则：先修 owner 与边界，再补可观测兜底，不在同轮引入 smoothing 路径变更。

---

## 后续动作

1. 同步更新 trace analyzer 的 recovery 聚合口径，纳入 `recovered_by_pressure_input_guarantees_dab`。
2. 持续观察 `stageA_residual_count` 与 `stageB_unrecovered_input_without_dabs` 的分布，避免两类问题互相掩盖。
3. 如需进一步提升低压体感，优先基于 trace 分层指标推进，不把“视觉可见性调参”与“会话完整性修复”混在同一变更里。
