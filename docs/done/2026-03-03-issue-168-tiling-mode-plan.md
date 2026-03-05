# Issue #168 Tiling 绘图模式详细实施计划（v1）

**日期**: 2026-03-03  
**状态**: Draft v1（待评审）  
**关联 Issue**: `#168`  
**目标分支**: `feat/168-tiling-tiling`

## Implementation Plan

## 1. 直接结论

建议按“**先闭环核心绘制语义，再落地九宫格预览**”推进，分两条主线并行但分阶段验收：

1. 主线 A（必须）：实现 `Tiling` 模式下跨边缘连续绘制，保证导出后可无缝拼接。  
2. 主线 B（必须）：实现九宫格实例预览开关，且仅在 `Tiling` 开启时可用；周边实例采用节流刷新，优先不影响中心绘制延迟。  

推荐技术路径：**在 dab 级别做环面（torus）位置扩展**，而不是修改输入链路或强行改写 pointer 坐标；九宫格预览先采用低风险渲染方案并加性能门禁，如出现 readback/延迟回归再切换到 GPU 多实例方案。

---

## 2. 需求映射（Issue -> 可执行目标）

### 2.1 需求 1：工具栏新增 `Tiling` 开关

- 在 `BrushToolbar` 增加 `Tiling` 按钮（`tool-option-btn` 风格）。
- 状态来自 `useToolStore`，默认 `false`，持久化。

### 2.2 需求 2：跨边缘连续绘制（左右/上下）

- 当主笔触 dab 接近边界时，自动在对侧生成镜像 dab（含角落组合）。
- 保持当前输入入口不变：`UnifiedSessionRouterV3 + IngressGateStateV3` 不改路由、不加旁路。
- 要求中心画布历史与导出结果天然无缝（不依赖导出时后处理）。

### 2.3 需求 3：九宫格实例预览 + 独立开关

- `Tiling Preview` 开关放在 `Tiling` 后面。
- 当 `tilingEnabled=false` 时，`tilingPreviewEnabled` 强制不可编辑（UI disabled + 状态约束）。
- 中心画布保持可绘制；周边 8 个实例只做预览，不可命中编辑。

### 2.4 验收目标（Issue 建议）

- 四角连续画线后，导出图可无缝拼接。
- 关闭开关恢复原行为，不影响现有输入/绘制链路。
- 中低端设备上开启模式后，延迟和帧率劣化可控。

---

## 3. 方案对比与选型

### 方案 A（推荐）：Dab 扩展复制 + 节流九宫格预览

**思路**  
不改输入坐标；在 `useBrushRenderer` 的 `stampDab`/`stampSecondaryDab` 前做“环面扩展坐标”计算，按半径判断是否跨边界并复制到对侧。九宫格预览作为独立渲染层，节流刷新。

**优点**

1. 不触碰统一输入链路，回归风险低。  
2. CPU/GPU 两条笔刷路径都可复用同一扩展逻辑。  
3. 可快速落地并通过测试覆盖核心语义。  

**缺点**

1. 边界附近 dab 数量增加，局部 GPU/CPU 负载上升。  
2. 九宫格预览若实现不当，可能引入额外拷贝成本。  

### 方案 B：输入点坐标直接 wrap（不推荐）

**思路**  
在 pointer 坐标层做 `x/y` 取模，直接把输入点折回画布内部。

**问题**

1. 跨边界时会出现长线插值跳变（例如 799 -> 1），不符合连续手感。  
2. 影响统一入口与后续工具语义，回归面太大。  

### 方案 C：GPU 合成器原生九实例渲染（作为升级备选）

**思路**  
在 `GpuCanvasRenderer` 显示 pass 直接绘制 3x3 实例。

**优点**  
理论上最优，避免潜在 readback。

**缺点**  
改动面大，涉及 tile 合成显示管线，首版交付风险高。

**结论**  
先执行方案 A。若 A 的九宫格路径触发明显性能回归或隐式 readback 风险，再升级到方案 C。

---

## 4. 约束与不变量

1. **输入链路不变**：`wintab/macnative/pointerevent -> UnifiedSessionRouterV3 + Gate -> brush pipeline`。  
2. **禁止新增输入旁路**：不新增绕过统一入口的写队列路径。  
3. **GPU-first 原则**：实时绘制不引入必需 readback；若预览路径存在潜在 readback，必须降频并可切换到 stroke-end-only。  
4. **i18n 约束**：新增文案同步 `en-US/zh-CN`，不硬编码 UI 文案。  
5. **回退安全**：`tilingEnabled=false` 时行为与当前主分支一致。

---

## 5. 详细设计

### 5.1 状态模型与持久化

目标文件：

1. `src/stores/tool.ts`  
2. `src/stores/__tests__/tool.test.ts`

新增字段（全局工具状态）：

1. `tilingEnabled: boolean`（默认 `false`）  
2. `tilingPreviewEnabled: boolean`（默认 `false`）

新增 action：

1. `setTilingEnabled(enabled: boolean)`  
2. `toggleTiling()`  
3. `setTilingPreviewEnabled(enabled: boolean)`  
4. `toggleTilingPreview()`

状态约束：

1. 当 `tilingEnabled=false` 时，`tilingPreviewEnabled` 自动归零。  
2. `setTilingPreviewEnabled(true)` 需先检查 `tilingEnabled===true`。  

持久化：

1. `persist.version` 从 `9` 升级到 `10`。  
2. `migrate` 对旧版本补齐两个字段默认值。  
3. `partialize` 纳入这两个字段，保证重启恢复。

### 5.2 工具栏与文案

目标文件：

1. `src/components/Toolbar/BrushToolbar.tsx`  
2. `src/components/Toolbar/Toolbar.css`  
3. `src/locales/en-US.json`  
4. `src/locales/zh-CN.json`  
5. `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`

交互设计：

1. 新增 `Tiling` 按钮（toggle，active 态可见）。  
2. 新增 `Tiling Preview` 按钮。  
3. 当 `tilingEnabled=false` 时，`Tiling Preview` 按钮 disabled。  

i18n key（建议）：

1. `toolbar.brush.tiling`  
2. `toolbar.brush.tilingPreview`  
3. `toolbar.brush.tilingPreviewDisabledHint`

### 5.3 跨边缘连续绘制（核心算法）

目标文件：

1. `src/components/Canvas/useBrushRenderer.ts`  
2. （建议新增）`src/components/Canvas/tilingDab.ts`（纯函数 + 可测）

核心策略：

1. 保持输入点原始连续坐标，不在 pointer 层做 wrap。  
2. 在每个最终 dab（含 scatter 后位置）落盘前，计算“环面扩展坐标集”。  
3. 坐标集包含中心 + 必要的左右/上下/四角镜像（最多 9 个，通常 1-4 个）。  

建议算法（抽象）：

1. `baseX = mod(x, width)`，`baseY = mod(y, height)`。  
2. 根据 `effectiveRadius` 判断是否触边：  
   - `baseX - r < 0` -> 加 `+width`  
   - `baseX + r >= width` -> 加 `-width`  
   - `baseY - r < 0` -> 加 `+height`  
   - `baseY + r >= height` -> 加 `-height`  
3. 组合 X/Y 偏移得到镜像坐标并逐个 `stamp`。

覆盖范围：

1. `stampDabToBackend`（主 dab）  
2. `stampSecondaryDabs`（dual brush secondary dab）

说明：

1. 不改 `usePointerHandlers`，避免破坏入口路由与手势语义。  
2. 现有 dirty-rect/commit 逻辑可沿用，镜像 dab 会自然并入 dirty tiles。  

### 5.4 九宫格实例预览（中心可绘，周边仅展示）

目标文件：

1. `src/components/Canvas/index.tsx`  
2. `src/components/Canvas/Canvas.css`  
3. （建议新增）`src/components/Canvas/tilingPreview.ts`（调度/绘制纯函数）

实现要点：

1. 新增 `tiling-preview` 渲染层（pointer-events: none）。  
2. 以中心画布显示区域 `(offsetX, offsetY, width*scale, height*scale)` 为基准，绘制 8 个邻域实例。  
3. 中心实例仍由现有主画布渲染，不在预览层重复绘制中心。  

刷新策略（首版）：

1. 非绘制中：正常刷新（随 `compositeAndRender/renderGpuFrame` 同步）。  
2. 绘制中：节流刷新（建议 10-15 FPS）。  
3. 笔触结束：强制刷新一次，保证停笔后预览一致。  

降级策略：

1. 若监测到预览刷新开销超阈值，自动降级为 `stroke-end-only`。  
2. 降级不影响中心绘制；仅降低周边实例新鲜度。

### 5.5 与 GPU-first/no-readback 的兼容策略

1. 预览实现必须增加开关化策略，不得把 readback 变成硬依赖。  
2. 在 GPU 主链路下，优先验证预览路径是否触发可感知 readback 开销。  
3. 如出现明显回归，保留升级路径：将九宫格绘制迁移到 `GpuCanvasRenderer` 显示 pass（方案 C）。

### 5.6 非目标（本 Issue 不做）

1. 不实现“平铺选择区（selection）语义扩展”。  
2. 不增加 tiling 快捷键（后续可作为独立 issue）。  
3. 不改导出格式或历史系统结构。

---

## 6. 分阶段计划与退出条件

### Phase 0：PoC 与基线（必须）

任务：

1. 建立 tiling dab 扩展纯函数与测试样例。  
2. 建立九宫格预览最小 PoC（含节流开关）。  
3. 采集基线（开启/关闭 tiling 与 preview 的延迟差异）。  

退出条件：

1. 能确认选定预览路径不会显著拖慢中心绘制。  
2. 有可复用的性能阈值用于后续门禁。

### Phase 1：状态与 UI（必须）

任务：

1. `useToolStore` 字段/action/persist 版本迁移落地。  
2. `BrushToolbar` 两个开关 + i18n 完整接入。  
3. disabled 逻辑与样式完成。

退出条件：

1. 刷新后状态可恢复。  
2. `tiling=false` 时 `preview` 无法打开。  

### Phase 2：跨边缘连续绘制（必须）

任务：

1. 主 dab 环面扩展接入。  
2. dual secondary dab 同步扩展。  
3. CPU/GPU 路径均通过。

退出条件：

1. 边界连续线可在对侧实时延续。  
2. 关闭 tiling 后回归到旧行为。  

### Phase 3：九宫格预览（必须）

任务：

1. 预览层渲染与刷新调度接入。  
2. 绘制中节流 + 笔触结束强制刷新。  
3. 性能阈值超限自动降级。

退出条件：

1. 中心画布交互不受明显影响。  
2. 周边实例在可接受时延内反映中心变化。  

### Phase 4：测试与回归（必须）

任务：

1. 单元测试补齐（见第 7 节）。  
2. 关键 Canvas/Toolbar/store 回归通过。  
3. 手工验收脚本执行并记录。

退出条件：

1. 新增测试全绿。  
2. 既有输入链路与 GPU 门禁无回归。

---

## 7. 测试矩阵（自动化）

建议新增测试：

1. `src/components/Canvas/__tests__/tilingDab.test.ts`  
   - 非边界不复制  
   - 左/右/上/下触边复制  
   - 四角复制  
   - 坐标远超画布时的 modulo 正确性  
2. `src/components/Canvas/__tests__/useBrushRenderer.tiling.test.ts`  
   - `tilingEnabled=true` 时 `stampDab` 触发镜像写入  
   - `tilingEnabled=false` 时调用次数与旧逻辑一致  
3. `src/stores/__tests__/tool.test.ts`  
   - 新字段默认值、toggle 行为、persist/rehydrate、migrate v9->v10  
4. `src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`  
   - 新开关文案渲染、preview disabled 语义

建议执行命令：

1. `pnpm -s vitest src/components/Canvas/__tests__/tilingDab.test.ts`  
2. `pnpm -s vitest src/components/Canvas/__tests__/useBrushRenderer.tiling.test.ts`  
3. `pnpm -s vitest src/stores/__tests__/tool.test.ts`  
4. `pnpm -s vitest src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`  
5. `pnpm -s typecheck`

---

## 8. 人工验收步骤（给用户执行）

### 场景 A：跨边缘连续绘制

1. 打开 `Tiling`，关闭 `Tiling Preview`。  
2. 在画布右边缘向外拖动画线，再从左边缘观察是否有同步落笔。  
3. 重复上下边缘与四角。  
4. 预期：对侧同步出现连续笔触，无断裂、无长线跳变。

### 场景 B：九宫格预览联动

1. 打开 `Tiling` 与 `Tiling Preview`。  
2. 在中心画布画一条跨边界笔触。  
3. 预期：周边 8 个实例可看到拼接关系，中心绘制流畅度无明显下降。

### 场景 C：开关回退

1. 关闭 `Tiling`。  
2. 预期：`Tiling Preview` 自动禁用；绘制行为恢复普通模式。

### 场景 D：导出无缝验证

1. 开启 `Tiling` 后在四边/四角画线。  
2. 导出 PNG。  
3. 在外部查看器中平铺该图（或重复拼接 2x2）。  
4. 预期：接缝连续，无明显断层。

### 场景 E：性能可接受

1. 在中低端设备上分别测试：`普通`、`仅 Tiling`、`Tiling+Preview`。  
2. 每种模式连续绘制 20 秒。  
3. 预期：`Tiling+Preview` 可有轻微劣化，但不出现明显拖笔和卡顿尖峰。

---

## 9. 风险与回滚策略

### 风险 1：边界复制导致局部性能抖动

- 对策：仅在触边半径内复制，不做全量 9 倍写入。  
- 回滚：保留 feature flag，可快速关闭 tiling 扩展。

### 风险 2：九宫格预览引入额外开销

- 对策：节流 + stroke-end 强制刷新 + 超阈值降级。  
- 回滚：独立关闭 preview，不影响 tiling 绘制主功能。

### 风险 3：持久化迁移破坏旧配置

- 对策：version+migrate 单测覆盖。  
- 回滚：迁移函数保守补默认，不删旧字段。

---

## Task List

- [ ] T0: 完成 `tiling dab` 纯函数设计与单测样例（含 corner case）  
- [ ] T1: `tool` store 新增 `tilingEnabled/tilingPreviewEnabled` + persist v10 迁移  
- [ ] T2: `BrushToolbar` 新增两个开关 + disabled 逻辑 + i18n 双语补齐  
- [ ] T3: `useBrushRenderer` 接入主 dab/secondary dab 跨边缘扩展  
- [ ] T4: `Canvas` 接入九宫格预览层与节流刷新调度  
- [ ] T5: 自动化测试补齐（Canvas/Toolbar/store）并跑通 typecheck  
- [ ] T6: 执行手工验收（跨边缘、九宫格、导出拼接、性能）并记录结论

---

## Thought（思考与疑虑）

**当前置信度**: `0.84`（中高）

主要疑虑：

1. `WebGPU canvas -> 预览层` 的实现若选择不当，可能产生隐式开销，需在 Phase 0 先做 PoC 验证。  
2. 双笔刷 secondary dab 在边界复制后的视觉一致性需专门回归（尤其散布+角度组合）。  
3. 九宫格预览在极大画布和高缩放下的绘制成本可能波动，必须保留降级档（stroke-end-only）。  

当前计划已把这些不确定点前置到基线与 PoC 阶段，避免先大改后返工。

