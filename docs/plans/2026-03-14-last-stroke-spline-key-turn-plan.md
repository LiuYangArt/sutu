# 2026-03-14 最后一笔 Spline 关键转折骨架化计划

## 1. 背景与问题复盘

当前生成策略存在三个核心问题（与你截图一致）：

1. 过度关注局部曲率，导致局部“抠细节”，但丢失整笔大走向。
2. 锚点分布缺乏语义分层，出现“该有点的地方没点，不该有点的地方堆点”。
3. handle 分配与可见性不稳定，编辑负担大，结果不够“简洁可控”。

结果表现为：生成后的 spline 看起来比原笔触更乱、更不顺。

---

## 2. 目标效果（对齐图 2 预期）

1. 只保留关键转折点，默认输出“可操作骨架”，而不是高保真点云拟合。
2. 锚点数量应由原笔触走向与转折复杂度决定，而不是固定上限；简单笔触可少点，复杂长笔触允许自然增点。
3. 端点不显示 handle（等价 handle 在锚点位置）。
4. 只有关键转折锚点需要可拖拽 handle，其余点不暴露或弱化 handle。
5. 优先保持“整体大走向连续平滑”，允许与原笔触局部细节有偏差。
6. 进入 Spline 编辑态后，`Ctrl+Z/Ctrl+Shift+Z` 仅作用于该工具的会话内历史，不触发全局 history undo/redo；直到 Commit 或 Cancel 结束会话。

---

## 3. 方案总览（单一路径）

采用“**先骨架、后细化**”的两阶段策略，替代当前“曲率优先直接选点”：

1. 阶段 A：提取全局骨架（trend skeleton）
2. 阶段 B：在骨架上最小化补点（仅在必要转折处）

核心原则：**全局走向优先于局部曲率**。

---

## 4. 算法设计（V2）

### 4.1 预处理

1. 输入点去重 + 轻量平滑（保端点）。
2. 计算弧长参数、切线方向、转角、局部偏离误差。

### 4.2 骨架候选点提取（候选池）

固定保留：

1. 起点/终点（open path）。
2. 全局峰值/谷值附近的方向极值点。
3. 方向变化符号切换点（拐弯语义点）。

候选合并规则：

1. 对近邻候选做弧长窗口 NMS（非极大值抑制），避免“转折簇”堆点。
2. 对同一转折簇只保留一个主锚点。

### 4.3 锚点选择（误差驱动 + 软上限）

1. 先从候选池选出骨架点，满足最小弧长间距。
2. 将“关键转折点”设为强制保留，不参与删除。
3. 以走向误差为主循环：若误差超阈值，仅在“最大误差段”补 1 点，重复直到达标。
4. 引入软上限（由转折复杂度估算）仅做异常防爆；当误差仍超阈值时允许突破软上限继续补点。
5. 禁止按均匀索引补点，防止重新引入“中段堆点”。

### 4.4 Handle 生成

1. 端点：`handleIn/handleOut = anchor`。
2. 关键转折锚点：分配可编辑 handle，长度由邻段长度与转角共同约束。
3. 非关键锚点：handle 自动、短化或隐藏，不作为主要编辑目标。
4. 增加单调/反折保护，抑制反向鼓包与局部自交。

### 4.5 质量门限（生成后检查）

1. 走向误差：对平滑后原路径做弧长采样，计算最大偏差与均方偏差。
2. 若误差不达标：仅在最大误差段插入锚点，不全局加密。
3. 若锚点超预算：回退删除“贡献最小”的锚点。

---

## 5. 交互策略

1. Overlay 默认只强调关键锚点/关键 handle，弱化非关键控制元素。
2. 首尾锚点不显示 handle（保持你期望的操作简洁性）。
3. 保留 Commit/Cancel/Closed，不改现有会话语义。

### 5.1 Spline 工具内历史（新增强制需求）

1. Spline 编辑会话维护独立 `undoStack/redoStack`，存储 `SplinePathModel` 快照。
2. 每次有效编辑动作（anchor/handle 拖拽完成、closed 切换）入栈一次，拖拽过程中不连续刷栈。
3. 会话激活时，`Ctrl+Z` 优先消费 `undoStack`，`Ctrl+Shift+Z`（或 `Ctrl+Y`）优先消费 `redoStack`。
4. 会话激活期间，禁止将快捷键透传到全局文档历史（即不会撤销到画布其他历史项）。
5. Commit 成功后，工具内历史销毁；Cancel 时工具内历史同样销毁，不写入全局 history。
6. 行为参考：
   - 曲线面板的会话隔离模型（`begin/preview/commit/cancel` 生命周期隔离）。
   - 自由变换工具的本地撤销模型（`canLocalUndo/canLocalRedo + onUndoLocal/onRedoLocal` 路由）。

---

## 6. 代码改动范围

1. `src/components/Canvas/splineStroke/fitStrokeToCubicSpline.ts`
2. `src/components/Canvas/splineStroke/types.ts`（如需补充锚点角色元信息）
3. `src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts`（新增本地 `undo/redo` 栈与快照操作）
4. `src/components/Canvas/StrokeSplineOverlay.tsx`（按锚点角色显示/隐藏 handle）
5. `src/components/Canvas/index.tsx`（接入本地 undo/redo 路由，阻断全局历史快捷键）
6. `src/components/Canvas/useKeyboardShortcuts.ts`（或等价入口，增加 Spline 会话优先级）
7. `src/components/Canvas/__tests__/fitStrokeToCubicSpline.test.ts`
8. `src/components/Canvas/__tests__/sampleSplineStroke.test.ts`
9. `src/components/Canvas/__tests__/usePointerHandlers.test.ts`（保证触发链路不回归）
10. `src/components/Canvas/__tests__/useLastStrokeSplineSession*.test.ts`（新增本地历史行为测试）

---

## 7. Implementation Plan（中文）

1. 先重构 `fitStrokeToCubicSpline`：拆出“候选点提取 / 骨架选点 / 误差驱动补点 / handle 构建”四个纯函数。
2. 引入锚点角色（关键转折 vs 非关键）并在 Overlay 层按角色控制 handle 可见性与可编辑性。
3. 接入误差门限循环（最大误差段补点），确保“先保走向，再补细节”。
4. 在 `useLastStrokeSplineSession` 增加会话内 `undo/redo` 栈，并定义“动作入栈粒度”（拖拽结束入栈）。
5. 在 `Canvas/index.tsx` / 快捷键入口增加 `onUndoLocal/onRedoLocal` 路由：会话激活时优先消费本地历史并阻断全局历史。
6. 用“复杂度估算 + 软上限”替代固定点上限，并保留突破软上限的误差兜底分支。
7. 补齐测试与基线样例，确保结果稳定且可回归。

---

## 8. Task List（中文）

1. 定义锚点候选评分与簇合并规则（NMS + 最小弧长间距）。
2. 完成骨架优先选点函数，并替换现有均匀补点逻辑。
3. 增加误差驱动补点循环（可突破软上限）与贡献最小点回退策略。
4. 实现关键锚点 handle 暴露规则与端点 handle 收敛规则。
5. 为 Spline 会话增加 `undoStack/redoStack` 与 `pushLocalSnapshot/undoLocal/redoLocal`。
6. 接入 Ctrl+Z 本地优先路由，并在会话激活期间阻断全局历史撤销。
7. 编写单测：端点无 handle、走向误差上界、关键转折必保、转折簇不堆点、复杂长笔触可增点、会话内 undo/redo 正确。
8. 执行标准验证脚本并记录结果。

---

## 9. 验收标准

1. 开放 S 形笔触：简单笔触默认保持低锚点；复杂长笔触在误差需要时可增加锚点，且分布仍以关键转折为主。
2. 视觉上大走向与原笔触一致，不再出现“局部更抖更乱”。
3. 首尾点无 handle；关键转折处有可编辑 handle。
4. 编辑体验：拖关键点时轨迹响应连续、可预测。
5. Spline 编辑态下 `Ctrl+Z` 仅撤回工具内最近一次编辑动作，不影响全局历史。
6. Commit/Cancel 后会话内历史被清空，快捷键恢复到全局历史语义。
7. 现有长按触发、Commit/Cancel、history 语义不回归。

---

## 10. 风险与防护

1. 风险：锚点过少导致偏差增大。  
   防护：误差驱动补点，只补最大误差段。
2. 风险：锚点过多回到“乱点”状态。  
   防护：软上限预警 + 转折簇合并 + 贡献最小点回退（不牺牲误差达标）。
3. 风险：handle 自动化导致局部反折。  
   防护：反折检测与长度上限收紧。

---

## 11. Thought（中文）

这次的关键不是“更聪明地选更多点”，而是先把路径抽成“可编辑骨架”。  
用户要的是“少而准、可控、平滑”，因此策略必须从“局部拟合优先”切到“全局走向优先 + 必要处补点”。只有这样，结果才会接近图 2 的操作体验和视觉稳定性。
