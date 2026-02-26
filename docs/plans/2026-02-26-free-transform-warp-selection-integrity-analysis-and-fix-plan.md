# Free Transform 选区完整性问题分析与修复方案（2026-02-26）

## 1. 直接结论

当前两个问题并非独立偶发，而是同一个系统性缺口的不同表现：**Transform 在“选区语义”与“采样语义”之间缺少可证明的一致性不变量**。

1. `warp` 偶发破坏选区外内容：根因是 `split selection` 路径下仍使用 `sourceBounds + edge padding + clamp` 采样策略，导致边界像素被“外抹”到选区外。
2. `lasso` 进入 Free Transform 后不操作直接 `Apply` 出现细缝：根因是 identity 场景仍走 GPU commit 重采样与 mask 变换，违反 no-op 语义。

建议采用“两阶段修复”：

1. **P0 止血**：先加 no-op 短路，保证 identity 绝对不改像素/选区。
2. **P1 根因修复**：将 warp 的边界采样策略改为“按选区类型分流”，CPU/GPU 同步收敛语义。

---

## 2. 问题定义与复现口径

### 2.1 Bug A：warp 会破坏选区外内容

复现口径（用户反馈）：

1. 先做 lasso 不规则选区。
2. 进入 Free Transform，切换 warp，拖拽角点/控制柄。
3. 观察到选区外出现异常覆盖（灰块/三角抹色）。

### 2.2 Bug B：lasso no-op apply 出现细缝

复现口径（用户反馈）：

1. lasso 建选区。
2. 进入 Free Transform。
3. 不拖拽、不改参数，直接 Apply。
4. 结果出现一圈细缝（边缘轻微变暗/变空）。

---

## 3. 第一性原理（不变量）

### 3.1 支撑域不变量（Support Invariant）

对“有选区的变换”，真正可写入的源域应是 `selection support`，不是 `source bounds rectangle`。  
若算法把“矩形包围盒”当作有效采样域，就会在非矩形选区（lasso）上产生外抹风险。

### 3.2 No-op 不变量（Identity Invariant）

当变换为 identity（几何未变、warp 未变）时：

1. 图层像素应字节级不变；
2. 选区 mask/path 应字节级不变；
3. 历史不应记录像素变更条目。

任何重采样、重投影、重分割都会引入不可逆误差，违反 no-op 定义。

### 3.3 预览/提交一致性不变量（Preview/Commit Parity）

preview 与 commit 必须共享同一套“inside 判定 + 边界容差 + clamp 策略”。  
一旦 preview 语义与 commit 语义分叉，用户看到的是 A，落盘的是 B，最终表现为“偶发”和“难复现”。

---

## 4. 现有链路与证据

### 4.1 选区拆分与 GPU/CPU 入口

1. 会话打开时，选区会拆分为 `baseImage + floatingImage`：  
   `src/components/Canvas/useFreeTransformTool.ts:287-315, 1717-1740`
2. split 源时，GPU 路径关闭 `useSelectionMask`（依赖 floating alpha）：  
   `src/components/Canvas/useFreeTransformTool.ts:1214-1224`

### 4.2 Bug A 关键证据（warp 外抹）

1. CPU warp 在 `baseImage` 场景固定使用边界 padding：  
   `src/components/Canvas/warpRasterizer.ts:434`
2. CPU warp 采样在 source 边界上使用 clamp（而非 outside=0）：  
   `src/components/Canvas/warpRasterizer.ts:56-64, 323-330`
3. GPU shader 同样固定 `SOURCE_BOUNDS_EDGE_PADDING = 0.75` 且对 source 坐标 clamp：  
   `src/gpu/shaders/tileTransformComposite.wgsl:17, 199-211`

结论：在不规则 lasso 下，边界点被允许从 bounds 外回拉到边缘采样，导致边界颜色向外扩散。

### 4.3 Bug B 关键证据（no-op 细缝）

1. commit 逻辑未在 identity 前置短路，GPU commit 仍会执行：  
   `src/components/Canvas/useFreeTransformTool.ts:1810-1865`
2. no-op 检查只用于“期望像素变化”的 fallback，identity 未覆盖：  
   `src/components/Canvas/useFreeTransformTool.ts:1888-1906`
3. identity 场景下，projective mask 其实已有直通快路径，但 GPU 分支优先走 transform mask：  
   `src/components/Canvas/useFreeTransformTool.ts:1919-1943`  
   `src/components/Canvas/useFreeTransformTool.ts:773-786`
4. GPU fragment 使用像素中心 + 双线性采样，identity 仍是重采样：  
   `src/gpu/shaders/tileTransformComposite.wgsl:178-184, 128-165`

结论：no-op 仍触发重采样/重投影，细缝是预期后果，不是随机噪声。

---

## 5. 根因归纳（从系统层）

### 5.1 根因 R1：Support Domain 选错

系统把 `sourceBounds` 同时用于：

1. 几何裁剪边界；
2. 采样有效域边界；
3. 边缘容差扩展（padding）。

这在矩形硬选区近似成立，但在 lasso 软选区失效。  
本质是“**几何包围盒**”被误当成“**内容支撑域**”。

### 5.2 根因 R2：No-op 语义未被建模为一等分支

当前 no-op 被当作普通 commit 的特例，而不是独立语义路径。  
因此系统仍执行 GPU commit、mask transform、history 推送，导致无意义误差累积。

### 5.3 根因 R3：历史与会话重建依赖 commit 后结果

commit 后会用 `afterImage + selectionAfter` 重建共享浮层会话。  
当上游本应 no-op 却做了重采样，后续 session 会把误差“合法化”并继续传播。

---

## 6. 修复方案设计

## 6.1 方案 A（推荐）：先止血再统一语义

### P0（低风险，立即止血）

目标：100% 保证 no-op 不改像素。

1. 在 `commitSession` 最前面增加 no-op 判定：  
   `isIdentityQuadForBounds(current.quad, current.sourceBounds) && isWarpDefaultForQuad(current.warp, current.quad)`
2. 命中 no-op 时：
   - 不调用 `commitGpuTransform`；
   - 不调用 `applyPreviewCpu(..., 'commit')`；
   - 选区直接复用 `selectionBefore`（不做 transform mask）；
   - history 走 no-op 语义（建议不入像素历史）；
   - 保持/复用当前 floating session，不再重新投影。

### P1（根因修复，warp 选区外写入）

目标：lasso 下 warp 永不影响选区外。

1. 增加 `selectionProfile`（至少区分）：
   - `hard-rect`（轴对齐硬边矩形）
   - `soft-irregular`（lasso/非矩形软边）
2. 采样策略分流：
   - `hard-rect`：允许 `padding + clamp`（保留此前“未变形边不漏底”收益）。
   - `soft-irregular`：禁用 bounds 外 clamp smear（outside 直接透明或强衰减）。
3. CPU/GPU 对齐：
   - CPU：`warpRasterizer` 使用同一 profile 策略；
   - GPU：`tileTransformComposite.wgsl` 把 padding 从常量改为 uniform，按 profile 设置。

### P2（收口）

1. 补齐诊断字段（profile、padding、是否 no-op short-circuit）。
2. 关闭临时兼容分支，保留单一语义。

---

## 6.2 方案 B（一次性重构）

直接引入“真实 support mask 采样约束”（统一以 mask/alpha support 做 inside 判定）。  
优点是理论更干净；缺点是改动面大，短期回归风险高，不适合先止血。

---

## 6.3 方案选择

推荐 **方案 A**：

1. 先解决用户当前两条阻断反馈；
2. 再逐步把采样语义收敛到可证明正确；
3. 改动面可控，可灰度上线。

---

## 7. Implementation Plan（中文）

1. 在 `useFreeTransformTool.commitSession` 增加 no-op 分支，确保 identity 提交零写入。
2. 在 transform payload 中增加 profile 相关字段（至少包含 `sourceEdgePaddingPx` 或等效开关）。
3. CPU warp/projective 采样函数按 profile 切换边界策略。
4. GPU transform uniform 与 shader 接入动态 padding/profile。
5. 统一 selection mask 变换的 identity 直通策略，避免 no-op 走重投影。
6. 增加单测/集成回归，覆盖“lasso warp 外抹”和“no-op apply 细缝”。
7. 手测矩阵回归后提交。

---

## 8. Task List（中文）

1. [ ] 新增 no-op 判定工具函数与 commit 早返回逻辑。  
2. [ ] 调整 no-op 下 selectionAfter/history/floating session 行为。  
3. [ ] 设计并接入 `selectionProfile`（openSession -> payload -> renderer）。  
4. [ ] CPU `warpRasterizer` 支持 profile 化边界策略。  
5. [ ] GPU `tileTransformComposite.wgsl` 支持 profile 化边界策略。  
6. [ ] 新增测试：`lasso no-op apply keeps pixels byte-identical`。  
7. [ ] 新增测试：`lasso warp does not write outside selection support`。  
8. [ ] 回归既有测试：`bottom span opaque`、`dark fringe`、`transform->move shared session`。  

---

## 9. 验证方案

### 9.1 自动化

新增/增强以下断言：

1. **No-op 像素一致性**：进入 transform 后直接 commit，`beforeImage === afterImage`（逐字节）。
2. **No-op 选区一致性**：`selectionMask` alpha 通道逐字节一致。
3. **Warp 支撑域一致性**：对 lasso case，选区外像素差异应为 0。
4. **既有回归不退化**：
   - warp 边缘 AA 与 bottom span；
   - dark fringe；
   - transform/move 共享浮层链路。

### 9.2 手测（给用户）

1. 画一块高对比色区域，做 lasso 选区。  
2. 进入 Free Transform -> Warp，连续拉 20 秒角点/控制柄。  
3. 观察选区外是否出现新色块/三角漏色。预期：没有。  
4. 重新做 lasso，进入 transform 后不操作直接 Apply。  
5. 放大到 400%，沿选区边界巡检。预期：无新增细缝。  
6. 再做“只拉上边”的回归场景。预期：底边不漏底。  

---

## 10. 风险与回滚

### 10.1 风险

1. 关闭 soft-irregular 的 padding 可能重新引入局部边缘欠覆盖。  
2. shader uniform 结构变更可能影响已有 transform pass。  
3. no-op 不入历史会改变部分用户对历史条目的预期。

### 10.2 缓解

1. 通过 profile 分流，仅对 `soft-irregular` 调整策略。  
2. 保留 feature flag（如 `gpuTransformWarpSelectionIntegrityV1`）灰度。  
3. 上线前用既有 transform 回归集全量验证。  

### 10.3 回滚

1. 立即关闭新 profile 开关，回退到现有 warp 路径。  
2. 保留 no-op 短路（该改动独立、安全、建议不回滚）。  

---

## 11. Thought（中文，当前置信度与疑点）

当前置信度：**0.84**。  

已高置信的点：

1. no-op 未短路是 bug B 的必要条件；
2. `padding + clamp` 在不规则选区下会造成外抹是 bug A 的主要驱动因子。

仍需实现阶段确认的点：

1. bug A 是否在 CPU/GPU 路径占比一致（建议加诊断计数确认线上主路径）；  
2. 对 `soft-irregular` 关闭 clamp 后，是否在极限曲率出现可见 underfill（需靠新增回归测试锁定）。

