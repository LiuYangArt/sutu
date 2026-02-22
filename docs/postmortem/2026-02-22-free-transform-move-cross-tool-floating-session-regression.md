# FreeTransform -> Move 跨工具浮层回归复盘（2026-02-22）

**日期**：2026-02-22  
**状态**：阶段复盘（方案1失败，已转方案2重做）  
**关联文档**：`docs/plans/2026-02-22-free-transform-move-shared-floating-session-implementation-plan.md`

## 背景

用户稳定复现以下问题：

1. 建立选区后执行 FreeTransform（含 warp）并确认。
2. 切换 Move 工具继续拖动。
3. 选区区域仍会出现“整块挖走”底图像素。

预期应对齐 Photoshop：在未切层、未取消选区前，跨工具继续移动不应额外挖掉底图非选区像素。

## 现象

1. 无论是先 `Enter/Apply` 再切 Move，还是“切 Move 触发自动确认后立刻拖动”，都能复现。
2. 自动化单测通过，但真实交互链路仍失败，说明测试覆盖了局部路径，未覆盖真实跨工具会话语义。

## 本轮尝试过的修补（方案1）与结果

### 尝试 A：一次性 handoff（Transform 提交 -> Move 首次消费）

做法：

1. Transform 提交时保存 `base + transformed floating + transformed selection`。
2. Move 首拖优先消费 handoff，避免从当前 layer 重切。

结果：失败。真实链路仍可复现“挖走”。

### 尝试 B：放宽 handoff 匹配条件

做法：

1. `selectionMask` 从“引用相等”改为“alpha 内容相等”。
2. 调整 handoff 清理条件，避免过早清空。

结果：失败。问题仍存在。

### 尝试 C：history 兜底恢复

做法：

1. handoff miss 时，尝试从最近 transform 历史恢复 `before/after` 构造 base/floating。

结果：失败。用户真实场景仍会挖空。

## 根因（为什么补丁型方案持续失败）

根因不是单点判断错误，而是**状态模型层级错误**：

1. 现有实现把跨工具连续编辑拆成“Transform 完成后立即合层 + Move 再重切”。
2. 该模型与 Photoshop 的“会话持续浮层”语义不一致。
3. handoff/history 兜底都属于旁路补丁，无法覆盖所有失效时序与入口分叉。

结论：只要核心模型仍是“跨工具重切 layer”，就会持续出现“整块挖走”类问题。

## 这次误判点（必须记录）

1. **误判 1：测试通过即行为对齐**  
   单测覆盖了局部分支，但没有完整覆盖“Transform 确认 -> 切 Move -> 连续拖动”真实会话链路。

2. **误判 2：一次性交接可以替代共享状态**  
   handoff 在跨工具、多入口、失效条件较多的路径上天然脆弱。

3. **误判 3：history 可作为稳定恢复源**  
   history 是撤销重做语义，不是实时编辑会话状态；把它当主数据源会放大时序问题。

## 决策：转向方案2重做

采用 **共享 `FloatingSelectionSession`**：

1. Transform/Move 共享同一份 `base + floating + selection` 会话。
2. 会话存活期间禁止回退到“从当前 layer 重切”。
3. 仅在会话结束事件（取消选区、切层、删层、尺寸变化、显式 finalize）才真正 merge。

不采用方案3（全量 PS 化）作为本轮止血路径，原因是工程面过大，不适合当前回归修复节奏。

## 后续执行约束（防止再次补丁化）

1. 先落共享会话状态机，再改工具逻辑；禁止先打行为补丁。
2. 先补“真实复现链路”失败测试，再做实现。
3. 统一 finalize/invalidate 出口，避免多处各自清理。
4. 实施期间新增 dev 生命周期日志（create/bind/reuse/finalize/invalidate）。

## 经验沉淀

1. 跨工具编辑问题优先审视“会话模型”，不要先叠条件分支。
2. `anchor base + floating content` 语义必须跨工具持续，不能依赖一次性交接。
3. 历史系统负责可撤销性，不应承担实时会话真值来源。
4. 若“测试全绿但用户稳定复现”，优先怀疑测试口径缺失，而非继续补丁。

