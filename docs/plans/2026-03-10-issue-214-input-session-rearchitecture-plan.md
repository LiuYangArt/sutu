# Issue 214 输入会话层重构方案

**日期**：2026-03-10  
**Issue**：`#214`  
**状态**：设计中，待按本方案进入实现  
**置信度**：0.83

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

## 3. 当前结构性问题

基于最新 trace 与代码交叉确认，当前至少有四类结构问题：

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

### Phase 1：抽离 session owner

目标：

1. 把“谁负责这笔”从 `usePointerHandlers.ts` 中抽出来

动作：

1. 提炼 active session 数据结构
2. 提炼状态转移
3. 让 DOM down / native ingress / teardown 都只经过 coordinator

验收：

1. 没有 coordinator 之外的代码再直接决定起笔 owner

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

### 8.2 trace 门禁

收口后的回归指标建议：

1. `native_down_without_seed`
2. `native_seq_rewind_recovery_fail`
3. `gesture_block_drop_count`
4. `native_pump_primary_consume_rate`
5. `input_without_dabs`

### 8.3 人工验证

人工只保留一轮：

1. 轻压起笔
2. 快速连续多笔
3. 抬笔后重新点按
4. 窗口移动后重新落笔
5. 切换 PointerEvent / WinTab 对比

## 9. 风险

1. 拆 owner 过程中，短期可能让某些原先靠兜底存活的场景重新暴露。
2. 如果一次性同时改 owner、flush、fallback，审阅成本会偏高。
3. 当前工作区已有多轮补丁，需要避免把无关逻辑一起卷进来。

应对：

1. 每个 phase 保持小提交
2. 先建测试，再迁移 owner
3. `native_pump` 不立即删除，先退成 debug-only 再观察

## 10. 最终判断

这次确实需要“再做一次重构”，但不是推倒重来。

更准确地说，是：

1. **保留 Krita 对齐 brush pipeline**
2. **重做输入会话层的 owner / teardown / flush 语义**
3. **把当前多入口补丁状态收回到单一主链**

只有这样，WinTab 和 PointerEvent 的差异才可能真正缩小到“采样源差异”，而不是“前端谁来认这笔”的结构差异。
