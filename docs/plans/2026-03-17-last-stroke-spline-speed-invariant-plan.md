# 2026-03-17 Last-stroke Spline 速度无关拟合与最少控制点计划

## 直接结论

建议采用一条单一路径方案：

1. 先把原始 `capture.points` 做成**与绘制速度无关的弧长均匀采样序列**。
2. 再用**误差驱动的最少锚点选择**替代当前偏启发式的 turn 选点。
3. 最后用**局部切线 + 左右侧曲率约束**生成 handle，保证：
   - open stroke 首尾严格无 handle
   - 中间锚点必然有 handle
   - handle 长度尽量贴近原笔触曲率
   - 控制点尽量少

这次不建议继续只调阈值。当前问题的根因首先是输入点密度受速度影响，其次才是锚点选择启发式对输入分布敏感。只调 `turn threshold / spacing / maxAnchors`，会让某些 case 变好，但很难从根上消除“同一条弧线快画慢画点数不同”。

---

## 背景与已确认现状

当前 `last-stroke spline` 的 open stroke 拟合链路大致是：

1. `lastStrokeCapture` 累积的是**被统一入口接受后的输入点**，不是最终 dab 点。
2. 这些点先经过去重、平滑。
3. open stroke 的 anchor 选择主要基于 `smoothed` 点列做 turn 候选、聚类和裁剪。
4. 最终首尾点会被折叠为零长度 handle，中间点按转角和邻段长度分配 mirrored handle。

这意味着当前结果会同时受三类因素影响：

1. 输入采样密度
2. 输入噪声分布
3. turn 候选排序与聚类策略

而“快画/慢画”的影响，本质上主要落在前两类上。

---

## 本次硬约束冻结

### 几何约束

1. **open stroke 首尾严格无 handle**
   - 产品语义上视为“没有 handle”。
   - 实现层如果仍需保留 `handleIn / handleOut` 字段，则必须强制与 anchor 坐标完全重合，且 overlay 不可见、不可拖拽、不可命中。
2. **中间锚点必然有 handle**
   - 不允许中间锚点退化成零长度 handle。
   - 不允许因为“看起来像直线”就把中间点做成 corner 语义。
3. **控制点尽量少**
   - 默认目标不是高保真逐点复刻，而是最少控制点下尽量贴近原笔触的大走向和曲率。

### 拟合约束

1. 拟合必须尽量对**采样速度无关**。
2. handle 长度必须与局部曲率匹配，不能只靠固定比例。
3. 锚点数量由误差与曲率复杂度共同决定，不允许只靠固定上限拍脑袋截断。

### 范围约束

1. 本次优先治理 `last-stroke spline` 的 **open stroke**。
2. near-loop / ellipse 自动闭合逻辑保留，但不作为这份计划的主优化目标。
3. 不引入新的点型；`last-stroke spline` 仍然全部使用 `smooth` 语义，只调整锚点数量与 handle 生成方式。

---

## 问题拆解

### 问题 1：同一条弧线快画慢画，进入拟合前的点列不同

当前 capture 记录的是“被接受的输入点”。慢画时，同样路径长度上通常会积累更多点，快画时点更稀疏。再叠加 stationary jitter 过滤和局部噪声差异，进入拟合的几何序列已经变了。

结果是：

1. 局部转角统计不同
2. turn 候选数量不同
3. turn score 排序不同
4. cluster merge 结果不同

最终表现为 anchor 数量和分布不同。

### 问题 2：当前 open stroke 选点仍偏启发式，速度变化会放大差异

当前策略仍然基于：

1. 局部 turn 候选
2. strongest score 比例阈值
3. endpoint guard
4. same-direction cluster 阈值
5. path-length / min-spacing 混合阈值

这些规则对于“输入点分布变化”很敏感。即便几何形状肉眼上相同，只要采样密度或局部噪声分布不同，选点结果就可能不同。

### 问题 3：当前 handle 分配更像经验比例，不足以稳定对齐原曲率

目前 interior handle 的长度主要由：

1. turnAngle
2. previousDistance / nextDistance
3. 一组 damping / ratio 常量

共同决定。

这能得到可编辑的曲线，但还不等于“尽量还原原笔触曲率”。对于同样是一条大弧，采样密度不同会改变局部 turn 分布，进而影响 handle 长度与弧度。

---

## 方案对比

### 方案 A：仅调现有阈值（不推荐）

效果：

1. 调 `minAnchorSpacingPx`
2. 调 `TURN_SCORE_ACCEPT_RATIO`
3. 调 `smoothingPasses`
4. 调 handle ratio 常量

优点：

1. 改动最小

问题：

1. 不能解决速度带来的输入点密度变化
2. 只是把不稳定点从一批 case 挪到另一批 case
3. 很难同时满足“少点”和“曲率贴近”

### 方案 B：弧长重采样 + 误差驱动最少锚点 + 曲率约束 handle（推荐）

效果：

1. 先把不同速度下的输入统一成稳定几何序列
2. 再用最少锚点原则拟合
3. 最后用局部曲率估计生成 handle

优点：

1. 直接打在根因上
2. 与“控制点尽量少”目标天然一致
3. 便于做速度无关回归测试

代价：

1. 需要重构 `fitStrokeToCubicSpline` 的主流程
2. 需要补充一套更明确的误差指标与拟合测试

### 方案 C：全局最优化拟合（暂不做）

效果：

1. 直接把整条 polyline 优化成多段 cubic spline

优点：

1. 理论上拟合质量最好

问题：

1. 实现复杂度明显更高
2. 调参和稳定性成本高
3. 当前项目阶段不适合作为首版修复

### 推荐结论

采用方案 B。

---

## 推荐架构

## 1. 预处理层：速度无关的弧长重采样

目标：

1. 消除快画/慢画导致的点密度差异
2. 保留大形状，压低局部采样噪声

策略：

1. `sanitize + deduplicate` 后，先计算原始弧长。
2. 按固定弧长步长做 uniform resample，而不是保留原始时间采样。
3. 步长使用**几何量**，不依赖时间戳、速度、笔刷 spacing。

建议规则：

1. 默认步长先从 `3px` 起试。
2. 对超短 stroke 做下限保护，避免只剩 2 个采样点。
3. 对超长 stroke 做上限保护，避免点数失控。

实现原则：

1. 重采样后保留原始起点和终点。
2. open stroke 首尾样本不得被平滑迁移。
3. 压感/倾斜/旋转沿弧长插值，不再沿时间分布继承。

为什么这一步是核心：

1. 只要进入主拟合阶段的点列已经被统一成“每隔固定弧长一个点”，快画和慢画的同形轨迹就会更接近同一份几何输入。

## 2. 骨架层：从“最小可拟合模型”开始，而不是先搜一堆 turn

目标：

1. 控制点尽量少
2. 让简单弧线天然收敛到极少锚点

推荐流程：

1. 对 open stroke，先尝试最小模型：`[endpoint, interior, endpoint]`
2. interior anchor 的初始位置，不再看 turn score，而是取**对起终点 chord 偏离最大的弧长位置**
3. 用这 3 个锚点拟合后，计算对原重采样路径的误差
4. 若误差达标，直接结束
5. 若不达标，只在误差最大的 segment 内增加 1 个 interior anchor
6. 重复直到误差达标或达到预算上限

这样做的效果：

1. 对单弯弧线，通常天然得到 3 个点
2. 对 S 弯或多段复杂路径，才会按需要长出更多点
3. 复杂度来自几何误差，而不是采样密度

## 3. 锚点选择层：误差驱动补点，禁止均匀补点

补点规则：

1. 每轮只处理误差最大的 segment
2. 新锚点优先落在该 segment 对原路径偏差最大的弧长位置
3. 新锚点需满足最小弧长间距，防止堆点
4. 不允许按索引均匀补点

停止条件：

1. 最大几何误差 <= 阈值
2. 平均误差 <= 阈值
3. 曲率误差 <= 阈值

软预算规则：

1. 默认预算不是固定 `maxAnchors=9` 直接裁死
2. 预算可按路径长度与曲率复杂度估算
3. 若误差仍明显超标，允许突破软预算继续补点
4. 但必须记录 diagnostics，避免静默膨胀

## 4. handle 层：全 interior handle、端点零 handle

### 4.1 端点规则

open stroke 两端固定：

1. `handleIn = anchor`
2. `handleOut = anchor`
3. overlay 不显示
4. hit test 不可命中

这条规则必须比当前“折叠后仍算 smooth”更强，作为产品级不变量。

### 4.2 中间点规则

所有 interior anchor 必须满足：

1. `handleIn` 非零长度
2. `handleOut` 非零长度
3. 至少几何上可区分于锚点本身

也就是说，不允许出现“中间点被选出来了，但 handle 退化成 0”的情况。

### 4.3 handle 方向

方向建议分两步求：

1. 先从锚点邻域的重采样点估计局部切线方向
2. 再与相邻 anchor chord 方向做加权融合

原因：

1. 只看相邻 anchor chord，容易过于骨架化，弧度发硬
2. 只看局部切线，容易被局部噪声带偏

### 4.4 handle 长度

长度不再只由 turn ratio 经验值驱动，而改成“左右侧分开估计”的曲率约束模型。

建议使用：

1. anchor 左侧窗口估计左曲率半径
2. anchor 右侧窗口估计右曲率半径
3. 根据左右曲率半径与左右邻段长度分别生成 `handleInLength / handleOutLength`

具体约束：

1. 曲率越大，handle 越短
2. 曲率越小，handle 越长
3. handle 长度不得超过对应邻段长度的一定比例
4. 对左右长度差异大的情况，允许 `handleIn` 与 `handleOut` 非对称

这比当前纯 mirrored 同长 handle 更接近“原笔触曲率”。

### 4.5 稳定性保护

需要增加：

1. 反折保护
2. 局部自交保护
3. 单调性保护
4. 极短 segment handle 压缩

---

## 拟合质量指标

本次建议把“好不好”明确成三类量化指标，而不是只看 anchor 数量。

### 1. 几何误差

1. 原重采样点到 spline 的最大距离
2. 原重采样点到 spline 的平均距离

### 2. 曲率一致性

1. 采样若干弧长位置
2. 对比原路径与 spline 的切线转角变化率
3. 对简单弧线重点看峰值曲率位置和曲率宽度

### 3. 复杂度代价

1. anchor 数量
2. interior anchor 数量
3. 每新增一个 anchor 带来的误差下降收益

最终目标：

1. 在误差达标前提下，选择 anchor 数最少的模型

---

## Implementation Plan

### Phase 0：约束冻结与指标先行

1. 冻结 open stroke 三条硬约束：
   - 端点严格无 handle
   - 中间点必然有 handle
   - 控制点尽量少
2. 冻结质量指标：
   - 最大几何误差
   - 平均几何误差
   - 曲率一致性
   - anchor 数
3. 补一组“同轨迹不同采样密度”的基准 fixture，作为速度无关回归样例。

### Phase 1：引入 uniform arc-length resample

1. 在 `fitStrokeToCubicSpline` 前增加 open stroke 预处理：
   - `sanitize`
   - `deduplicate`
   - `arc-length resample`
   - endpoint-preserving smoothing
2. 保持输出 diagnostics：
   - `originalPointCount`
   - `resampledPointCount`
   - `smoothedPointCount`
3. 先不改选点逻辑，仅替换输入，验证速度无关性是否已有显著改善。

### Phase 2：重构锚点选择为误差驱动最少模型

1. 拆出纯函数：
   - `resampleStrokeByArcLength`
   - `seedMinimalOpenAnchors`
   - `fitOpenSplineWithAnchorIndices`
   - `measureSplineFitError`
   - `refineAnchorIndicesByMaxError`
2. open stroke 先用 3 点模型尝试。
3. 只有误差超阈值时才补点。
4. 每次只在最大误差 segment 内补 1 点。
5. 移除当前对 turn 候选数量和排序过度依赖的主流程。

### Phase 3：重构 handle 生成为曲率约束模型

1. 新增局部切线估计与局部曲率估计 helper。
2. 端点 handle 逻辑升级为强约束，不再只是“折叠显示”。
3. interior anchor 全部生成非零长度 handle。
4. handle 长度改为左右分开求值，不再默认同长。
5. 增加反折/自交/极短 segment 保护。

### Phase 4：调参与回归

1. 跑弧线、S 弯、折返、长路径、稀疏采样、高密采样五类 case。
2. 对比：
   - 快画/慢画 anchor 数是否一致
   - 简单弧线是否稳定收敛到 3 点
   - handle 长度是否与原弧度一致
3. 若需要，再微调：
   - resample step
   - smoothing window
   - max error threshold
   - curvature window size

---

## Task List

1. 为 `last-stroke spline` 新增“同轨迹不同采样密度”测试夹具，覆盖至少 `0.5x / 1x / 2x / 4x` 点密度。
2. 实现 `resampleStrokeByArcLength`，确保保端点、按弧长均匀插值属性。
3. 在 `fitStrokeToCubicSpline` 中把 open stroke 输入切到“重采样后点列”。
4. 实现 3 点起步的最小模型种子逻辑，并新增误差评估函数。
5. 用“最大误差 segment 补点”替换当前主选点逻辑。
6. 重构 handle 生成：端点零 handle，interior 强制非零 handle。
7. 增加左右侧曲率估计，支持非对称 handle 长度。
8. 增加反折、自交、极短 segment 的稳定性保护。
9. 补单测：
   - 端点严格无 handle
   - 中间点必有 handle
   - 单弯弧线默认 3 点
   - 同轨迹不同采样密度 anchor 数稳定
   - 复杂 S 弯会按误差自然补点
10. 补 diagnostics 输出，便于 spline lab 观察：
   - `resampledPointCount`
   - `maxFitErrorPx`
   - `meanFitErrorPx`
   - `anchorCount`

---

## 验证计划

### 自动化验证

1. 新增 `fitStrokeToCubicSpline` 单测：
   - 同一条 canonical arc，使用不同点密度输入，期望 anchor 数相同或在严格限定范围内一致。
2. 新增 handle 约束单测：
   - 首尾点 `handleIn/handleOut` 与锚点完全重合
   - 所有 interior anchor 的 `handleIn/handleOut` 长度都大于最小阈值
3. 新增最少锚点单测：
   - 简单单弯 C 弧线收敛到 3 点
   - S 弯按误差需要增长到更多点，但不堆点
4. 新增曲率一致性基准：
   - 采样对比拟合前后在主弯区的法向偏差与曲率峰值位置

### 手动验证

1. 在同一缩放级别下，手动画同样一条大弧线：
   - 慢画一次
   - 中速一次
   - 快画一次
   预期：进入 spline 后锚点数量基本一致，且主弧度接近。
2. 画一条单弯 C 形线：
   预期：首尾无 handle，中间 1 个点带 handle，总计 3 点。
3. 画一条 S 形线：
   预期：会比 C 弧线多点，但点只出现在必要弯折处，不会均匀撒点。
4. 拖动中间锚点 handle：
   预期：弧度变化连续，不出现端点手柄或局部反折。

---

## 风险与疑虑

### 风险 1：重采样步长过小，速度无关性改善了，但点数还是偏多

应对：

1. 先把重采样步长与误差阈值一起联调
2. 不要只缩小步长来追局部高保真

### 风险 2：重采样步长过大，简单是稳定了，但复杂局部失真

应对：

1. 允许误差驱动补点
2. 复杂度增长应发生在锚点层，而不是输入点层

### 风险 3：handle 曲率拟合过强，导致局部反折

应对：

1. 加反折与自交保护
2. 对极端曲率处优先缩短 handle，而不是继续追贴合

### 风险 4：open stroke 修好了，near-loop / ellipse case 行为变动

应对：

1. 第一阶段只替换 open stroke 主拟合链
2. near-loop 自动闭合保留现状，单独回归，不在本轮一起重做

---

## 验收标准

1. 同一条单弯弧线，在明显不同绘制速度下，进入 spline 后的锚点数量稳定。
2. open stroke 首尾严格无 handle。
3. 所有中间锚点都存在非零长度 handle。
4. 简单弧线默认以最少控制点表达，目标为 3 点模型优先。
5. 复杂曲线只在误差需要处补点，不出现均匀堆点。
6. handle 长度与原笔触曲率变化趋势一致，视觉弧度明显比当前版本更贴近原笔触。
7. 不回归现有 near-loop 自动闭合与 spline 会话主链。

---

## Thought

这次最重要的取舍，是把“速度无关”放到拟合入口，而不是继续在选点阈值上做局部修修补补。

因为你要的三个约束其实是同一件事的三个面：

1. 端点无 handle：要求结果干净、可控
2. 中间点必有 handle：要求中间点真的是“曲线控制点”，不是假锚点
3. 控制点尽量少：要求模型表达的是“骨架”，不是输入采样痕迹

所以最合理的主线不是“如何在当前点云上选更多更聪明的 turn”，而是：

1. 先消除速度带来的点云差异
2. 再从最小模型开始
3. 只在误差真正需要时补点
4. 最后让每个留下来的中间点都承担明确的曲率表达职责

这样得到的 spline 才更像“原笔触的向量骨架”，而不是“输入采样的另一种表示”。
