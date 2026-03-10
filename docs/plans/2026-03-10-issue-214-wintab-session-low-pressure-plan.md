# Issue 214 WinTab 会话稳定性与低压起笔联合修复计划

**日期**：2026-03-10  
**Issue**：`#214` `[Bug]: 极低压力区间无法出墨，疑似压感底部精度或阈值损失`  
**状态**：调研完成，进入实现前设计  
**结论**：问题 1“跨笔偶发直线连接”和问题 2“极低压力起笔无墨”必须作为一组一起修复，不能拆成两轮人工验证

## 1. 直接结论

本次修复应按“同一输入链路问题族”处理，而不是两个独立 bug：

1. 问题 1 的主要风险点在于 **native 会话结束不干净，迟到包污染下一笔**。
2. 问题 2 的主要风险点在于 **超低压起笔时，DOM 起笔与 native seed 绑定失败，随后进入 native pump 补救路径，首点又可能被采样吞掉**。
3. 两者共享上游区域：
   - `pointerdown` 的 native seed 绑定
   - `native pump fallback` 接管时机
   - `pointerup/pointercancel/lostpointercapture/window blur/proximity leave/buffer epoch reset` 后的会话清理
4. 因为问题 1 本身低频、难复现，所以不能采用“先修问题 1，再靠长时间人工蹲复现确认”的流程。
5. 正确策略应是：
   - 一次性修改共享上游链路
   - 一次性补回归测试
   - 最后只做一轮人工验证

## 2. 本次 trace 已确认的事实

基于用户提供的 trace 文件：

- `[tablet-input-trace.ndjson](C:/Users/LiuYang/AppData/Roaming/com.sutu/debug/tablet-input-trace.ndjson)`

已确认：

1. **低压原始归一化值不是统一变成 0。**
   - trace 中能看到多个极低压力样本，例如：
   - `0.00659`
   - `0.00488`
   - `0.00610`
   - `0.01941`
2. **这些低压样本并未在入口前就被吞掉。**
   - 它们已经到达：
   - `frontend.recv.native_v3`
   - `frontend.ingress.native_tick_consume`
   - 部分样本还能到 `frontend.canvas.dab_emit`
3. **超低压首点确实存在“有输入但无 dab”的情况。**
   - trace 中出现：
   - `frontend.anomaly.input_without_dabs`
   - 且首点 pressure 并不为 0
4. **会话生命周期异常明显存在。**
   - 在 `pointerup` / `proximity_leave` 之后，仍出现同一笔后续 native 包
   - trace 中反复出现：
   - `frontend.anomaly.native_down_without_seed`
   - `frontend.anomaly.native_seq_rewind_recovery_fail`
5. **部分低压起笔没有走正常 DOM 对齐起笔，而是走了 native pump 补救路径。**
   - trace 中出现：
   - `frontend.pointerdown.native_seed_empty`
   - 随后接 `frontend.native_pump.stroke_start`

## 3. 统一根因链

### 3.1 问题 1：两笔偶发直线连接

高概率根因：

1. 上一笔结束后，native 侧仍有迟到的 move/up 包进入缓冲。
2. 统一入口未在某些结束场景下完全关闭当前 active stroke。
3. 下一笔开始时，旧包、新包、fallback 接管之间出现交叠。
4. 结果是前一笔尾点与后一笔首点被当成同一条连续路径的一部分。

它不是“画笔把两条独立笔触自动连线”，而是“输入会话边界没有被严格切断”。

### 3.2 问题 2：极低压力下画不出来

高概率根因不是“8192 压感精度在最前面就损失掉”。

更可能的链路是：

1. WinTab 已经给出了很低但非零的 pressure。
2. 低压接触时，DOM `pointerdown` 与 native seed 没有稳定绑定。
3. 系统转入 `native pump fallback` 补救起笔。
4. 该路径下首个 `down` 点或极早期 `move` 点，可能出现：
   - 没有 seed dab
   - spacing/采样阶段首点不出 dab
   - 需要到后续几个 move 点才稳定开始出墨
5. 用户感知上就变成：
   - 轻压起笔经常空白
   - 压力再加大后才突然出墨

### 3.3 两个问题为何必须一起修

因为它们共享同一组会话边界逻辑：

1. seed 绑定失败时如何接管
2. fallback 接管后如何建立新 stroke
3. stroke 结束时如何断尾
4. 缓冲区 epoch/seq 变化时如何恢复

如果只修“直线连接”而不同时修“低压起笔”，就会出现：

1. 人工验证必须长时间等待低频复现
2. 无法快速判断边界改动是否又伤到了低压起笔
3. 用户测试成本极高，且没有明确结束条件

## 4. 为什么当前不是“纯 WinTab 直驱绘制”

这是当前架构里最容易误解的点。

### 4.1 现状不是“DOM 和 WinTab 二选一”

当前设计是：

1. **DOM 负责会话归属与 UI 语义**
2. **WinTab 负责高精度笔样本**

也就是说，DOM 不是为了提供更好的压力数据，而是为了回答这些问题：

1. 这一笔是不是在画布上开始的？
2. 当前点下的是画布还是 UI 面板？
3. 当前工具是否允许开始绘制？
4. 当前是否在平移、缩放、move tool、selection tool 等状态？
5. 当前画布 DOM 布局、缩放、滚动、CSS 像素到画布坐标的映射是什么？
6. 当前浏览器 pointer capture / lostpointercapture 的生命周期是什么？

这些都属于 DOM / 前端 UI 层的职责，而不是 WinTab 原生包本身能独立给出的信息。

### 4.2 为什么不能简单“只用 WinTab”

如果完全绕开 DOM，只靠 WinTab 原始流直接驱动画布，会立即遇到这些问题：

1. **无法天然复用现有统一输入架构。**
   - 当前硬规则要求 `wintab/macnative/pointerevent` 先进入 `UnifiedSessionRouterV3 + Gate`
   - 不能旁路直接写主绘制队列
2. **无法直接获得 UI 命中与交互上下文。**
   - 原生包知道“笔在哪”，但不知道“这次接触是否应该启动绘制”
3. **无法脱离 DOM 完成坐标语义。**
   - 画布在页面中的位置、缩放、滚动、pixel ratio 都是 DOM 状态
4. **无法优雅处理非原生后端与跨平台路径。**
   - 当前还要兼容 `pointerevent`、`macnative`
   - 完全特化成 WinTab 旁路会破坏统一链路
5. **容易重新引入多套长期并行监听路径。**
   - 这与项目现有“统一入口”约束冲突

### 4.3 当前架构为何仍需要 native seed 绑定

当前实际采用的是：

1. DOM `pointerdown` 先声明“用户要在这里开始一笔”
2. 再从 native buffer 中找与这次 `pointerdown` 时间和位置接近的 WinTab 样本
3. 把该 native 样本作为真正绘制的起笔 seed

这样做的优点是：

1. 兼顾 UI 正确性和 native 压感精度
2. 保持 WinTab / MacNative / PointerEvent 都走统一入口
3. 避免 native 旁路直接改写绘制主队列

### 4.4 什么是 `native fallback`，为什么会触发

`native fallback` 不是常规主路径，而是一个**兜底补救机制**。

含义是：

1. 系统预期本次起笔应该由“DOM pointerdown + native seed 匹配”正常启动
2. 但如果：
   - DOM 没及时形成可用 seed
   - 或 seed 匹配失败
   - 或 DOM 已经一段时间没有活跃，但 native buffer 明显出现了一笔新的 down/move
3. 那么代码会临时从 native buffer 直接把这一笔拉起来，避免整笔完全丢失

这就是 trace 里的：

1. `frontend.pointerdown.native_seed_empty`
2. 随后 `frontend.native_pump.stroke_start`

所以它的本意是“救丢笔”，不是主绘制模式。

## 5. 当前高置信度判断

### 5.1 已证实

1. 极低压样本不是统一被前置截断成 0。
2. 低压无墨至少有一部分发生在 brush 首点采样阶段，而不是原生输入采集阶段。
3. 存在会话结束后迟到包污染的迹象。
4. 存在 seed 失败后 fallback 接管的路径。

### 5.2 高概率但仍需实现内验证明

1. 跨笔直线连接与 `native_down_without_seed` / `seq_rewind_recovery_fail` 属于同一会话边界问题。
2. 低压无墨与 fallback 起笔的首点无 dab 直接相关。
3. 两个问题的最小修复面应位于统一入口与 pointer handler 边界，而不是纯 brush 算法层。

### 5.3 仍缺证据的点

1. 当前 ndjson 未直接记录 WinTab `raw_pressure`，因此还不能仅凭这份文件证明“8192 原始级别是否被某一步压缩”。
2. 但 Rust 侧已有 `raw_pressure` tracing 位点，可在后续需要时并入 trace。
3. 当前尚未把 `frontend.pointerdown.native_seed_rejected` 按 `missing_down / time_mismatch / distance_mismatch` 分桶统计，因此还不能直接假定所有 `native_seed_empty` 都应该由 fallback 首点策略解决。

## 6. 修复目标

本次修复的目标不是“分别缓解两个症状”，而是一次性收口输入会话稳定性。

### 6.1 功能目标

1. Issue 214 主验收目标仍是：近零低压起笔与低压慢移可以连续产生细弱输出，而不是到某个阈值后才突然出墨。
2. 上一笔结束后，迟到 native 包不会污染下一笔。
3. 在 seed 绑定失败的残余场景下，fallback 起笔也能稳定留下首个可见起笔。
4. 不引入新的旁路主链路。
5. 继续满足统一入口不变量。

### 6.2 非目标

1. 不在本次顺手重做整套纯 native-only 输入架构。
2. 不在没有证据的前提下重写整套 pressure curve。
3. 不把所有低压视觉效果问题都归咎于 brush preset。

## 7. 修复方案

### Phase 1：收紧会话边界

目标：先把“上一笔是否彻底结束”变成可证明状态。

任务：

1. 明确 `pointerup`、`pointercancel`、`lostpointercapture`、`window blur/focus isolation`、`proximity_leave`、`bufferEpoch` reset 后，哪些状态必须同步清空：
   - active stroke id
   - active source
   - pending seed
   - native pump 活跃态
   - 与上一笔关联的队列尾数据
2. 对迟到 native move/up 包增加更严格的拒收规则。
3. 统一 `pointercancel / lostpointercapture / blur / proximity_leave` 与 `pointerup` 的 session teardown 行为，避免不同结束分支清理不一致。
4. 对 `seq_rewind_recovery_fail` 的恢复逻辑加保护，避免把恢复过程误当成新一笔继续消费。

验收：

1. 自动测试能覆盖“up 后迟到 move 不得接入下一笔”
2. 自动测试能覆盖“pointercancel / lostpointercapture / blur 后不继承旧 active stroke”
3. 自动测试能覆盖“buffer epoch 变化后不继承旧 active stroke”

### Phase 2：先钉住 seed 失败根因，再稳定低压起笔

目标：先确认 `native_seed_empty` 的主导原因在 binding 哪一层，再决定修 seed 绑定、消费时序，还是补 fallback 首点。

任务：

1. 基于现有 trace 与 analyzer，补充 `frontend.pointerdown.native_seed_rejected` 的分桶统计，明确 `missing_down / time_mismatch / distance_mismatch` 哪类占主导。
2. 在 binding 层补回归测试，覆盖：
   - `resolveNativeStrokePoints` 在无 down、迟到 move/up、最新 stroke 切换时的行为
   - `bindNativeSeedToDomPointerDown` 的 accept、`missing_down`、`time_mismatch`、`distance_mismatch`
3. 如果 `distance_mismatch` 占主导，先验证是否回到坐标/语义链问题，不把该类问题直接混入 fallback 补丁。
4. 如果 `missing_down` 或 `time_mismatch` 占主导，优先修正 ingress/seed 消费时序，目标是先降低 `native_seed_empty` 触发率。
5. 在上述修复后仍存在的 seed 失败残余场景里，复核 `pointerdown.native_seed_empty -> native_pump.stroke_start` 路径下，首点构造是否缺少必要 seed 信息。
6. 区分两类首点：
   - 正常 seed 起笔
   - fallback 起笔
7. 为 fallback 起笔提供稳定的首点 dab 发射策略，避免 `down` 点被 spacing/采样完全吞掉。
8. 保证低压首点不依赖后续数个 move 点才能出现。

验收：

1. 能明确给出 `native_seed_empty` 的主导拒绝原因及对应修复面。
2. 自动测试能覆盖 binding 层 accept + 三类 reject。
3. 同一复现场景下，`native_seed_empty` 与其主导拒绝原因计数应下降，或剩余案例可被解释为刻意保留的兜底路径。
4. 自动测试能覆盖“超低压起笔没有 DOM seed 时仍能留下首个 dab”。

### Phase 3：Issue 214 主验收 + 联合回归

目标：把“同链路不串笔”和“低压连续出墨”收敛成一组可自动验证的门禁，而不是只看 anomaly 计数或只做两轮人肉验证。

任务：

1. 增加针对 unified ingress + pointer handler 的场景测试：
   - 正常 seed 起笔
   - seed 失败后 fallback 起笔
   - 上一笔结束后迟到 native move
   - `pointercancel / lostpointercapture / window blur`
   - `proximity leave` 与下一笔紧邻开始
2. 增加 Issue 214 主验收夹具或回放，不能只依赖 `input_without_dabs`：
   - 复用 `low_pressure_drag` / `P4_low_pressure_micro` 这类已有低压门禁思路，或提供等价的 near-zero pressure ramp 定量指标
   - 验证近零到中压的输出连续性，避免“前半段整段无输出，过阈值后突然出墨”
3. 保留 trace anomaly 作为验证辅助，而不是唯一验收口径：
   - `native_down_without_seed`
   - `native_seq_rewind_recovery_fail`
   - `input_without_dabs`
4. 如有必要，补一个最小可控复现脚本或测试夹具，替代低频人工复现。

验收：

1. 代码层能自动证明“不会连笔”
2. 代码层能自动证明“seed 失败主导原因已被覆盖并有针对性修复”
3. 代码层能自动证明“近零低压连续性门禁通过”，而不只是 fallback 首点可见
4. 用户最终只需做一轮手测确认手感

## 8. 测试策略

### 8.1 必补自动测试

1. `src/stores/tablet.ts`：
   - `clearPointBuffer` / `ProximityLeave` 后 `bufferEpoch` 确实 bump
   - 清缓冲后旧包不会通过旧 cursor 重新污染下一笔
2. `inputUtils.ts`：
   - `resolveNativeStrokePoints` 对无 down、迟到 move/up、latest stroke 切换的裁剪行为
   - `bindNativeSeedToDomPointerDown` 的 accept、`missing_down`、`time_mismatch`、`distance_mismatch`
3. `UnifiedSessionRouterV3`：
   - 上一笔结束后迟到包拒收
   - epoch reset 后状态不串笔
4. `usePointerHandlers`：
   - `native_seed_empty` 后 fallback 起笔
   - `pointercancel / lostpointercapture / blur` 后收尾一致
   - fallback 起笔首点可产生可消费输入
   - 结束后迟到包不污染下一笔
5. `useBrushRenderer` / 低压回放夹具：
   - 极低 pressure 首点不会稳定退化为 `dabs_count=0`
   - near-zero pressure ramp 不出现长前缀无输出后突然跳变的 cliff

### 8.2 人工验证只保留一轮

最终人工验证只做一次，包含两项：

1. 连续画多笔，并穿插快速抬笔、窗口切走再切回、轻微离开感应区再继续，观察是否再出现跨笔直线连接
2. 用超轻压力反复起笔并做低压慢移，观察是否从接近 0 压力开始就能稳定出现细弱起笔，而不是加压到某个门槛后才突然出墨

不采用“先单独验证问题 1，再单独验证问题 2”的流程。

## 9. 风险与应对

1. 风险：收紧迟到包拒收后，可能重新引入丢尾巴。
   - 应对：补“正常尾点必须保留、迟到尾点必须拒收”的对照测试
2. 风险：为 fallback 起笔强行出首 dab，可能让某些非接触 hover 被误判成起笔。
   - 应对：仅对已经进入明确 `down/contact` 语义的 fallback 路径生效
3. 风险：只在 brush 层补首点而不修会话边界，会掩盖真实串笔问题。
   - 应对：必须先做 Phase 1，再做 Phase 2，但实现和交付作为同一组提交完成
4. 风险：若 `distance_mismatch` 才是 seed 失败主导原因，当前修复会把坐标/语义问题误当成 fallback 问题。
   - 应对：先做 rejection reason 分桶；若 `distance_mismatch` 占主导，优先切回坐标语义链排查，不用 fallback 掩盖

## 10. 实施边界

优先修改区域：

1. `[usePointerHandlers.ts](F:/CodeProjects/PaintBoard/src/components/Canvas/usePointerHandlers.ts)`
2. `[useUnifiedInputIngress.ts](F:/CodeProjects/PaintBoard/src/components/Canvas/useUnifiedInputIngress.ts)`
3. `[unifiedSessionRouterV3.ts](F:/CodeProjects/PaintBoard/src/engine/kritaParityInput/unifiedSessionRouterV3.ts)`
4. `[inputUtils.ts](F:/CodeProjects/PaintBoard/src/components/Canvas/inputUtils.ts)`
5. `[tablet.ts](F:/CodeProjects/PaintBoard/src/stores/tablet.ts)`
6. `[useBrushRenderer.ts](F:/CodeProjects/PaintBoard/src/components/Canvas/useBrushRenderer.ts)`

暂不作为第一优先的区域：

1. 全量重构 WinTab 后端
2. 重写 pressure curve 系统
3. 重做 DOM / native 双路径总体架构

## 11. 一句话回答两个关键问题

### 为什么不是纯 WinTab 直接绘制？

因为当前系统不是只缺“压力数据”，还需要 DOM 负责：

1. 画布命中
2. UI 交互语义
3. pointer capture 生命周期
4. 当前工具和 gate 状态
5. 页面坐标到画布坐标的实时映射

所以现架构采用的是“DOM 决定这笔是否合法开始，WinTab 提供高精度样本”的联合模式，而不是二选一。

### 什么是 native fallback？

它是“正常 seed 起笔失败时，为了避免整笔丢失而启动的 native 补救起笔”，不是默认主路径，也不是长期期望依赖的绘制模式。
