# Issue 214 输入会话层重构方案

**日期**：2026-03-10  
**Issue**：`#214`  
**状态**：设计中，待按本方案进入实现  
**置信度**：0.83

> 2026-03-10 补充：已吸收本轮 WinTab raw debug 复盘经验（`docs/postmortem/2026-03-10-wintab-raw-debug-pad-fidelity.md`），本计划新增“debug 证据契约”与对应验收项，避免后续重构再次引入“伪 raw”。

## 1. 直接结论

这次不应继续在现有 WinTab / PointerEvent 输入链上叠补丁。

需要重构的不是 Krita 对齐笔刷链本身，而是 **输入会话层**：

1. `DOM pointer` 负责 UI 命中、会话语义、capture 生命周期。
2. `native sample` 负责高精度 pressure / tilt / timestamp。
3. 两者进入统一入口后，必须由 **单一的会话 owner** 决定：
   - 何时起笔
   - 何时接管后续点
   - 何时收尾
   - 哪些点必须拒收

当前最大问题不是 pressure curve，而是这层 owner 已经分散到多个分支里，导致：

1. 有 native `down`，但 DOM seed 读空。
2. 有整笔 native 点，但没有任何主路径接手。
3. flush 阶段重新走 gate，把整笔当成手势噪音丢掉。
4. `native_pump` 从 debug 兜底逐步演变成事实上的主消费路径之一。

同时，针对“轻压力下画不出线”的用户体感，需要在计划里明确两类故障边界：

1. **会话层丢点（Issue 214 主目标）**：输入点没有进入可消费队列。
2. **渲染层可见性不足（并行观测目标）**：输入点已进入并产出 dab，但因为 sub-pixel 覆盖或 opacity 组合导致近似不可见。

如果不先分层，后续即使 owner 重构完成，也可能把渲染可见性问题误判成输入会话回归。

## 2. 为什么会和 Krita 差这么大

### 2.1 真正对齐到 Krita 的部分

当前项目对齐 Krita 的主要是 **笔刷处理链**：

1. `Builder`
2. `LUT`
3. `Smoother`
4. `Sampler`
5. `Mix`
6. `Sensor`

这部分对应的是“点已经进入绘制链以后如何出 dab”。

### 2.2 没有真正对齐到 Krita 的部分

Krita 的输入主链更接近：

1. `QTabletEvent / Mouse / Touch`
2. `KoPointerEvent`
3. `KisInputManager / KoToolProxy`
4. `Tool action`

关键特征是：

1. **主事件所有权单一**
2. **Qt 合成 mouse 事件会被明确屏蔽**
3. **高频事件压缩策略由输入管理器统一控制**
4. **不会长期并存多条“都可以起笔”的前端分支**

而我们当前实际是：

1. DOM `pointerdown`
2. native buffer read
3. `UnifiedSessionRouterV3`
4. `native_tick`
5. `native_pump`
6. `synthetic_native_up`
7. `duplicate_adopted`

这些分支都在不同程度地参与“这笔是否开始 / 是否结束”的判定，所以手感不可能稳定接近 Krita。

### 2.3 从 Krita / minimal 对照得到的新约束

本轮对照后，需要明确三个事实：

1. Krita Tablet Tester 的核心是“轨迹 + 事件日志分离”，不是用线宽表达 raw 压感。
2. minimal 项目虽然低压容易出线，但包含最小线宽保底，不等于 raw 证据更纯。
3. 我们的设置页 debug 小画板定位应是“证据面板”，优先保证值源可信，不为视觉连续性牺牲 raw 语义。

## 3. 当前结构性问题

基于最新 trace 与代码交叉确认，当前至少有五类结构问题：

### 3.1 seed 绑定窗口与 buffer 读取时序耦合

表现：

1. native `down` 已到 `frontend.recv.native_v3`
2. DOM `pointerdown` 也到了
3. 但 `pointerdown.seed` 读取时 `buffered_native_points=0`
4. 后续整笔进入 `native_down_without_seed`

这说明当前“DOM down 当帧立刻读 buffer”的设计过于依赖调度时机。

### 3.2 无 DOM down 起笔路径没有单独 owner

表现：

1. 某些整笔只有 native 点，没有正常 DOM seed
2. 理论上应由 `native_tick` 起笔
3. 实际代码里 `native_tick` 的 bootstrap 分支被更早的条件挡住
4. 结果整笔既没进 `native_tick` 主消费，也没进 `native_pump`

这说明 fallback 路径不是单独建模出来的 session owner，而是散落在多个条件分支里的“顺手补救”。

### 3.3 flush 语义被污染

当前 `flushNativePointBuffer()` 实际并不只是排空或观察，而是重新走 router + gate。

结果：

1. 处于 lock / gesture / blur 边界时
2. flush 可能把本来应该进入 teardown 的 native 点
3. 直接计为 `gesture_block_drop_count`
4. 整笔被成批丢弃

这和 Krita 的输入管理思想正好相反。  
flush 应该是“隔离 / 丢弃 / 诊断”的辅助动作，不应重新参与主会话判定。

### 3.4 `native_pump` 已经偏离 debug-only 初衷

架构文档要求：

1. `native_pump` 仅作 debug 兜底
2. 默认不参与主消费

但现实上：

1. 它多次负责真正起笔
2. 它还需要处理 pump-only session
3. 它和 DOM duplicate adopt、synthetic up、tick consume 一起决定 stroke 生命周期

这说明当前主链已经失守。

### 3.5 debug 证据契约漂移（新增）

这次排查暴露了一个和会话 owner 并列的重要结构问题：**调试视图的数据契约不够硬**。

典型风险：

1. WinTab raw 缺失时回退 `pressure_0_1`，会把 normalized 值伪装成 raw。
2. synthetic `up` 若沿用上一包 raw 字段，会污染“最后一包 raw”观察。
3. 调试显示若不区分 `raw / normalized / derived`，会让排查结论失真。

这类问题不会直接导致“整笔丢失”，但会显著降低故障定位效率，必须在重构计划中一起约束。

### 3.6 低压不出线缺少分层判因（新增）

当前还缺一个闭环：当用户反馈“轻压没线”时，系统无法快速回答“到底是点没进来，还是点进来了但不可见”。

表现：

1. raw 小画板可见低压轨迹，但主画布局部断线。
2. 现有排查容易把 `native_seed_empty`、`input_without_dabs`、`极低 opacity` 混在一起讨论。

应补齐的判因链路：

1. 输入层：`accepted_points_count`（是否进入会话消费）
2. 画笔层：`dabs_count` 与 `input_without_dabs`
3. 渲染层：`renderable_size` / `renderable_dab_opacity`（是否因可见能量过低而“看起来没线”）

## 4. 重构目标

### 4.1 核心目标

把输入会话层收口成一个**单 owner、可证明、可测试**的模型。

必须满足：

1. 任何一笔只允许一个 owner 负责起笔。
2. 起笔后，后续点只能进入这一笔对应的 active session。
3. teardown 行为在所有结束边界上保持一致。
4. flush 不再参与主消费判定。
5. `native_pump` 回退为 debug-only，默认不再承担正式主消费。

### 4.2 非目标

1. 不重做 Krita parity brush pipeline。
2. 不重做 pressure curve。
3. 不重写 Rust WinTab 后端。
4. 不在本轮引入 native-only 绘制旁路。

### 4.3 debug 证据硬约束（新增）

作为 Issue 214 的并行硬约束，重构后必须保证：

1. WinTab debug raw 仅来自 `raw_pressure/raw_pressure_max`，缺失时显示 `N/A` 或空值，不允许 silent fallback 到 `pressure_0_1`。
2. synthetic 事件（如 synthetic up）默认不得携带 raw pressure 值。
3. 所有调试字段必须标注来源层级：
   1. `raw`：设备包原值
   2. `normalized`：0..1 归一化值
   3. `derived`：仅用于展示/绘制的派生值
4. 调试小画板与下方 live debug 数值都必须遵循同一份字段契约，避免“画板一套、文本一套”。

### 4.4 低压体验分层目标（新增）

对 `pressure_0_1 > 0 且 <= 0.08` 的低压输入包，重构后必须可判定：

1. 是否进入会话 accepted path。
2. 是否产出 dabs。
3. 若 dabs 已产出，是否因渲染可见能量过低导致体感“没线”。

并且：

1. `session_drop` 与 `render_invisible` 必须分开计数。
2. 回归报告中禁止只给一个笼统的“低压失败数”。

## 5. 新架构草案

### 5.1 单一会话 owner

新增一个前端会话协调层，暂定为：

- `InputSessionCoordinator`

职责只有四件事：

1. 接受 DOM 语义事件
2. 接受统一后的 native ingress 事件
3. 维护唯一 active session
4. 产出可进入画笔链的 queued points

它不做：

1. brush 采样
2. dab 发射
3. UI 工具逻辑
4. 原生后端映射计算

### 5.2 会话状态机

建议状态压缩为：

1. `idle`
2. `awaiting_native_seed`
3. `active_dom_seeded`
4. `active_native_seeded`
5. `finishing`

状态转移原则：

1. `idle -> awaiting_native_seed`
   - 仅由可信 DOM `pointerdown` 触发
2. `awaiting_native_seed -> active_dom_seeded`
   - seed 成功绑定
3. `idle -> active_native_seeded`
   - 仅在明确允许的 native-only fallback 策略下发生
4. `active_* -> finishing`
   - 由 `up/cancel/blur/proximity_leave/window_moved` 统一触发
5. `finishing -> idle`
   - 所有尾包处理完成后退出

### 5.3 flush 与 teardown 分离

明确拆成两个动作：

1. `teardownActiveSession(reason)`
   - 负责结束当前笔
   - 关闭 active stroke
   - 决定是否补 synthetic up
2. `discardBufferedNativePoints(reason)`
   - 负责清掉不再属于任何会话的历史点
   - 不再经过 gate 主判定

### 5.4 `native_pump` 退回调试支路

重构后：

1. 默认正式主链只保留 `DOM seed path` 和 `native-only fallback path`
2. `native-only fallback path` 由 session coordinator 显式建模
3. `native_pump` 保留为 debug instrumentation
4. 若保留运行时开关，也必须默认关闭，不参与正常主消费

### 5.5 输入样本分层契约（新增）

在 `InputSessionCoordinator` 落地时，同时冻结输入样本契约：

1. `raw lane`：设备原始字段（如 WinTab `raw_pressure/raw_pressure_max`）。
2. `normalized lane`：统一到 0..1 与标准角度范围后的输入。
3. `session lane`：owner/phase/seed/fallback 等会话元数据。
4. `derived lane`：仅供 debug 视图或可视化辅助，不得回写到 raw lane。

约束：

1. brush 主链消费 `normalized + session`。
2. debug raw 小画板消费 `raw lane`（WinTab），而不是从 brush 主链反推。
3. 任何 lane 间 fallback 都必须显式记录 trace 标签。

### 5.6 会话决策标签最小集合（新增）

`InputSessionCoordinator` 除了输出 queued points，还应输出最小决策标签（用于 trace/测试断言）：

1. `session_owner`：`dom_seeded | native_fallback`
2. `ingress_path`：`pointerdown_seed | native_tick | native_pump_debug`
3. `seed_state`：`seed_bound | seed_empty | seed_rejected`
4. `drop_reason`：仅在拒收时记录（如 `gesture_block | mixed_source | stale_tail`）

约束：

1. 标签用于观测与验收，不得改变 brush 参数计算。
2. `native_pump_debug` 标签仅允许在 debug 模式出现，默认主链不应出现。

## 6. 文件拆分建议

当前 [usePointerHandlers.ts](F:/CodeProjects/PaintBoard/src/components/Canvas/usePointerHandlers.ts) 已超 3000 行，必须拆。

建议拆成：

1. `src/components/Canvas/inputSession/useInputSessionCoordinator.ts`
   - 会话 owner
2. `src/components/Canvas/inputSession/nativeSeedBinding.ts`
   - DOM/native seed 匹配
3. `src/components/Canvas/inputSession/nativeTeardown.ts`
   - `up/cancel/blur/proximity_leave/window_moved` 的统一收尾
4. `src/components/Canvas/inputSession/nativeBufferControl.ts`
   - discard / read / diagnostic wrapper

原 `usePointerHandlers.ts` 仅保留：

1. DOM 事件采集
2. 工具语义入口
3. 调用 coordinator

## 7. 分阶段实施

### Phase 0：冻结当前补丁扩散

目标：

1. 不再新增新的并行起笔分支
2. 不再为 `native_pump` 增加新职责

动作：

1. 先补重构方案文档
2. 仅保留必要 trace
3. 禁止继续沿当前会话逻辑叠补丁
4. 冻结 debug 字段契约（raw/normalized/derived），禁止未标注来源的新调试字段进入设置页

### Phase 1：抽离 session owner

目标：

1. 把“谁负责这笔”从 `usePointerHandlers.ts` 中抽出来

动作：

1. 提炼 active session 数据结构
2. 提炼状态转移
3. 让 DOM down / native ingress / teardown 都只经过 coordinator

验收：

1. 没有 coordinator 之外的代码再直接决定起笔 owner
2. 输入事件 contract 在类型层已可区分 raw lane 与 normalized lane

### Phase 2：重建 seed 与 fallback 契约

目标：

1. DOM seed 失败不再靠时机偶遇
2. native-only fallback 成为显式状态，不再是散落的 if

动作：

1. `awaiting_native_seed` 明确超时与匹配窗口
2. `native-only fallback` 明确触发条件
3. fallback 首点与正常 seed 首点使用同一 queued point contract

验收：

1. `native_seed_empty` 不再等价于“这笔大概率要丢”
2. fallback 起笔有独立测试和独立 trace
3. fallback 不得向 raw lane 回填或伪造 raw 值

### Phase 2.5：低压判因闭环（新增）

目标：

1. 低压异常可在一次 trace 中归因到 `session_drop` 或 `render_invisible`，不再靠主观体感猜测。

动作：

1. 在 ingress consume 链记录低压 accepted 计数（按 `session_owner/ingress_path` 分桶）。
2. 在 `frontend.canvas.dab_emit` 增加低压分桶统计（`dabs_count=0` 与 `dabs_count>0`）。
3. 在可渲染 dab 参数处记录 `renderable_size` 与 `renderable_dab_opacity` 分桶（仅调试统计）。

验收：

1. 任一“轻压没线”样例都能落入且仅落入一个主因分类。
2. `low_pressure_unclassified_count` 为 0。

### Phase 3：统一 teardown 与 discard

目标：

1. 各种结束边界不再各写各的

动作：

1. `pointerup`
2. `pointercancel`
3. `lostpointercapture`
4. `window blur`
5. `window moved`
6. `proximity_leave`

全部接入统一 teardown。

验收：

1. 结束边界共享一套 session reset contract
2. flush 不再产生整笔 `gesture drop`

### Phase 4：缩回 debug 支路

目标：

1. 恢复架构文档里的“单一入口”约束

动作：

1. 默认关闭 `native_pump` 主消费
2. 清理 duplicate adopt 等历史兜底
3. 把剩余特殊逻辑改成显式 state transition 或删除

验收：

1. trace 中 `native_pump_primary_consume_rate` 降到接近 0
2. 正常手测不依赖 pump 才能工作

## 8. 验证计划

### 8.1 自动化

必须新增或重做的测试：

1. DOM `pointerdown` 晚于 native `down`，但 seed 仍能建立
2. 无 DOM down 的 native-only stroke 能显式起笔
3. `up/cancel/blur/proximity_leave/window moved` 后不会串到下一笔
4. flush 仅 discard，不得再把整笔记成 gesture drop
5. 极低压首点在 normal seed / native fallback 两种路径下都能留下首个可消费点
6. WinTab raw 缺失时，debug raw 视图不得回退 `pressure_0_1`
7. synthetic up 事件不得携带 raw pressure
8. debug 小画板与 live raw 数值在同一输入包上保持一致（字段来源一致）
9. 低压首点（`pressure_0_1=0.01~0.08`）在 `dom_seed` 与 `native_fallback` 两路径下均可进入 accepted queue
10. 低压样例中若 `dabs_count=0`，必须触发 `input_without_dabs` 且可关联到具体 session owner
11. 低压样例中若 `dabs_count>0` 且主画布近似不可见，分类应为 `render_invisible` 而非 `session_drop`

### 8.2 trace 门禁

收口后的回归指标建议：

1. `native_down_without_seed`
2. `native_seq_rewind_recovery_fail`
3. `gesture_block_drop_count`
4. `native_pump_primary_consume_rate`
5. `input_without_dabs`
6. `wintab_raw_missing_fallback_count`（目标为 0）
7. `synthetic_event_raw_leak_count`（目标为 0）
8. `low_pressure_session_drop_count`（目标：持续下降，最终稳定接近 0）
9. `low_pressure_input_without_dabs_count`（目标：可解释、可定位，不得无标签增长）
10. `low_pressure_render_invisible_count`（目标：与渲染策略变化一致，避免误记到 session）
11. `low_pressure_unclassified_count`（目标为 0）

### 8.3 人工验证

人工只保留一轮，但每步必须记录“会话是否接收 / 是否出 dab / 是否可见”三项结果：

1. 准备：打开设置页 raw 小画板与主画布同屏，固定笔刷（关闭随机抖动类参数），清空画布与计数器。
2. 轻压起笔（WinTab）：连续 10 笔极低压短线，预期：
   - raw 小画板可见连续轨迹；
   - 主画布每笔至少有可追踪的起笔（允许很细，不允许整笔消失）；
   - 不出现未归类低压失败。
3. 快速连续多笔：保持低压到中压交替，预期：
   - 无明显串笔；
   - `native_down_without_seed` 不持续上升；
   - 不依赖 `native_pump` 才能维持连贯。
4. 抬笔后重新点按：每次抬笔停顿 0.5~1 秒再落笔，预期：
   - session 正常 teardown/restart；
   - 无上一笔尾包串入下一笔。
5. 窗口移动后重新落笔：拖动窗口后立即低压起笔，预期：
   - 不进入长时间 focus isolation 卡死；
   - 首笔可被正常接收。
6. PointerEvent / WinTab 对比：同一手法各做一轮，预期：
   - 两者在“是否起笔成功”层面一致；
   - 差异主要体现在压力细节，不应体现在 owner 丢失。
7. 三视图一致性核对（WinTab 极低压）：对照“主画布体感 / raw 小画板 / live raw ratio”，预期：
   - 若 raw 与 live 一致但主画布弱可见，应归类为 `render_invisible`；
   - 若 raw/live 有值但会话未接收，应归类为 `session_drop`。

## 9. 风险

1. 拆 owner 过程中，短期可能让某些原先靠兜底存活的场景重新暴露。
2. 如果一次性同时改 owner、flush、fallback，审阅成本会偏高。
3. 当前工作区已有多轮补丁，需要避免把无关逻辑一起卷进来。
4. debug raw 约束收紧后，WinTab raw 缺失场景会“看起来更细或不出线”，容易被误判成新回归。

应对：

1. 每个 phase 保持小提交
2. 先建测试，再迁移 owner
3. `native_pump` 不立即删除，先退成 debug-only 再观察
4. 对“raw 缺失”的可见状态统一展示 `N/A` / 计数，不让用户靠猜测判断

## 10. 最终判断

这次确实需要“再做一次重构”，但不是推倒重来。

更准确地说，是：

1. **保留 Krita 对齐 brush pipeline**
2. **重做输入会话层的 owner / teardown / flush 语义**
3. **把当前多入口补丁状态收回到单一主链**

只有这样，WinTab 和 PointerEvent 的差异才可能真正缩小到“采样源差异”，而不是“前端谁来认这笔”的结构差异。
