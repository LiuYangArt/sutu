# Free Transform Warp 对齐与右键菜单互斥复盘（2026-02-22）

**日期**：2026-02-22  
**状态**：已修复（类型检查与关键回归测试通过）

## 背景

本轮目标是继续把 Free Transform 的 Warp 模式向 Photoshop 默认行为对齐，并补齐 transform 期间的右键模式切换体验。  
用户连续反馈了两组高频问题：

1. Warp 外轮廓与九宫格控制语义不一致，导致“面包型”边界和误操作点过多。
2. 右键菜单视觉不一致，且 Layer 菜单与 Transform 菜单可同时显示。

## 现象与根因

### 现象 A：Warp 内部网格影响边界轮廓

- 九宫格与边界交点被当作边界曲线真实控制点参与求值。
- 拖动内部/边缘点后，边界出现不符合 PS 的起伏。

**根因**：曲面求值把“内部锚点残差场”直接叠加到了边界上，破坏了“边界仅由四角 + 角点 handle 决定”的语义。

### 现象 B：角点 handle 联动导致难以保持尖角

- 拖一个 handle，另一侧被联动镜像，尖角难以保留。

**根因**：默认交互采用 smooth 联动，而 PS 常用流程里默认更接近 corner（可独立拉两侧 handle）。

### 现象 C：右键菜单同时显示且样式不统一

- Transform 菜单是新样式，Layer 菜单是既有样式，两者视觉割裂。
- 打开一个菜单不会关闭另一个，导致两个 context menu 同屏。

**根因**：缺少全局菜单互斥协调机制，各菜单只做本地打开/关闭。

## 修复方案

### 1) Warp 语义收敛到 PS 默认核心

1. Warp overlay 仅保留四角 anchor 与四角双 handle，移除边中点与内部点交互展示。  
2. 默认角点 `smooth = false`，handle 独立移动；双击角点再切换 smooth/corner。  
3. 曲面求值先回退为 Coons base，移除残差场对边界的影响，保证边界只受四角与 handle 控制。  
4. hit-test 在 warp 模式只命中 corner anchors + corner handles，禁用 legacy 中点命中。

### 2) Warp 抗锯齿对齐 Auto 路径

1. Warp 光栅化加入“中心采样 + 边缘超采样（4 子样本）”策略。  
2. 边缘判定改为源边界距离阈值（`EDGE_AA_THRESHOLD`），而不是仅按目标三角形重心权重。  
3. selection mask warp 使用同一 AA 判定链路，减少像素与 mask 边界不一致。

### 3) 右键菜单对齐与互斥

1. Transform 右键菜单改为复用 Layer 右键菜单 class（`layer-context-menu` / `context-menu-item`）。  
2. 增加全局菜单打开事件（`paintboard:context-menu-opened`），任一菜单打开时广播，其他菜单收到后立即关闭。  
3. Transform 菜单保留右键打开、左键外部关闭、Esc 关闭、会话结束自动关闭。

## 关键改动文件

- `src/components/Canvas/useFreeTransformTool.ts`
- `src/components/Canvas/transformMath.ts`
- `src/components/Canvas/transformHitTest.ts`
- `src/components/Canvas/TransformOverlay.tsx`
- `src/components/Canvas/warpSurface.ts`
- `src/components/Canvas/warpMesh.ts`
- `src/components/Canvas/warpRasterizer.ts`
- `src/components/Canvas/index.tsx`
- `src/components/LayerPanel/index.tsx`
- `src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
- `src/components/Canvas/__tests__/transformMath.test.ts`

## 验证

已通过：

1. `pnpm -s typecheck`
2. `pnpm -s vitest run src/components/Canvas/__tests__/transformMath.test.ts src/components/Canvas/__tests__/useFreeTransformTool.test.ts`
3. `pnpm -s vitest run src/components/Toolbar/__tests__/Toolbar.i18n.test.tsx`

新增关键回归点：

1. warp 角点 handle 拖动后像素变化，且 opposite handle 默认不联动。  
2. warp 边缘存在 AA 过渡（partial alpha）。  
3. warp 双击角点可切 smooth/corner。  
4. context menu 打开互斥（Layer 与 Transform 不可同时显示）。

## 经验沉淀

1. **先锁语义，再加自由度**：PS Warp 的边界语义是“四角+handle 控边界，内部网格控内部”，不要反过来。  
2. **UI 组件优先复用，不做平行体系**：菜单这类通用视觉元素，新功能优先复用现有 class 与交互约束。  
3. **全局浮层必须有互斥协议**：多模块各自管理菜单会天然冲突，必须有统一事件或 registry 协调。  
4. **AA 判定优先用几何真值**：边缘是否超采样应基于源域边界，不要依赖局部插值权重近似。  
5. **先补“可失败测试”再迭代视觉**：交互和像素链路必须一起回归，否则“看起来接近”很容易复发。

## 后续建议

1. 提取统一 `context-menu bus` 小模块，避免多个组件复制事件名与监听逻辑。  
2. 在 Playwright 增加“菜单互斥 + warp 角点行为”的可视化回归用例。  
3. 下一轮再恢复九宫格内部编辑时，必须保证内部点不参与边界曲线端点求值。

---

## 补充复盘：Warp 边缘漏底（二次定位，2026-02-22）

### 新现象

- 在 `Warp` 中仅拉动顶部角点 handle，底边（视觉上未变形的边）仍出现明显锯齿和漏底。  
- 与 Photoshop 对比时，Sutu 底边 alpha 发生系统性下降，而不是仅在曲边局部出现 AA 过渡。

### 根因

1. **采样坐标系不一致**：warp 光栅路径在像素中心判定与子采样中额外使用了 `+0.5` 偏移，和 projective 路径不一致。  
   结果：在边界像素上更容易落入“半覆盖”分支，导致本应不透明的边被错误稀释。  
2. **子采样有效性判定偏差**：子样本仅按目标三角形内外裁剪，未先按源域边界进行统一过滤，遇到网格剖分线与边界叠加时易欠覆盖。  
3. **边界容差过紧**：base 合成路径需要更稳定的 source 边界容差，避免浮点/插值抖动触发不必要的边缘 AA。

### 修复

1. warp 路径采样坐标对齐 projective（去除额外半像素偏移）。  
2. 子样本改为先做 barycentric 映射，再按 source bounds + padding 判定有效性。  
3. `baseImage` 合成场景引入 `sourceEdgePadding`，降低未变形边的误判概率。  
4. `selection mask warp` 复用同一套 source 边界判定策略，避免像素/遮罩边界行为分叉。

### 回归保障

- 新增用例：`keeps unchanged bottom span opaque after warp top-handle drag`，锁定“只动上边 handle，底边中段不应漏底”。  
- 回归命令：  
  1. `pnpm -s vitest run src/components/Canvas/__tests__/useFreeTransformTool.test.ts src/components/Canvas/__tests__/transformMath.test.ts`  
  2. `pnpm -s typecheck`
