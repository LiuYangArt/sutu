# Free Transform 选区完整性与 Warp 方格空洞复盘（2026-02-26）

**日期**：2026-02-26
**状态**：已修复（用户复测通过）
**关联计划**：`docs/plans/2026-02-26-free-transform-warp-selection-integrity-analysis-and-fix-plan.md`

## 1. 直接结论

本次是同一条链路上的两类故障叠加，不是单点偶发：

1. `no-op apply` 仍走 commit 重采样，违反 identity 不变量，导致选区内容短暂“消失/异常重建”。
2. warp 在大画布（如 A4）出现选区外透明方格，根因是 **tile 目标先清空再局部绘制** 与 **脏区/分桶边界过紧** 共同导致未覆盖区域落成透明。

## 2. 用户可见现象

1. Apply transform 后选区内内容看似消失；做一次新的选区填充后又“回来”。
2. warp 拖拽时，选区外出现透明棋盘格块（多为矩形/三角块）。
3. 在更大画布上更容易复现（tile 覆盖与脏区边界问题被放大）。

## 3. 根因分析（最终）

### 3.1 No-op 语义未前置建模

1. identity 场景未在 `commitSession` 前置短路，仍走 GPU/CPU commit 流程。
2. 这会触发无意义重采样、selection 重投影与会话重建，破坏“零变更提交应字节不变”的不变量。

### 3.2 Transform tile 复合的目标初始化策略不稳

1. 旧逻辑仅在“非 full-tile drawRegion”时才先拷贝旧 tile 到目标纹理。
2. 但 warp 的 `drawRegion` 可能是 full tile，而实际 cell 覆盖是稀疏局部。
3. 一旦以 clear 起步且只绘制局部 cell，未触达区域保持透明，最终显示为棋盘格空洞。

### 3.3 边界覆盖保护不足（大画布下更明显）

1. warp dirty rect 与 tile 分桶边界缺少足够 margin/epsilon。
2. 在高曲率与大尺寸场景，部分边缘 tile 会被漏算或只被部分覆盖，放大空洞概率。

## 4. 修复落地

### 4.1 P0：No-op commit 短路（强不变量）

1. 新增 `isNoOpTransformSession`（identity quad + default warp）。
2. 命中 no-op 时直接短路：
   - 不走 GPU commit / CPU commit；
   - 选区复用 `selectionBefore`；
   - 维护共享 floating session；
   - 清会话并刷新渲染，不写入像素历史。

### 4.2 P1：选区语义分流（hard-rect vs soft-irregular）

1. 引入 `selectionProfile`，从会话打开到 transform payload 全链路传递。
2. `soft-irregular`（lasso）禁用 source bounds clamp smear（`sourceEdgePaddingPx=0`、`clamp=false`）。
3. `hard-rect` 保留受控 padding + clamp，维持原有抗缝收益。
4. CPU `warpRasterizer` 与 GPU shader 同步为同一策略。

### 4.3 P2：修复棋盘格空洞的渲染链路根因

1. `GpuCanvasRenderer` 在 preview/commit 的 transform pass 前，**统一先拷贝 existing tile 到目标纹理**。
2. transform pass 统一 `loadExistingTarget: true`，禁止 clear+局部绘制导致透明泄漏。
3. cell 覆盖与分桶计算加入 `TRANSFORM_CELL_EPSILON` 保护。
4. 脏区保护：
   - `transformGpuBridge`：warp dirty rect 增加 `WARP_DIRTY_RECT_MARGIN_PX`；
   - `Canvas/index.tsx`：脏 tile 解析前做 `inflateTransformDirtyRect`（结合 `sourceEdgePaddingPx` 与 guard）。

## 5. 验证结果

### 5.1 自动化

通过以下回归与类型检查：

1. `src/gpu/layers/GpuCanvasRenderer.transform.test.ts`
2. `src/components/Canvas/__tests__/transformGpuBridge.test.ts`
3. `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
4. `src/gpu/layers/tileTransformCompositeShader.test.ts`
5. `pnpm typecheck`

### 5.2 手测

1. 用户复测确认：不再出现空白方块。
2. no-op apply 与 warp 高频拖拽场景均未再复现“选区外透明块/内容消失”。

## 6. 经验沉淀

1. `drawRegion == full tile` 不等于“cell 覆盖 full tile”，transform 类 pass 不能据此省略目标预填充。
2. 对 transform/wap 这类局部覆盖算法，目标纹理初始化必须优先保证“未触达像素继承旧值”。
3. no-op 不是普通 commit 的特例，必须作为一等分支前置。
4. 大画布问题通常是 tile 边界与 epsilon/dirty rect 保护不足的放大器，需单独纳入回归矩阵。

## 7. 防回归约束

1. 保留 no-op 短路测试：`lasso no-op apply byte-identical`。
2. 保留 lasso warp 支撑域测试：选区外像素差异必须为 0。
3. 保留 renderer 文本断言：transform 目标预填充与 `loadExistingTarget: true` 不可移除。
4. 任何 transform dirty-rect 或 tile 分桶调整，必须在大画布（A4 等）场景复测一次。
