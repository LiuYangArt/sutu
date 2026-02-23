# Free Transform Warp 软选择拖拽（对齐 Photoshop）落地计划 V2

**日期**: 2026-02-22  
**状态**: Draft（已根据架构 Review 修订）  
**关联文档**:
- `docs/plans/2026-02-21-free-transform-photoshop-alignment-design.md`
- `docs/postmortem/2026-02-22-free-transform-warp-ps-parity-and-context-menu-exclusivity.md`

## 0. 直接结论

这份 Review **有价值且可落地**，尤其是 3 点：

1. 连续形变场优于低分辨率离散网格（避免插值折角感）。
2. 全局柔和包络优于局部 `smoothstep` 硬门槛（避免边缘 pinching）。
3. `Screen -> UV` 反解应只在 `pointerdown` 做一次，避免 `pointermove` 每帧全局反解。

本计划已据此升级为 V2，核心模型为：
`WarpSurface(u,v) = CoonsBase(u,v) + ResidualContinuous(u,v)`。

---

## 1. Review 采纳结论（逐条）

## 1.1 已采纳

1. **连续场替代 7x7 离散 offsets**：采纳。  
   使用 `deformations[]` 记录局部拖拽事件，按核函数连续求值。
2. **边界包络改为全局多项式**：采纳。  
   默认 `E(u,v) = 16 * u * (1-u) * v * (1-v)`，边界严格为 0，内部平滑。
3. **反解性能策略**：采纳。  
   `pointerdown` 反解一次，`pointermove` 不做全局三角遍历。
4. **影响圈 UI**：部分采纳。  
   调试态显示，产品默认隐藏，优先对齐 PS 体感。

## 1.2 不直接照搬（工程化调整）

1. Review 示例里 `deltaUv -> 屏幕位移` 需要切向量映射，正确但实现复杂。  
   V2 首版改为存 `deltaCanvas`（画布坐标位移），先保证稳定可落地。
2. 连续场会带来“形变条目无限增长”风险。  
   V2 增加 `maxDeformations` 上限与合并策略，防止性能/历史体积失控。

---

## 2. 方案修订（Implementation Plan）

## 2.1 数据结构（连续形变场）

文件：`src/types/transform.ts`

新增：

```ts
export type WarpSoftFalloff = 'gaussian' | 'smooth';

export interface WarpSoftDeformation {
  centerUv: TransformPoint;     // [0,1] 参数域中心
  deltaCanvas: TransformPoint;  // 画布坐标位移（本轮拖拽累计）
  radiusUv: number;             // 影响半径（参数域）
  falloff: WarpSoftFalloff;
  strength: number;             // 强度系数
}

export interface WarpSoftFieldState {
  deformations: WarpSoftDeformation[];
  defaultRadiusUv: number;
  defaultFalloff: WarpSoftFalloff;
  defaultStrength: number;
  maxDeformations: number;
}
```

`WarpState` 新增：

```ts
softField?: WarpSoftFieldState;
```

默认建议：

1. `defaultRadiusUv = 0.28`（更接近“橡胶皮”体感）。
2. `defaultFalloff = 'gaussian'`。
3. `defaultStrength = 1.0`。
4. `maxDeformations = 24`。

兼容策略：

1. 老会话/老历史无 `softField` 时按空数组处理。
2. `TransformSnapshot` 与历史回放保留兼容。

---

## 2.2 数学层（边界锁定 + 连续残差）

文件：
- `src/components/Canvas/warpSurface.ts`
- `src/components/Canvas/transformMath.ts`

### A. 目标公式

1. `Base = getCoonsBasePoint(warp, u, v)`（沿用现有边界语义）。
2. `Residual = Σ_i( weight_i(u,v) * deltaCanvas_i ) * Envelope(u,v)`。
3. `Final = Base + Residual`。

### B. 包络函数（替换 V1 smoothstep 门槛）

默认：

`Envelope(u,v) = 16 * u * (1-u) * v * (1-v)`。

性质：

1. 四边界严格为 0（锁边）。
2. 中心值为 1。
3. 全局连续，无 `u≈m` 的硬截断。

### C. Falloff

1. `gaussian`: `exp(-distSq / (2 * sigma^2))`。
2. `smooth`: `t = clamp(1 - dist/r, 0, 1); t*t*(3-2*t)`。
3. 远点早退：`distSq > (3r)^2` 直接忽略。

### D. 反解与求值

1. 新增 `projectPointToWarpUv(point, warp, sourceBounds, subdivisions)`。
2. 仅在 `pointerdown` 调用一次（mesh + barycentric）。
3. `pointermove` 使用屏幕 delta 更新 active deformation 的 `deltaCanvas`。

---

## 2.3 交互层（Warp 内部软拖拽）

文件：
- `src/components/Canvas/transformHitTest.ts`
- `src/components/Canvas/useFreeTransformTool.ts`
- `src/components/Canvas/transformMath.ts`

改造点：

1. 新增 handle kind：`warp-soft-body`。
2. Warp 模式命中优先级：
   - 角 handle/角 anchor
   - 否则若点在 warp 区域内 => `warp-soft-body`
   - 否则 `none`
3. `pointerdown(warp-soft-body)`：
   - 求 `startUvCenter`（只做一次反解）
   - 创建并记录 `activeDeformationIndex`
   - 缓存 `startPointer`
4. `pointermove`：
   - `deltaCanvas = currentPointer - startPointer`
   - 更新当前 deformation 并 `applySnapshot(...)`
5. `pointerup`：
   - 结束 active deformation
   - 若位移过小则丢弃该 deformation（避免噪声条目）

---

## 2.4 模式切换与映射规则（补强 V1 疑虑点）

文件：`src/components/Canvas/useFreeTransformTool.ts`、`src/components/Canvas/transformMath.ts`

原则：

1. `warp` 内部拖拽写入 `softField.deformations`。
2. 切到 `scale/rotate/skew/distort/perspective` 时，`softField` 不丢失。
3. 对几何模式造成的整体 homography，需同步映射 deformation 的 `deltaCanvas`：
   - 使用局部向量映射近似：`delta' = H(p + delta) - H(p)`，`p` 取 deformation 对应当前曲面点。
4. 若映射失败（奇异矩阵）则回退为原值并告警日志（debug）。

---

## 2.5 Overlay 与产品体验

文件：`src/components/Canvas/TransformOverlay.tsx`

1. 九宫格仅参考显示，不可命中。
2. 影响圈：
   - `debug` 开关开启时显示（调参用）。
   - 产品默认隐藏，保持 PS Warp 体感。
3. 保留四角 anchor + 双 handle + 双击 smooth/corner 现有语义。

---

## 2.6 性能与稳定性门禁

文件：
- `src/components/Canvas/warpSurface.ts`
- `src/components/Canvas/warpMesh.ts`
- `src/components/Canvas/useFreeTransformTool.ts`

1. 连续场复杂度：`O(vertexCount * deformationCount)`。
2. 约束：
   - `deformationCount <= maxDeformations`（默认 24）
   - 超限后执行“近邻合并”而非无限追加
3. 细分策略：
   - 默认 `subdivisions >= 24`
   - 大变形可提升到 `32~48`
4. 严禁 `pointermove` 每帧全局 `Screen->UV` 反解。

---

## 3. Task List（V2）

| ID | 任务 | 主要文件 | 产出 |
| --- | --- | --- | --- |
| T1 | 定义 `WarpSoftFieldState / WarpSoftDeformation` 与默认值 | `src/types/transform.ts`, `src/components/Canvas/warpSurface.ts` | 类型可编译，兼容旧快照 |
| T2 | 实现 `evaluateWarpResidualContinuous` + 全局包络 | `src/components/Canvas/warpSurface.ts` | `Final = Coons + Residual` |
| T3 | 实现 `projectPointToWarpUv`（一次反解） | `src/components/Canvas/transformMath.ts` | `pointerdown` 可取稳定 uv |
| T4 | 接入 `warp-soft-body` 交互链路 | `src/components/Canvas/transformHitTest.ts`, `src/components/Canvas/useFreeTransformTool.ts` | 内部拖拽带 falloff |
| T5 | 补齐模式切换下 deformation 映射 | `src/components/Canvas/useFreeTransformTool.ts`, `src/components/Canvas/transformMath.ts` | warp <-> 几何模式无丢失 |
| T6 | 加入 `maxDeformations` 与合并策略 | `src/components/Canvas/warpSurface.ts` | 性能与历史体积受控 |
| T7 | Overlay 参考网格与 debug 圈 | `src/components/Canvas/TransformOverlay.tsx` | 调试可视化与产品体验分离 |
| T8 | 自动化测试补齐（数学/交互/回归） | `src/components/Canvas/__tests__/transformMath.test.ts`, `src/components/Canvas/__tests__/useFreeTransformTool.test.ts` | 新行为可验证 |

建议顺序：`T1 -> T2 -> T3 -> T4 -> T5 -> T6 -> T7 -> T8`。

---

## 4. 验证方案

## 4.1 自动化测试（必须）

`transformMath.test.ts` 新增：

1. `continuous residual keeps warp boundary unchanged`
2. `global envelope decays smoothly near edges`
3. `gaussian falloff decreases monotonically with distance`
4. `projectPointToWarpUv resolves stable uv for center hit`
5. `deformation merge keeps bounded count under maxDeformations`

`useFreeTransformTool.test.ts` 新增：

1. `warp body drag applies localized deformation with falloff`
2. `warp corner handles have higher hit priority than soft body`
3. `pointermove does not trigger repeated global uv inverse solving`
4. `mode switch preserves soft deformations`

并回归现有 Warp 用例：

1. 角 handle 拖拽生效
2. smooth/corner 双击切换
3. warp 边缘 AA 与 bottom span 不漏底

建议命令：

```bash
pnpm -s typecheck
pnpm -s vitest run src/components/Canvas/__tests__/transformMath.test.ts src/components/Canvas/__tests__/useFreeTransformTool.test.ts
```

## 4.2 手工测试（逐步）

1. 进入 `Ctrl/Cmd+T`，切到 `Warp`。
2. 在中心拖拽 40px，观察局部鼓起，远端缓慢衰减。
3. 在靠边位置拖拽，观察边界保持稳定且不过度堆积。
4. 拖拽角 handle，确认旧语义不变。
5. 在 `Warp` 与 `Scale/Rotate` 间切换并继续编辑，确认形变不丢失。
6. `Enter` 提交后 `Undo/Redo`，确认单条文档历史语义不变。

---

## 5. 风险、门禁与回滚

## 5.1 主要风险

1. 连续场条目积累导致评估成本上升。
2. 模式切换时 deformation 向量映射可能出现局部误差。
3. 参数默认值（半径/强度）若偏大，可能“拉全局过头”。

## 5.2 门禁

1. 边界不变量测试必须通过。
2. `pointermove` 性能门禁：无每帧全局反解。
3. 现有 Warp 回归测试全绿（AA、corner 行为、历史语义）。

## 5.3 回滚策略

1. 增加特性开关 `warpSoftBodyDragEnabled`。
2. 出现线上风险时可即时关闭软拖拽入口，保留角点/handle Warp。

---

## 6. 计划置信度与疑虑

**计划置信度**: `0.86`（高于 V1）  

剩余疑虑：

1. Photoshop 的真实默认半径/衰减曲线仍需对照实测调参。
2. 若后续明确要求“几何模式下 100% 数学严格映射 soft deformation”，需引入更严谨的局部微分映射（复杂度上升）。

在当前阶段，这份 V2 已经是“可实现、可测试、可回滚”的最优平衡版本。

