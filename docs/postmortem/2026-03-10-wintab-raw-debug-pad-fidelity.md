# 2026-03-10 WinTab Raw Debug 小画板可信度复盘：值源要 raw，视图要避免“伪 raw”

## 结论

这轮问题不是 WinTab 后端没给压力，而是 debug 面板里存在“会被误解为 raw”的链路细节：

1. WinTab 已经可以提供 `pkNormalPressure` 与量程上限。
2. 但 debug 小画板曾在某些情况下回退到 `pressure_0_1`，看起来像 raw，实际不是。
3. 前端 synthetic `up` 事件若继承上一包 raw，也会污染“最后一包 raw”观察。
4. 结果是：排查低压输入时，面板证据不够“纯”，容易误判为驱动/硬件问题。

本次修复后，设置页 debug 小画板与 live 数值在 WinTab 路径上改为 raw 优先且更严格，不再把 fallback 值伪装成 raw。

---

## 现象

用户反馈：

1. 在设置页 debug 小画板里，极低压感体验与 Wacom 驱动体感不一致。
2. 期望 debug 区域的“画出来的数据 + 下方显示的数据”都应是可追溯的 raw 证据。
3. 不接受新增面板，要求直接修好现有 debug 区域。

---

## 对照分析（PaintBoard vs minimal vs Krita）

### 1) PaintBoard（本项目）

输入链较完整：`WinTab backend -> event queue -> tablet-event-v3 -> store buffer -> SettingsPanel Raw Pad`。  
优点是可观察点多；风险是任一中间层 fallback/合成策略都可能影响“debug 纯度”。

### 2) minimal_wacom_input

特征是链路极短：独立线程 `WTPacketsGet` 拉包，仅保存最新 `pk_normal_pressure`，再算 `raw/max`。  
但它并不是“绝对 raw 可视化”：

1. 画笔宽度有最小保底 `MIN_BRUSH_PX`。
2. 绘制触发依赖鼠标左键状态与 CursorMoved。

因此它“低压更容易看见线”部分，包含了视觉保底因素，不等于 raw 证据更纯。

### 3) Krita Tablet Tester

Krita 的 tester 侧重点是“事件可读性”，不是 raw 宽度可视化：

1. 小画板画固定线宽轨迹（鼠标红线、平板蓝线）。
2. 右侧日志打印 `QTabletEvent` 的 pressure/tilt/speed 等字段。

这说明 Krita 的 debug 思路是“轨迹与事件分离”，并未把小画板线宽当作 raw 压感证据。

---

## 根因

本轮核心根因是“debug 语义不够严格”而非“主输入功能坏了”：

1. WinTab debug 绘制层存在 raw 缺失时回退 `pressure_0_1` 的路径，模糊 raw 边界。
2. synthetic native up 沿用上一点字段时，会把非真实采样值带入 raw 观察面。

次级影响因素（非压感值加工，但会影响观感）：

1. WinTab 失焦接触样本过滤。
2. 前端缓冲 seq/epoch 读写策略。
3. phase 机只在 down/move/up 绘制，hover 不落笔。

---

## 修复

### 1) WinTab raw 比值严格化

文件：`src/components/SettingsPanel/rawTabletInputPad.shared.ts`

1. `getRawInputPressureRatio()` 改为返回 `number | null`。
2. 对 `source === 'wintab'`：若 `raw_pressure/raw_pressure_max` 缺失，返回 `null`，不再回退 `pressure_0_1`。
3. 非 WinTab 保持原回退策略，避免破坏 macnative/pointer 调试体验。

### 2) Raw Pad 消费逻辑对齐

文件：`src/components/SettingsPanel/RawTabletInputPad.tsx`

1. 绘制宽度改为使用 `getRawInputPressureRatio(point)`。
2. `up` 仍强制宽度 0。
3. ratio 缺失时按 0 处理，不再使用非 raw 值补画。

### 3) synthetic up 清理 raw 字段

文件：`src/stores/tablet.ts`

1. `createSyntheticNativeUpPoint()` 显式设置 `raw_pressure: null`。
2. 防止 synthetic 事件沿用上一包 raw，污染 live/debug 观察。

### 4) 回归测试补齐

文件：`src/components/SettingsPanel/__tests__/rawTabletInputPad.shared.test.ts`

新增断言：

1. WinTab raw 缺失时返回 `null`。
2. 非 WinTab raw 缺失时仍可回退 `pressure_0_1`。

---

## 验证

自动化：

1. `pnpm -s typecheck`
2. `pnpm -s vitest run src/components/SettingsPanel/__tests__/rawTabletInputPad.shared.test.ts src/stores/__tests__/tablet.test.ts`

结果：通过。

---

## 经验沉淀

1. Debug 面板要先定义“证据契约”，再写展示：raw、normalized、derived 必须分层命名与分层显示。
2. “不做伪 raw fallback”比“看起来更连续”更重要；debug 面板的第一职责是可证伪，不是好看。
3. 合成事件（synthetic up/补尾点）默认不应继承 raw 字段，避免把控制流信号误当设备采样。
4. 当用户说“最低压没输入”时，先区分三类：值没到、值到了但被过滤、值到了但视觉保底/阈值掩盖。
5. 对照外部项目要看“链路目标”而不是只看“结果观感”：minimal 偏验证输入可用性，Krita tester 偏事件可读性，本项目 debug pad 要偏 raw 证据可信度。
