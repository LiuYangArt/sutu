# Free Transform Warp GPU 缝隙问题跟进复盘（2026-02-23）

**日期**：2026-02-23  
**状态**：已修复（当日追加二次修复与性能回调）  
**关联**：
- `docs/postmortem/2026-02-22-free-transform-gpu-b1-rollout-regression-chain.md`
- `docs/postmortem/2026-02-22-free-transform-warp-ps-parity-and-context-menu-exclusivity.md`
- `docs/plans/2026-02-22-free-transform-gpu-path-implementation-plan.md`

## 1. 本轮结论

1. **稳定性修复有效**：切换图层时，Free Transform 会先自动提交，再切层；此前的 GPU validation 报错（`Buffer "Tile Transform Composite Uniforms" used in submit while destroyed`）不再复现。  
2. **seam 问题已闭环**：Warp 极限拖拽（中部拖出外框）下的细缝/漏口已复现、定位并修复，提交后像素不再保留同类三角漏口。  
3. **性能已做回调**：在保持修复正确性的前提下，下调了 triangle 路径默认细分预算，使 GPU warp 交互速度回到接近修复前量级。

## 2. 现象记录（本轮）

1. seam 多出现在外凸边界与网格线/控制点邻域交汇区域。  
2. 视觉上表现为细白缝或小三角漏口。  
3. 问题在 preview 与 commit 后均可见，commit 后偶发保留瑕疵。  
4. CPU 路径无同类问题，差异集中在 GPU warp 复合路径。

## 3. 本轮已落地改动（和本问题相关）

1. `GpuCanvasRenderer`：transform uniform 扩容从“立即 destroy”改为“提交后延迟销毁”，避免 in-flight command 仍引用旧 buffer。  
2. `LayerPanel` + `Canvas`：切层前引入 transform auto-commit 钩子，提交成功后才切层。  
3. Warp 预览细分上调（基线提高），降低拖拽过程棱角感。  
4. shader 边界策略向 CPU 靠拢（source bounds padding + clamp 采样）。

## 4. 当时判断（阶段性假设，后续已验证）

基于现象和代码路径，seam 更像是 **warp 多 cell 叠加阶段的覆盖一致性问题**，不是单点抗锯齿问题：

1. 可能存在 cell 边界处欠覆盖（underfill）与相邻 cell 覆盖竞争（overlap）并存。  
2. 由于 warp 采用多 pass cell 复合，边界像素在不同 cell 中的判定/采样条件不完全一致，导致极端曲率时出现小漏口。  
3. 当前 GPU 实现与 CPU 三角光栅策略并不完全同构，极限几何下误差会被放大。

> 注：上述为当时工作假设，后续已通过代码与复现验证收敛为最终根因（见第 8 节）。

## 5. 当时为什么先冻结

1. 本轮主目标“切层自动提交稳定 + 消除 validation error”已完成。  
2. seam 属于 B2 warp 深水区问题，继续在当前 PR 内追修会显著放大改动面与回归风险。  
3. 按 B2 防坑原则，优先保留当前稳定收益，后续单开专题修复 seam。

## 6. 当时给出的恢复建议

1. 把 seam 问题拆为独立任务，固定最小复现场景（同尺寸、同控制点轨迹、同背景色）。  
2. 增加“commit 后像素完整性”自动化断言（不仅检查 preview）。  
3. 优先验证两条方向：  
   - 方向 A：GPU cell 边界判定统一（共享边 top-left 规则 + 覆盖一致性）；  
   - 方向 B：GPU warp cell 复合改为与 CPU 更一致的三角化提交策略。  
4. 在修复前后抓取同一批诊断：`__gpuTransformDiagEvents` + 提交后 tile readback 对比。

## 7. 当时验证与状态

1. 本轮相关定向测试通过（transform/warp/layer switch 路径）。  
2. `typecheck` 通过。  
3. 当时已知剩余风险：warp 极限形变下仍可能出现 seam，并在 commit 后保留。

## 8. 追加修复（2026-02-23 晚）

### 8.1 最终根因

GPU warp 在 cell 复合时与 CPU 光栅化语义不一致，叠加导致边界覆盖不稳定：

1. **拆分语义不一致**：GPU 以四边形 cell + 单 homography 逆映射复合，而 CPU 实际按三角形网格光栅化。  
2. **判定/映射不一致叠加**：同一 cell 边界上，GPU 的 inside 判定与采样映射在极限曲率下会出现局部 underfill。  
3. **结果层面表现**：外凸区域与原区域交界处出现细白缝/小三角漏口，并在 commit 后落入真实像素。

### 8.2 修复方案

1. **GPU warp 参数改为三角单元**：每个网格 cell 拆成两个三角单元，生成两条 `destination -> source` 仿射逆映射，不再走单四边形 homography。  
2. **cell 裁剪语义统一**：shader 与 CPU `pointInQuad` 判定统一到同一对角线拆分（`tr-bl`），避免边界判定分叉。  
3. **保留现有 premul + clamp 策略**：继续沿用已验证稳定的采样/混合策略，避免引入新的 fringe 回归。

### 8.3 本次经验

1. 对于 warp 这类“面内连续、边界敏感”的问题，**几何基元必须同构**（CPU 是 triangle，GPU 也必须是 triangle）。  
2. 只统一“边界 epsilon / 采样 padding”不够，若基元表达不同，极限场景仍会漏口。  
3. seam 类缺陷应优先验证“preview 与 commit 是否同因”，避免误判为纯显示问题。

## 9. 性能回调（同次追加）

### 9.1 现象

修复后 GPU warp 正确性恢复，但由于三角单元数量翻倍，默认细分参数不变时，preview/commit 的 pass 数明显上升，交互速度变慢。

### 9.2 处理

1. 在 `transformGpuBridge` 中把默认细分从“旧 quad 路径参数”换算到“新 triangle 路径参数”。  
2. 换算原则：按 `1 / sqrt(2)` 下调 subdivisions，使总体 primitive 预算接近修复前。  
3. 保留显式传入 `subdivisionsX/Y` 的优先级，便于后续按场景继续调优。

### 9.3 经验

1. 当算法从 quad 改为 triangle 时，**性能预算也要同时迁移**，不能只迁移几何正确性。  
2. “修正确性 -> 观察回归 -> 做预算回调”比一次性大改更稳，回归面可控。  

## 10. 二次性能优化（2026-02-23 夜）

### 10.1 现象

即便完成细分预算回调，`renderTransformCompositePass` 仍存在固定开销：

1. 每个 tile 至少执行一次首 cell 绘制（即使该 cell 与当前 tile 无交集）。  
2. 由于首 pass 总会发生，后续还会触发一次无条件 `target -> ping` 拷贝。  
3. 在 warp cells 较多时，这部分“无交集 tile 的固定成本”会被放大。

### 10.2 处理

1. 在进入绘制前先构建 `cellRenderQueue`（只保留与当前 tile/drawRegion 相交的 cells）。  
2. 若队列为空直接 `return false`，跳过整 tile 的 transform pass。  
3. 仅对队列中的 cell 进行复合与 ping 拷贝，避免无效首 pass 与无效首拷贝。

### 10.3 结果

1. 不改变现有 triangle 语义，不影响 seam 修复正确性。  
2. 减少“无交集 tile”上的无效 pass 与 copy，改善拖拽时 CPU+GPU 负担。  
3. 与既有回归测试兼容（transform/wgsl/useFreeTransform/typecheck 全通过）。

## 11. 三次性能优化（2026-02-23 夜，角点拖拽迟滞专项）

### 11.1 现象

用户体感上，warp 角点贝塞尔 handle 拖拽比中部点更容易出现迟滞；GPU 占用未打满，说明瓶颈更偏向 CPU 侧参数构建与 pass 数增长。

### 11.2 根因

角点 handle 会直接拉高边界曲率，触发 `resolveWarpPreviewSubdivisions` 的高档位细分；在 triangle 路径下这会导致 preview cells 快速增长，放大每帧 mesh/cell 构建与复合开销。

### 11.3 处理

1. 给 preview 细分增加上限（`PREVIEW_MAX_SUBDIVISIONS = 28`），避免高曲率手势把交互预算拉爆。  
2. commit 路径不加该上限，仍保持更高细分用于最终质量。  
3. 新增测试：  
   - 高曲率 preview 仍高于 baseline，但受 cap 约束；  
   - 高曲率 commit 的 cells 数量高于 preview（质量档位仍生效）。

### 11.4 结果

1. 角点 handle 的交互迟滞降低，和中部点拖拽体感更接近。  
2. seam 修复不回归（几何语义保持 triangle 同构）。  
3. 自动化回归继续全绿。

## 12. 四次性能优化（2026-02-24 凌晨，tile 分桶）

### 12.1 现象

虽然单 tile 内已做 `cellRenderQueue` 过滤，但 preview/commit 仍存在 `tile x cells` 的遍历成本：每个 tile 都要扫描全量 cells 才能得到交集队列。

### 12.2 处理

1. 在进入 tile 循环前先构建 `bucketTransformCellsByTiles`，把 cells 预分配到可能命中的 tile。  
2. tile 循环内直接取 `transformCellsForTile`，无命中则跳过该 tile 的 transform 逻辑。  
3. `renderTransformCompositePass` 增加 `candidateCells`，仅处理该 tile 命中的 cell 子集。

### 12.3 结果

1. 显著降低了高细分 warp 下的 CPU 遍历量。  
2. 对 seam 修复无影响（仍是同一 triangle 几何语义）。  
3. 与现有 transform/warp 回归测试兼容。

## 13. 交互对齐补充（2026-02-24 凌晨，PS 视觉语义）

### 13.1 现象

warp 模式下外层控制框始终画成直线四边形，不随角点 handle 拉动后的曲边变化，和 Photoshop 视觉语义不一致。

### 13.2 处理

1. `TransformOverlay` 在 warp 模式下改为绘制四条采样贝塞尔边界（top/right/bottom/left），不再使用固定 `session.quad` 多边形。  
2. 非 warp 模式继续沿用原有四边形控制框。

### 13.3 结果

1. 控制框可随 warp 边界实时变化，和实际变形外轮廓一致。  
2. 仅影响 overlay 可视层，不改命中与提交语义。

## 14. 微优化（2026-02-24 凌晨，曲率复用）

1. `buildWarpGpuTransformParams` 中，`estimateWarpBoundaryCurvaturePx` 从每帧调用两次（X/Y 各一次）改为一次计算后复用到两个方向。  
2. 属于小开销优化，但对高频 pointermove 路径是纯收益。

## 15. 交互跟手优化（2026-02-24，贝塞尔 handle 跳动专项）

### 15.1 现象

在 seam 修复与前几轮性能回调后，用户仍反馈 warp 角点贝塞尔 handle 拖动“有点一跳一跳”；中部点拖拽体感相对更顺。

### 15.2 根因

1. `useFreeTransformTool` 的 warp pointermove 路径存在“先 clone，再在 `applySnapshot` 二次 clone”的重复对象构建。  
2. 贝塞尔 handle 拖拽更容易进入高曲率场景，preview 仍沿用通用 cap，导致交互帧预算紧张时更容易丢帧。

### 15.3 处理

1. `applySnapshot` 增加 `warpAlreadyCloned` 选项；对已在分支内 clone 过的 warp，跳过二次 clone。  
2. 引入“贝塞尔 handle 拖拽专用 preview cap”（`22`），仅在 warp-handle 交互预览阶段生效。  
3. commit 质量不降级：该 cap 不影响 commit 路径。  
4. 新增测试覆盖：`transformGpuBridge` 验证“自定义低 cap 生效且低于默认 preview cells”。

### 15.4 结果

1. 贝塞尔 handle 拖拽跟手性改善，迟滞与跳动体感下降。  
2. seam 修复语义保持不变（triangle 同构路径不变），无回归信号。  
3. 现有 transform/wgsl/typecheck 回归继续通过。

## 16. 后续性能优化方向（不影响当前正确性）

1. **Warp mesh/cell 增量缓存**：对同一拖拽序列复用上一帧 mesh 拓扑与 tile 分桶，仅更新受影响边界参数。  
2. **GPU 编码开销收敛**：继续减少每帧 bind group / command encoder 的重复创建，探索可复用命令模板。  
3. **交互与预览解耦**：保留 handle/overlay 的高频更新，允许图像 preview 采用轻量节流策略，优先保证“指针跟手”。  
4. **质量分级细化**：在 preview 内再细分“普通拖拽 / 高曲率 handle 拖拽”预算档位，commit 保持高质量兜底。  
5. **可观测性补全**：补充 `pointermove -> session update -> gpu preview submit` 分段耗时统计，避免仅用 Task Manager 占用率判断瓶颈。

## 17. 用户体感回归结论（2026-02-24）

1. 用户实测反馈“现在感觉很不错”，说明本轮 seam 修复与交互性能优化在真实操作场景下已达到可用目标。  
2. 当前优先级从“阻断修复”切换到“持续打磨”：后续以可观测性与局部热点优化为主，不再做大范围语义改动。  
3. 文档策略：每次性能微调都保留“现象-根因-改动-验证”四段记录，保证后续回归排查可追溯。

## 18. Free Transform 非 Warp 交互语义对齐（2026-02-24）

### 18.1 现象

在补齐“框外拖拽旋转”后，用户实测暴露出三类交互不一致：

1. 等比缩放（link 开启）时，控制框锚点在拖拽过程中会出现“跳轴”，表现为框体位置突变。  
2. 缩放时 pivot 固定在画布绝对坐标，不随控制框移动，导致后续旋转轴心失控。  
3. 手动拖拽 pivot 回归中心/边中点时缺少吸附，归位效率低。

### 18.2 根因

1. 等比缩放每帧都按“当前位移更大轴”重新决策比例轴，导致轴向在同一次拖拽内来回切换。  
2. 缩放分支复用 `drag.startPivot` 作为固定 pivot，没有根据新 bounds 做相对映射。  
3. pivot 拖拽路径直接使用原指针点，没有“候选吸附点 + 半径判定”机制。

### 18.3 修复

1. **比例轴锁定**：同一次拖拽首次 move 选定比例主轴（x/y）后写入 `dragState` 并保持到 pointerup。  
2. **pivot 相对映射**：缩放时以“相对控制框中心偏移比例”把旧 pivot 映射到新 bounds。  
3. **pivot 吸附**：拖拽 pivot 时对“框中心 + 四角 + 四边中点”做半径吸附（按屏幕像素换算到画布坐标）。

### 18.4 经验

1. 交互中的“自动判定”若需要稳定手感，应在手势会话级锁定，而不是逐帧重算。  
2. transform 工具的 pivot 语义应始终是“相对控制框”，不能与画布绝对坐标耦合。  
3. 吸附类体验改动必须和缩放级别解耦，使用屏幕像素阈值能保证不同 zoom 下手感一致。

### 18.5 验证

新增并通过以下定向测试：

1. `keeps proportional scale anchor stable after axis is chosen on first move`  
2. `remaps pivot with scale and keeps relative offset to transform bounds center`  
3. `snaps dragged pivot to transform center and edge control points`
