# 2026-03-03 Issue #165 修复计划：WinTab 窗口外点击后跨窗口连线

Implementation Plan, Task List and Thought in Chinese

## 1. 直接结论

1. Issue #165 的问题在当前实现中是可解释且高概率真实存在的。
2. 风险最高的是 WinTab 路径，不是 PointerEvent 路径。
3. MacNative 不太可能复现同样的“跨窗口”版本问题，但共享前端 seed 逻辑，存在低概率同类 stale 风险。

## 2. 现状诊断（证据）

1. WinTab 后端明确允许失焦时继续接收数据。  
   证据：`src-tauri/src/input/wintab_backend.rs` 中 context 被设置为“窗口失焦也持续收包”的模式，并在轮询中持续 re-enable。
2. 前端 `blur` 时的会话重置条件偏窄。  
   证据：`src/components/Canvas/usePointerHandlers.ts` 的 `resetPointerSessionOnBlur` 在 `activePointerIdRef.current === null` 时直接返回，导致“已无 active pointer 但 native 缓冲仍在积累”的窗口期未被完整清理。
3. `pointerdown` 的 native seed 选择未绑定当前 DOM 落笔语义。  
   证据：`pointerdown.seed` 从统一 ingress 读取后，`resolveNativeStrokePoints` 仅按“最新 stroke_id + down/move”筛选，未校验与当前 DOM `pointerdown` 的时间与空间邻近关系。
4. 坐标 out-of-view 当前仅做诊断，不做阻断。  
   证据：`mapNativeWindowPxToCanvasPoint` 会记录 out-of-view，但仍返回可用于绘制的映射点。

## 3. 是否只有 WinTab 会有这个问题

## 3.1 WinTab（高风险，已命中）

1. WinTab 后端可在失焦状态继续产出 native 点。
2. 这些点可能在回到画布后被 `pointerdown.seed` 读取。
3. 当 seed 未严格绑定当前 DOM 落笔时，存在跨窗口连线风险。

结论：Issue #165 当前应按 WinTab 高优先级修复。

## 3.2 PointerEvent（低风险，基本不会以同样方式发生）

1. PointerEvent 路径不依赖 native 缓冲 seed 启动笔触，主要使用 DOM 事件本身。
2. 应用失焦后，窗口外点击通常不会通过本窗口的 DOM pointer 链路进入画布绘制会话。

结论：PointerEvent 不太会出现同款“窗口外旧点连到窗口内新点”的问题。

## 3.3 MacNative（中低风险，机制不同但应加防线）

1. MacNative 使用 `NSEvent` local monitor（本应用事件域），天然不像 WinTab 那样“失焦继续抓全局输入”。
2. 但前端使用同一套 native seed 归一化路径，若未来出现异常事件时序，理论上仍可能触发 stale seed 类问题。

结论：MacNative 不是本 issue 的主病灶，但建议共用前端防线，避免同类问题迁移。

## 4. 修复目标与非目标

## 4.1 修复目标

1. 应用失焦期间输入不得进入当前绘制会话。
2. 回到画布后的首次落笔必须从当前落点开新笔触，不允许连接窗口外历史点。
3. 不破坏现有 WinTab/MacNative 正常压感、倾斜、低延迟路径。
4. PointerEvent 行为保持不变。

## 4.2 非目标

1. 不在本次任务中重构整条输入架构。
2. 不调整 brush 采样算法与渲染算法。
3. 不引入新的输入后端。

## 5. 方案对比

## 方案 A：仅前端修复（通用）

用途/效果：在 unified ingress 与 `pointerdown.seed` 阶段做失焦隔离和 seed 绑定，快速阻断串线。

优点：
1. 修改集中在前端，回归成本低。
2. 能同时给 WinTab 与 MacNative 加保护。

缺点：
1. WinTab 失焦期间仍会在后端持续产包，噪声与队列压力仍存在。

## 方案 B：仅 WinTab 后端修复（专用）

用途/效果：在 Rust WinTab 轮询层按窗口焦点过滤数据，不让失焦数据进前端。

优点：
1. 直接切断问题源头，符合 issue 语义。

缺点：
1. 只覆盖 WinTab，不覆盖共享前端 seed 风险。
2. 单独后端修复对未来 MacNative/统一链路鲁棒性帮助有限。

## 方案 C：分层修复（推荐）

用途/效果：前端做通用防线，WinTab 后端做源头阻断，双保险收敛问题。

优点：
1. 既解决当前 WinTab 真实问题，也提升跨后端一致性。
2. 即使未来出现异常时序，前端防线仍可兜底。

缺点：
1. 变更面稍大于单点修复，需要补充更多回归测试。

推荐结论：采用方案 C。

## 6. 推荐实施方案（方案 C）

## Phase 1：前端焦点隔离（通用，优先）

1. 在 `usePointerHandlers` 增加“窗口焦点隔离态”，`blur` 时无条件进入隔离态（不依赖 `activePointerId` 是否为空）。
2. `blur` 时执行统一清理动作：
   1. reset unified ingress router；
   2. 结束当前 pointer session（如果存在）；
   3. 清空/推进 native 读游标，丢弃失焦窗口期样本；
   4. 请求收尾当前 stroke（如果有）。
3. 在恢复绘制前，要求出现“可信的画布内 pointerdown”才能退出隔离态。

预期结果：失焦窗口期的 native 样本不会参与下一笔 seed。

## Phase 2：`pointerdown.seed` 与当前 DOM 落笔绑定（通用）

1. 对 native seed 增加时空约束，至少满足：
   1. seed 中的 `down` 与当前 DOM `pointerdown` 在时间上接近（阈值可配置）；
   2. seed 落点与 DOM 落点距离在合理范围内（阈值可配置）。
2. 若 seed 不满足约束，直接拒绝该 seed，不允许把其作为本笔起点。
3. seed 拒绝后采用安全回退：
   1. native 模式下等待下一批合法 native down；
   2. 或按现有策略使用当前 DOM 点启动（按当前架构选择其一）。

预期结果：即使存在 stale native 点，也不能成为新笔起点。

## Phase 3：WinTab 后端焦点守卫（专用）

1. 在 WinTab 轮询线程增加窗口焦点校验（主窗口失焦时不入队接触样本）。
2. 保留必要的状态事件策略（例如是否保留 proximity 需评估），但禁止失焦 contact 进入绘制主链。

预期结果：从源头减少无效样本和跨窗口污染机会。

## 7. 验证计划

## 7.1 自动化测试（新增）

1. `usePointerHandlers`：
   1. `blur` 时即使 `activePointerId` 为空，也会进入隔离并重置 ingress；
   2. `blur -> 窗口外输入 -> 回画布 pointerdown` 不得消费 stale seed；
   3. 合法近邻 seed 仍可正常起笔（避免过度拦截）。
2. `inputUtils`：
   1. seed 时空约束通过/失败两类用例；
   2. 明确拒绝“时间过旧或空间偏差过大”的 down/move 组合。
3. WinTab Rust（如抽成可测函数）：
   1. 失焦守卫逻辑单测。

## 7.2 手动测试步骤（必须）

1. 切换后端为 WinTab，开启追踪：`await window.__tabletInputTraceSet(true)`。
2. 画布内画一小笔并抬笔。
3. 点击应用窗口外任意区域一次。
4. 回到画布内点击一次。
5. 期望：不出现跨窗口直线，起点应在当前点击位置。
6. 再连续重复 10 次，观察是否稳定无串线。
7. 关闭追踪：`await window.__tabletInputTraceSet(false)`，运行 trace 分析脚本确认无异常增长。
8. 在 PointerEvent 与 MacNative（可用环境）重复相同动作，确认无行为回退。

## 8. 回归风险与控制

1. 风险：seed 约束过严导致起笔丢失。  
   控制：阈值可配置，先保守上线并配套 trace 指标监控。
2. 风险：焦点守卫影响某些合法边界操作。  
   控制：仅拦截失焦 contact，保留必要状态迁移并补手测矩阵。
3. 风险：多后端行为出现分叉。  
   控制：统一在前端加通用防线，后端差异只做最小必要补丁。

## 9. Task List

- [x] T1: 在 `usePointerHandlers` 实现 blur 无条件隔离与统一清理。
- [x] T2: 在 `pointerdown.seed` 增加时空绑定校验并加入安全回退。
- [x] T3: 在 WinTab 后端加入失焦 contact 守卫。
- [x] T4: 新增/更新前端单测（blur+stale seed+合法 seed）。
- [x] T5: 如可测，补 WinTab 守卫单测或最小可验证逻辑测试。
- [x] T6: 执行 WinTab/PointerEvent/MacNative 手测矩阵并归档结果（2026-03-03，用户反馈“看上去修复了”）。
- [x] T7: 输出 trace 对比结论并更新 Issue #165（通过 wrap-up 提交链路归档）。

## 10. Thought（中文）

1. 当前问题不是单点 bug，而是“后端采样边界 + 前端会话绑定”组合缺陷。
2. 仅修 WinTab 后端可以止血，但不能消除共享 seed 逻辑的泛化风险。
3. 仅修前端可快速稳定，但会保留 WinTab 失焦产包噪声。
4. 分层修复能在最小代价下同时提升当前问题闭环与未来鲁棒性。

## 11. 执行进度更新（2026-03-03）

1. 已实现前端隔离态与无条件 blur 清理：失焦后统一 reset ingress、flush 样本、结束会话并请求收笔，恢复时仅允许可信 pointerdown 解锁。
2. 已实现 `pointerdown.seed` 时空绑定：为 native seed down 点增加时间/空间邻近约束，不满足即拒绝 seed，避免跨窗口 stale 样本起笔。
3. 已实现 WinTab 失焦 contact 守卫：窗口失焦时丢弃 contact 样本并补 proximity 状态收敛，减少源头污染。
4. 自动化验证通过：
   1. `pnpm -s test -- src/components/Canvas/__tests__/inputUtils.test.ts src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`
   2. `pnpm -s typecheck`
   3. `cargo check --manifest-path src-tauri/Cargo.toml --lib`
   4. `cargo test --manifest-path src-tauri/Cargo.toml test_should_drop_unfocused_contact_sample --lib`
