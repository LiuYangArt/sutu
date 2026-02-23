# Free Transform Warp GPU 缝隙问题跟进复盘（2026-02-23）

**日期**：2026-02-23  
**状态**：部分收敛，问题冻结（先不继续修）  
**关联**：
- `docs/postmortem/2026-02-22-free-transform-gpu-b1-rollout-regression-chain.md`
- `docs/postmortem/2026-02-22-free-transform-warp-ps-parity-and-context-menu-exclusivity.md`
- `docs/plans/2026-02-22-free-transform-gpu-path-implementation-plan.md`

## 1. 本轮结论

1. **已确认修复**：切换图层时，Free Transform 会先自动提交，再切层；此前的 GPU validation 报错（`Buffer "Tile Transform Composite Uniforms" used in submit while destroyed`）不再复现。  
2. **仍未解决**：Warp 在极限拖拽（中部拖出外框）下仍出现细缝/漏口，且**提交后仍有概率保留到最终像素**，说明不是纯预览问题。  
3. **决策**：该 seam 问题本轮先冻结，不继续追修；先保留当前稳定性改进并提交。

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

## 4. 当前判断（未定案）

基于现象和代码路径，seam 更像是 **warp 多 cell 叠加阶段的覆盖一致性问题**，不是单点抗锯齿问题：

1. 可能存在 cell 边界处欠覆盖（underfill）与相邻 cell 覆盖竞争（overlap）并存。  
2. 由于 warp 采用多 pass cell 复合，边界像素在不同 cell 中的判定/采样条件不完全一致，导致极端曲率时出现小漏口。  
3. 当前 GPU 实现与 CPU 三角光栅策略并不完全同构，极限几何下误差会被放大。

> 注：以上为工作假设，不作为最终根因结论。

## 5. 为什么先冻结

1. 本轮主目标“切层自动提交稳定 + 消除 validation error”已完成。  
2. seam 属于 B2 warp 深水区问题，继续在当前 PR 内追修会显著放大改动面与回归风险。  
3. 按 B2 防坑原则，优先保留当前稳定收益，后续单开专题修复 seam。

## 6. 后续恢复修复时建议

1. 把 seam 问题拆为独立任务，固定最小复现场景（同尺寸、同控制点轨迹、同背景色）。  
2. 增加“commit 后像素完整性”自动化断言（不仅检查 preview）。  
3. 优先验证两条方向：  
   - 方向 A：GPU cell 边界判定统一（共享边 top-left 规则 + 覆盖一致性）；  
   - 方向 B：GPU warp cell 复合改为与 CPU 更一致的三角化提交策略。  
4. 在修复前后抓取同一批诊断：`__gpuTransformDiagEvents` + 提交后 tile readback 对比。

## 7. 验证与状态

1. 本轮相关定向测试通过（transform/warp/layer switch 路径）。  
2. `typecheck` 通过。  
3. 已知剩余风险：warp 极限形变下仍可能出现 seam，并在 commit 后保留。
