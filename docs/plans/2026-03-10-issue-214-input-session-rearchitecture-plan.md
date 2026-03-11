# Issue 214 输入会话层重构方案

**日期**：2026-03-10  
**Issue**：`#214`  
**状态**：实施中（已完成主线落地与首轮 trace 验证，仍有收尾项）  
**置信度**：0.89

krita源码参考 F:\CodeProjects\krita

> 2026-03-10 补充：已吸收本轮 WinTab raw debug 复盘经验（`docs/postmortem/2026-03-10-wintab-raw-debug-pad-fidelity.md`），本计划新增“debug 证据契约”与对应验收项，避免后续重构再次引入“伪 raw”。
> 2026-03-10 21:47（Asia/Shanghai）补充：已完成一轮按本计划的实现与用户实录 trace 验证；本次实施结论、经验与后续待办见 §11-§14。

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

同时明确本 Issue 的硬边界：

1. **禁止修改任何轨迹 smoothing / 几何平滑逻辑**。
2. 包括但不限于：
   - `tool smoothing`
   - `Bezier` 轨迹平滑
   - `weighted / stabilizer / pixel perfect`
   - 任何改变笔迹路径形状的插值或平滑策略
3. 本 Issue 只允许修改：
   - 输入会话 owner / seed / gate / teardown / discard
   - 原生输入消费时序与标签透传
   - 低压输入进入画笔链后的“是否出 dab / 是否可见”判因闭环
4. 若后续需要做 smoothing，对应另开 issue，不并入本计划。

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

本计划对这部分的态度是：

1. 保留现状，不在 Issue 214 内改动其轨迹行为。
2. 若需要借鉴 Krita，也仅借鉴输入管理与事件所有权，不借鉴 smoothing 策略本身。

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
5. 不修改任何轨迹 smoothing / 几何平滑实现。
6. 不调整 `tool_smoothing_mode`、Bezier 重采样、weighted smoothing、stabilizer 等路径。
7. 不通过改变笔迹路径形状来“间接改善低压体感”。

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

### 实施总约束（新增）

在全部 Phase 中统一执行以下边界：

1. 允许修复“输入没进来 / 输入进来了但没出 dab / 已出 dab 但不可见”的链路问题。
2. 禁止把问题转嫁为轨迹 smoothing 改动。
3. 禁止为了降低 `input_without_dabs` 去修改路径平滑、曲线重建、Bezier 采样密度等会改变笔迹几何形状的逻辑。
4. 任何改善都必须能归因到：
   - 会话 owner 收口
   - native/dom seed 时序修正
   - teardown/discard 收口
   - 低压可见能量或首段 dab 生成策略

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
4. 若需要改善体感，只允许修改“低压输入是否进入队列 / 是否生成首个 dab / 首个 dab 是否达到最小可见能量”，不得改轨迹 smoothing。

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
12. 本 Issue 相关改动不得改变既有轨迹 smoothing 测试基线；若出现轨迹形状变化，视为越界修改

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
4. **明确禁止把轨迹 smoothing 当成 Issue 214 的修复手段**

只有这样，WinTab 和 PointerEvent 的差异才可能真正缩小到“采样源差异”，而不是“前端谁来认这笔”的结构差异。

## 11. 2026-03-10 实施进度快照（代码已落地）

### 11.1 已完成项（对照分阶段计划）

#### Phase 1：抽离 session owner（已完成主线）

1. 已新增会话标签与协调层：
   - `src/components/Canvas/inputSession/types.ts`
   - `src/components/Canvas/inputSession/useInputSessionCoordinator.ts`
2. queued point 统一携带 `sessionOwner / ingressPath / seedState`。
3. 低压 accepted / session_drop 计数接入 coordinator，避免各处分散统计。

#### Phase 2：seed 与 fallback 契约（已完成主线）

1. `pointerdown` seed 绑定失败时不再直接空起笔，进入 `await_native_seed` 等待 `native_tick` 接管。
2. `native_tick` 在非 drawing 状态允许显式 bootstrap 起笔（而非被早期条件挡掉）。
3. `seed_empty` 与 `seed_rejected` 已分开记录。

#### Phase 2.5：低压判因闭环（已完成第一轮可用版）

1. 低压 accepted 计数按 `session_owner / ingress_path` 分桶。
2. `frontend.low_pressure.dab_classification` 已输出：
   - `input_without_dabs`
   - `render_invisible`
   - `render_visible`
3. 新增低压首点可见性修复：
   - 当低压首段 `pipeline dabs=0` 时，注入 starter dab；
   - 对首个低压 dab 应用最小可见能量下限，避免整笔“起点全无”。

#### Phase 3：统一 teardown 与 discard（已完成主线）

1. `flush` 语义已拆分为 `discard`（不再重新走 gate）。
2. `pointerup / pointercancel / lostpointercapture / blur / window_moved` 已统一走 teardown contract（带 stage）。
3. `focus isolation` 改为先 teardown 再 reset/discard，避免“状态残留 + 假空队列”。

#### Phase 4：缩回 debug 支路（已完成主线）

1. `native_pump` 默认仅 debug 开关开启时可消费，不作为默认主链。
2. 新增 `native_pump_primary_consume_rate` 实时计数，门禁可观测。

### 11.2 本轮新增模块拆分（已落地）

1. `src/components/Canvas/inputSession/nativeSeedBinding.ts`
2. `src/components/Canvas/inputSession/nativeBufferControl.ts`
3. `src/components/Canvas/inputSession/nativeTeardown.ts`

### 11.3 自动化验证结果（2026-03-10）

1. `pnpm -s typecheck`：通过
2. 定向回归（输入会话 + 低压路径）：
   - `useBrushRendererOpacity.test.ts`
   - `usePointerHandlers.classicNativePointerUp.test.ts`
   - `usePointerHandlers.nativeOffset.test.ts`
   - `usePointerHandlers.test.ts`
   - `useUnifiedInputIngress.test.ts`
   - `stores/tablet.test.ts`
3. 最新结果：`62 passed / 0 failed`

## 12. 2026-03-10 用户实录 Trace 验证（21:47:22 ~ 21:47:39）

### 12.1 样本信息

1. 文件：`C:\Users\LiuYang\AppData\Roaming\com.sutu\debug\tablet-input-trace.ndjson`
2. 事件总数：`13862`
3. 解析错误：`0`

### 12.2 关键指标读数

1. `low_pressure_accepted_events = 814`
2. `low_pressure_session_drop_events = 0`
3. `low_pressure_dab_classification_events = 814`
4. 分类分布：
   - `input_without_dabs = 36`
   - `render_invisible = 0`
   - `render_visible = 778`
   - `low_pressure_unclassified_max = 0`
5. `native_pump_primary_consume_rate_latest = 0`
6. `native_tick_consume_count_latest = 1582`
7. `native_pump_consume_count_latest = 0`
8. `pointerdown_await_native_seed_events = 2`
9. `pointerdown_native_seed_empty_events = 2`
10. `await_native_seed -> native_tick.stroke_start(<=250ms)` 匹配：`2/2`
11. `native_down_without_seed_events = 24`
12. `seq_rewind_recovery_fail_events = 14`

### 12.3 本轮 trace 结论

1. 用户“有改善”有证据支撑：低压会话层 drop 已降到 0。
2. 当前主因已从 `session_drop` 转向“少量 accepted 低压样本仍 `input_without_dabs`”。
3. 当前样本中 `render_invisible=0`，说明主要不是“渲染太淡不可见”。
4. 正常链路已不依赖 `native_pump`，主消费回到 `native_tick`。
5. fallback 接管链路有效（`seed_empty` 场景可接上起笔）。

### 12.4 新发现问题（本轮新增）

1. `low_pressure.dab_classification` 中仍有 `42` 条缺失 `session_owner/ingress_path` 标签。
2. 这 `42` 条主要来自 `wintab`（phase 多为 `down/move`），表明仍存在“非主会话队列路径”未透传 session lane 元数据。

## 13. 本轮经验沉淀（防止下轮回归）

1. 先分层再调参：先回答“会话没收进来”还是“已收进来但不可见”，再动 pressure/opacity。
2. `seed_empty` 必须显式等待 fallback 接管，不能继续“空起笔 + 祈祷 move 补救”。
3. 低压体验修复需要行为保障（starter dab），只加分类日志不会改善体感。
4. `native_pump` 是否回归 debug-only，必须用计数证明，不能靠代码阅读主观判断。
5. debug 契约必须“同源字段 + 禁止伪 raw”，否则排查会被假数据污染。
6. teardown reason 必须统一并可追踪（`pointerup/cancel/lostcapture/blur/moved`），否则跨边界回归难复现。
7. trace 标签完整性本身就是质量项：缺 owner 标签会直接削弱定位效率。

## 14. 后续必做任务（按优先级，未完成前不宣称完全收口）

### P0：补齐低压分类的 session lane 标签完整性

目标：
1. `frontend.low_pressure.dab_classification` 事件 100% 带 `session_owner/ingress_path/seed_state`。

动作：
1. 排查并补齐非主队列调用路径（如 buildup/replay/finalize）的 input meta 透传。
2. 对缺失标签路径补测试断言，禁止回退为 `null`。

验收：
1. `low_pressure_classification_missing_owner_count = 0`。

### P0：继续压低 `low_pressure_input_without_dabs`

目标：
1. 在保持笔刷语义不偏离的前提下，持续降低低压 accepted 后的 `input_without_dabs`。

动作：
1. 对 `input_without_dabs` 按阶段细分根因（首点/中段/尾段、队列进入、dab 发射、可见能量），但不进入轨迹 smoothing 范畴。
2. 在“非首点低压 move”场景补最小可消费策略（不引入新旁路、不改变轨迹几何形状）。

验收：
1. 同类型 10~20 秒手测 trace 中，`input_without_dabs / low_pressure_accepted` 比率持续下降；
2. 分类仍保持 `low_pressure_unclassified_count = 0`。

### P0：削减 `native_down_without_seed` 与 `seq_rewind_recovery_fail`

目标：
1. 降低 owner 层噪声，减少 fallback 过度依赖。

动作：
1. 基于现有 trace 增补“seed 窗口 + seq rewind”专项回归样例。
2. 对异常 burst 场景优化 read cursor 与 epoch reset 触发条件。

验收：
1. `native_down_without_seed`、`seq_rewind_recovery_fail` 在同口径 trace 下明显下降且可解释。

### P1：补齐 `proximity_leave` 的前端 teardown reason 显式化

目标：
1. `proximity_leave` 不仅有 synthetic up，还能在前端 teardown stage 中显式归因。

动作：
1. 在 session teardown trace 中增加 `proximity_leave.*` 结尾原因透传。
2. 补 `proximity_leave -> teardown` 回归测试。

验收：
1. 不再只能通过“间接 synthetic up”推断 proximity 结束。

### P1：沉淀 trace 自动分析脚本

目标：
1. 把本轮手工统计固化为可复用脚本，减少人工误判。

动作：
1. 增加本地分析脚本（输入 ndjson，输出关键门禁指标与分类占比）。
2. 输出包含“session_drop vs render_invisible vs input_without_dabs”的单次结论。

验收：
1. 用户每次录制后可在 1 条命令内得到标准化诊断摘要。

### P1：补充越界保护说明

目标：
1. 防止后续实现把 Issue 214 再次扩散到 smoothing 范围。

动作：
1. 在相关实现 PR / 提交说明中强制标注“未修改 smoothing”。
2. 若出现轨迹形状变化，必须单独建新 issue，不得并入本计划继续推进。

验收：
1. 后续跟进记录中，对“输入会话修复”和“轨迹平滑优化”两类工作不再混写。

## 15. 2026-03-10 收尾实施记录（22:47 Asia/Shanghai）

### 15.1 本轮已完成

1. P0：补齐低压分类 session lane 标签完整性  
   - 修复 `useStrokeProcessor` 在 `replay / consume_tail / buildup` 路径丢失 `sessionOwner/ingressPath/seedState` 的问题。  
   - 结果：低压分类相关调用链可持续透传 lane meta，不再依赖默认空值。
2. P0：继续压低 `low_pressure_input_without_dabs`  
   - 在 `useBrushRenderer` 增加“非首点低压 move + pipeline 无 dab”时的 continuation dab 最小可消费策略（含最小位移阈值，避免静止噪声补点）。  
   - 结果：低压已 accepted 的样本可在不改 smoothing 的前提下进一步降低 `input_without_dabs`。
3. P0：削减 `native_down_without_seed` 与 `seq_rewind_recovery_fail` 噪声  
   - 在 `UnifiedSessionRouterV3` 增加 recoverable pre-down tail 裁剪：同批次后续存在 `down` 时，前置 move/up 作为尾包噪声处理，不再记入 `native_down_without_seed`。  
   - epoch rebase 时仅在“确实不可恢复（无 down）”场景计入 `seq_rewind_recovery_fail`。
4. P1：补齐 `proximity_leave` 前端 teardown reason 显式化  
   - 在 `native_tick/native_pump` 的 `phase=up` teardown stage 增加 `*.proximity_leave.pointerup` 分支标识，便于 trace 直接归因。
5. P1：沉淀 trace 自动分析脚本  
   - 扩展 `scripts/debug/analyze-tablet-trace.mjs`，新增低压摘要：  
     - `low_pressure_accepted/session_drop/classification`  
     - `input_without_dabs/render_invisible/render_visible/unclassified`  
     - `low_pressure_classification_missing_owner_count`  
     - 对 accepted 分母的比率输出。

### 15.2 自动化验证

1. `pnpm -s typecheck`：通过  
2. `pnpm -s vitest run` 定向回归：  
   - `src/engine/kritaParityInput/__tests__/unifiedSessionRouterV3.test.ts`  
   - `src/components/Canvas/__tests__/useUnifiedInputIngress.test.ts`  
   - `src/components/Canvas/__tests__/useBrushRendererOpacity.test.ts`  
   - `src/components/Canvas/__tests__/useStrokeProcessor.historyWiring.test.ts`  
   - `src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`  
   - `src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`  
   - `src/components/Canvas/__tests__/usePointerHandlers.test.ts`  
   - `src/stores/__tests__/tablet.test.ts`  
   - 结果：`71 passed / 0 failed`

### 15.3 越界保护复核

1. 本轮未修改任何 smoothing/轨迹几何路径（`tool smoothing / Bezier / weighted / stabilizer` 均未触碰）。  
2. 所有体验改善均来自：  
   - session lane 元数据透传修复  
   - low-pressure 最小可消费策略  
   - ingress pre-down tail 噪声收口  
   - teardown reason 显式化与 trace 诊断增强。

## 16. 2026-03-10 新 Trace 判因与下一轮修复计划（23:34 Asia/Shanghai）

### 16.1 新样本结论（用户反馈“长距离也会丢”）

样本：`C:\Users\LiuYang\AppData\Roaming\com.sutu\debug\tablet-input-trace.ndjson`（`LastWriteTime=2026-03-10 23:34:27`）。

关键读数：

1. `low_pressure_accepted_events = 861`
2. `low_pressure_session_drop_events = 0`
3. `low_pressure_input_without_dabs = 2`（按 low-pressure 分类口径，`0.232%`）
4. `frontend.anomaly.input_without_dabs = 28`（其中 `16` 条最终 `dabs_count=0` 未恢复）
5. `frontend.anomaly.native_missing_with_pointer = 8`
6. `frontend.anomaly.native_down_without_seed = 37`
7. `frontend.anomaly.native_seq_rewind_recovery_fail = 25`
8. `frontend.recv.proximity_leave = 29`，`frontend.recv.synthetic_native_up = 13`
9. `frontend.ingress.drop_gesture = 12`
10. `native_pump_primary_consume_rate = 0`（主链仍未回退到 pump）

直接判断：

1. “低压防抖过严”不是唯一主因；它仅解释小部分低压样本。
2. 当前至少存在两类问题：
   1. **阶段A（consume 前）**：`recv_native` 已到，但在 `proximity/synthetic_up/gate` 边界出现 `native_missing_with_pointer` 与 `drop_before_consume`。
   2. **阶段B（consume 后）**：`native_fallback + native_tick + move` 已进入消费，但 `pipeline_dabs=0`，且一部分样本位移并非微抖动（单步约 `1~2.24px`，局部空洞可达 `3.6~5.1px`）。

### 16.2 失效阶段定位（回答“他是在什么阶段出的问题”）

本轮结论：问题主要出在以下两个阶段，而不是 brush smoothing 阶段：

1. **输入会话阶段（Ingress Consume 前）**
   - 症状：`native_missing_with_pointer`、`drop_before_consume`、`native_down_without_seed` 与 `seq_rewind_recovery_fail` 在 `proximity_leave/enter` 高频切换窗口聚集。
   - 影响：会出现整段甚至整笔“原生事件到了但没进入正式消费”。
2. **点到 Dab 发射阶段（Consume 后、Render 前）**
   - 症状：`frontend.anomaly.input_without_dabs` 中存在 `dabs_count=0` 未恢复，且不限于极低压微位移。
   - 影响：用户体感为“中低压连续移动时局部断线/空洞”，并非纯可见能量过低。

### 16.3 下一轮修复计划（遵守 Krita 对齐与本计划边界）

#### P0-A：修复 `proximity/synthetic_up` 边界的 consume 前丢失

目标：

1. 降低 `native_missing_with_pointer`。
2. 降低 `native_down_without_seed` 与 `seq_rewind_recovery_fail` 在 proximity 边界窗口的异常堆积。

动作：

1. 在 ingress/router 层引入“`proximity_leave` 后短窗口隔离规则”：
   - 将 synthetic up 及其尾随少量 pre-down move 标记为 `stale_tail` 并快速丢弃；
   - 仅允许新的明确 `down` 重新建会话。
2. 对 `pointermove` 侧 `native_wait` 路径增加“连续缺包熔断 + 快速重置 read cursor”策略：
   - 缺包 streak 到阈值后主动触发一次受控 teardown/rebase（不通过 pump 主消费）。
3. 增补专项测试：
   - `proximity_leave -> synthetic_up -> new_down` 不串笔且可立即重启；
   - proximity 高频切换场景下，`drop_before_consume` 不再成段增加。

验收：

1. 同口径 trace 中 `native_missing_with_pointer` 显著下降（目标接近 0）。
2. `native_down_without_seed`、`seq_rewind_recovery_fail` 较本样本明显回落并可解释。
3. `native_pump_primary_consume_rate` 继续保持 0。

#### P0-B：修复 `native_fallback move` 的非低压 `input_without_dabs`

目标：

1. 减少 `frontend.anomaly.input_without_dabs` 的未恢复样本（尤其 pressure `0.08~0.2` 区间）。
2. 保持轨迹几何与 smoothing 基线不变。

动作：

1. 在 `pipeline_dabs=0 && phase=move` 路径引入“最小可消费 dab”判定分层：
   - 低压（`<=0.08`）沿用现有 continuation 逻辑；
   - 中低压（`0.08~0.2`）增加 fallback-special 的最小发射保障（仅在 `native_fallback` 路径触发）。
2. 发射保障使用“输入点原位 dab + 最小可见能量阈值”：
   - 不修改 spacing 采样器内部 smoothing；
   - 不更改轨迹点位置、曲线重建与插值路径。
3. 增补测试：
   - `native_fallback + move + pressure 0.1~0.15 + pipeline_dabs=0` 时应至少产出 1 个 dab；
   - 对 pointerevent/dom_seeded 既有基线无回归。

验收：

1. `frontend.anomaly.input_without_dabs` 未恢复样本显著下降。
2. `low_pressure_unclassified_count = 0` 保持不变。
3. 轨迹形状基线测试无变化（若变化，视为越界，停止并回退方案）。

#### P1：观测与诊断增强

目标：

1. 让“长距离丢失”可直接归因到阶段A或阶段B，减少人工二次分析成本。

动作：

1. 在 `analyze-tablet-trace.mjs` 增加 `input_without_dabs` 的恢复分桶：
   - `recovered_by_starter / recovered_by_continuation / unrecovered`。
2. 输出 `unrecovered` 样本的位移统计（单步 delta 与段落 gap）以及 `session_owner/ingress_path` 分布。

验收：

1. 一条命令可输出“会话丢失 vs 发射缺口”的分层结论。

### 16.4 越界保护（再次确认）

1. 下一轮严格禁止修改：
   - `tool smoothing`
   - Bezier / weighted / stabilizer / pixel-perfect 等轨迹几何逻辑
   - 任何会改变路径形状的插值策略
2. 下一轮只允许修改：
   - ingress/session owner/reset/discard/synthetic 边界
   - `pipeline_dabs=0` 时的最小发射保障与可见能量保障
   - trace/diagnostic 标签与分析脚本

## 17. 2026-03-10 计划复核与优化收敛（补充）
### 17.1 剩余工作复核（基于当前代码与最新 trace）
结论来自 `scripts/debug/analyze-tablet-trace.mjs` 同口径输出：
1. 已基本收口：`low_pressure_session_drop_events=0`、`low_pressure_classification_missing_owner_count=0`、`low_pressure_unclassified_count=0`、`native_pump_primary_consume_rate=0`。
2. 仍阻塞收口：`native_missing_with_pointer=8`、`native_down_without_seed=37`、`native_seq_rewind_recovery_fail=25`、`input_without_dabs=28`（低压仅 `2`，说明还有非低压发射缺口）、`native_empty_with_contact_rate=0.875%`（高于门禁 `<=0.500%`）。
3. “长距离也会丢”与阶段A（consume 前）+ 阶段B（consume 后发射前）双残留一致，不是单一 low-pressure 阈值问题。
### 17.2 结论：原计划能不能解决问题
1. 方向正确：问题已拆到会话边界与点到 dab 发射层，且保持不改 smoothing。
2. 当前不足：缺少“阶段A/阶段B各自闭环门禁 + 连续样本通过条件”，仍可能出现“计数下降但体感不稳”。
3. 优化重点：不改总方向，只重排执行顺序与门禁定义。
### 17.3 优化后的执行顺序（替代 16.3 的推进节奏）
#### P0-0：先补诊断分层（半天）
1. 在 `analyze-tablet-trace.mjs` 增加 `input_without_dabs` 分桶：`pressure_band`（`(0,0.08]`、`(0.08,0.2]`、`(0.2,+inf)`）、`session_owner/ingress_path`、`recovered_by_starter/continuation/unrecovered`。
2. 增加 `drop_before_consume` 与 `native_missing_with_pointer` 的 proximity 邻域关联统计。
3. 验收：单次命令直接回答“主因在阶段A还是阶段B”，且无未归类 `input_without_dabs`。
#### P0-1：阶段A先收口（consume 前）
1. ingress/router 落地 `proximity_leave` 后短窗口隔离：synthetic up + 尾随 pre-down move 标记 `stale_tail`，仅新 `down` 可重启会话。
2. `pointermove.native_wait` 缺包 streak 达阈值后，执行受控 teardown + cursor/rebase 快速复位（不走 pump 主消费）。
3. 增加 proximity 邻域测试，分离“正常噪声”与“边界失配”。
4. 验收：`native_missing_with_pointer` 接近 0；`native_down_without_seed/seq_rewind_recovery_fail` 明显下降；`native_pump_primary_consume_rate` 维持 0。
#### P0-2：阶段B再收口（consume 后发射缺口）
1. 在 `pipeline_dabs=0 && phase=move` 增加按压力区间最小发射保障：`<=0.08` 继续沿用现逻辑，`0.08~0.2` 仅对 `native_fallback` 增强。
2. 仅允许“原位最小可见 dab”，禁止修改 spacing/smoothing/轨迹几何。
3. 增补测试：`native_fallback + move + pressure 0.1~0.15 + pipeline_dabs=0` 至少发射 1 dab；`dom_seeded/pointerevent` 无回归。
4. 验收：`input_without_dabs` 未恢复样本持续下降，`low_pressure_unclassified_count=0`，轨迹基线不变。
#### P1：收口门禁与关闭条件
1. 连续 3 次同口径 trace 同时满足：`native_empty_with_contact_rate<=0.500%`、`native_missing_with_pointer` 接近 0 且不成段、`low_pressure_session_drop_events=0`、`low_pressure_classification_missing_owner_count=0`、`input_without_dabs_rate` 无 pressure band 偏斜、`native_pump_primary_consume_rate=0`。
2. 仅保留 1 轮人工手测确认手感。
### 17.4 实施切片建议（减少回归风险）
1. PR-1：只改诊断与 analyzer 输出（不改行为）。
2. PR-2：只改阶段A（proximity/synthetic_up/缺包复位）。
3. PR-3：只改阶段B（`pipeline_dabs=0` 最小发射保障）。
4. PR-4：补齐门禁测试与文档收口。
5. 若 PR-2 后阶段A已达标但体感仍有空洞，再推进 PR-3，避免双层行为同改导致归因混乱。
