# 2026-03-11 静止防抖优化方案文档（Krita Stabilizer 参考）

## 摘要
- 目标：修复 Sutu 在低压绘制时“防抖导致丢输入”的问题，同时降低“笔尖压住不动时”的轻微抖动杂点。
- 结论：不整套替换为 Krita Stabilizer；借鉴其 `radius gate` 思路，在统一入口消费层新增静止抖动过滤。
- 关键口径：阈值统一使用 **window physical px**（物理像素代理），不使用 canvas px。

## 最新 Trace 诊断（2026-03-11 12:00）
样本文件：`C:\Users\LiuYang\AppData\Roaming\com.sutu\debug\tablet-input-trace.ndjson`（分析尾部 12000 行）。

关键观察：
- `dominant_stage=stageB.emit_before_render`，说明问题主边界在“已进入渲染链但未产出 dab”，不是入口未消费。
- `frontend.anomaly.input_without_dabs=11`，其中 `unrecovered=5`。
- 低压分类统计：`low_pressure_accepted_events=806`，`render_visible=805`，但仍存在 `input_without_dabs_rate=0.248%` 的尾部漏点。
- 高占比桶集中在 `native_fallback/native_tick`，尤其 `(0.08,0.2]` 压感段仍有未恢复样本。

逐点证据（抽样）：
- 多个点已进入 `frontend.canvas.consume_point`，但对应 `frontend.canvas.dab_emit` 出现 `pipeline_dabs_count=0 && dabs_count=0`，即“输入已消费但本点无可见 dab”。
- 这类未恢复点大量出现在 `native_fallback + phase=move`，且 `low_pressure_continuation_gap_px≈0`（或极小），表明当前 continuation gap 约束仍在吞掉低压有效输入。

## Krita Stabilizer 机制与 Radius 计算
Krita Stabilizer 的核心是“延迟绘制 + 半径阻挡”：

1. 先维护采样队列和一个“延迟笔尖位置”。
2. 计算当前采样点与“上次已输出点”的位移 `dx`。
3. 使用半径阈值 `R` 决定是否输出：
   - `dx <= R`：继续阻挡，不输出笔迹。
   - `dx > R`：释放输出，推进笔迹。

其中半径可表达为：

`R = delayDistance / effectiveZoom`

解释：
- `delayDistance`：稳定器延迟距离参数（用户可调）。
- `effectiveZoom`：当前缩放口径（用于把显示缩放折算到绘制判定）。
- 因此缩放变化会影响屏幕坐标下的阻挡半径。

该机制对“原地微抖”很有效，但会引入更明显的延迟感（依赖队列与 delayed paint）。

## 为什么不直接替换成 Krita 整套 Stabilizer
- Sutu 当前主问题是“低压时丢输入”，不是“整体过于抖动”。
- 直接引入整套 delayed paint 会增加跟手延迟风险，和当前低延迟目标冲突。
- 更合适路径：只借鉴 `radius gate` 的静止过滤思想，并放在统一入口消费层；渲染层保留低压可见 dab 恢复能力。

## Implementation Plan（实施计划）

### 1. 新增静止抖动过滤器（StationaryJitterFilter）
- 位置：`route/consume` 已接受事件之后、`finalizeQueuedPoint()` 之前。
- 覆盖链路：`native_tick`、`native_pump`、`pointerevent`。
- 规则：
  - `down`：必须放行，并重置锚点状态。
  - `up`：必须放行，并清理状态。
  - 仅 `move` 参与静止抖动判定。
  - 双阈值迟滞：
    - `enterRadiusPhysicalPx = 0.25`
    - `exitRadiusPhysicalPx = 0.35`
  - 行为：
    - 未进入抑制：`displacement < enter` 则丢弃并进入抑制。
    - 已进入抑制：`displacement < exit` 持续丢弃；`>= exit` 释放并退出抑制。

### 2. 坐标口径统一为 physical px
- Native：优先使用 `debug_coords.client_x_physical_px/client_y_physical_px`。
- PointerEvent：使用 `clientX/clientY * devicePixelRatio` 作为 physical px 近似。
- 不使用 canvas 坐标进行静止防抖阈值判定。

### 3. 类型与数据透传
- `NativeInputSample` 增加可选 `physicalXPx/physicalYPx`（或等价字段）。
- 入队点结构增加 `physicalXPx/physicalYPx`，用于过滤器与 trace。
- 不修改 Rust IPC 协议，不修改文档文件格式。

### 4. 渲染层职责收口（避免重复几何阈值）
- 移除 continuation 中承担“静止阈值职责”的几何 gap 规则，例如：
  - `LOW_PRESSURE_CONTINUATION_MIN_GAP_PX`
  - `NATIVE_FALLBACK_MIN_DAB_GAP_PX`
- 保留 starter/continuation 的低压最小可见 dab 恢复能力。
- 恢复逻辑仅针对“已通过入口过滤”的输入，不再做二次几何阻断。

### 4.1 针对本次 Trace 的补强（v2 优化）
- 新增 `native_fallback` 首点恢复规则：当 `session_owner=native_fallback` 且 `strokeDabCount==0` 且 `phase in {down, move}` 且 `pipeline_dabs_count==0` 且 `pressure>0` 时，强制注入一个最小可见 dab。
- 目的：覆盖“native fallback 首包是 move（无 down）”的场景，避免短划在 `(0.08,0.2]` 压感段整笔无输出。
- 保持单点去重：同一 `point_index` 只允许一次补点，避免重复注入。
- 约束：该补强仅作用于“入口过滤后仍被接受的输入点”，静止微抖由入口过滤器承担。

### 5. Trace 与观测指标
新增事件：
- `frontend.ingress.stationary_jitter_drop`
- `frontend.ingress.stationary_jitter_release`

字段至少包含：
- `source`
- `phase`
- `pressure_0_1`
- `displacement_physical_px`
- `threshold`
- `session_owner`
- `ingress_path`

## Task List（任务清单）
1. 新建 `StationaryJitterFilter` 模块并补单测。
2. 打通 Native / PointerEvent 的 physical px 坐标透传。
3. 在统一入口消费层接入过滤器（`finalizeQueuedPoint()` 前）。
4. 调整渲染层 continuation 逻辑，移除重复几何阈值阻断。
5. 新增 `native_fallback` 首点（含 `move`）最小 dab 恢复与同点去重。
6. 补充 trace 字段并确认 `native_fallback/dom_seeded` 都有可观测数据。
7. 跑自动化测试并执行手动验收清单。

## 测试计划

### 自动化测试
- `down/up` 永远不被静止过滤器吞掉。
- 小位移 `move`（低于 enter 阈值）被稳定过滤。
- 进入抑制后，必须达到 exit 阈值才恢复输出。
- `native_fallback` 与 `dom_seeded` 两条链路都覆盖。
- `native_fallback` 首点为 `move` 且 `pressure∈(0.08,0.2]`、`pipeline_dabs_count=0` 时，必须仍能产出 1 个可见 dab。
- `buildupEnabled=true` 时原地积墨仍可工作；`buildupEnabled=false` 时静止不持续出 dab。

### 手动验证（非代码用户）
1. 选低压细笔刷，缓慢轻压画短线：观察是否仍出现断点。
2. 同一笔刷下“压住不动并轻微抖手”：观察杂点是否减少。
3. 画布从 50% 缩放到 400%，重复 1/2：体感应基本一致。
4. 开启 `buildup` 后原地停留应持续积墨；关闭后不应持续积墨。

## 验收标准
- 低压场景 `input_without_dabs` 显著下降。
- `input_without_dabs` 中 `native_fallback/native_tick/(0.08,0.2]` 的 `unrecovered` 降为 0（或接近 0，允许偶发单点）。
- 静止轻抖场景杂点数量下降。
- 不出现明显新增延迟感（主观跟手不劣化）。

## 假设与默认
- v1 不加 UI 开关，参数先内部固定常量。
- 跨平台“真实毫米”暂不可稳定获取；先以 window physical px 作为物理距离代理。
- `UnifiedSessionRouterV3` 保持会话/门禁职责，不承载几何去抖算法。

## Thought（关键取舍说明）
- 这次改造将“静止防抖职责”前移到统一入口，避免渲染层重复做几何阈值判断导致低压输入进一步丢失。
- 采用迟滞双阈值（enter/exit）是为了减少阈值边缘抖动下的频繁开关。
- v2 增加 `native_fallback` 首点 `move` 恢复，是因为最新 trace 已证明该链路存在“已消费但无 dab”样本，且集中在低压短划。
- 不引入 Krita 全量 delayed paint，是为了守住 Sutu 的低延迟目标。
