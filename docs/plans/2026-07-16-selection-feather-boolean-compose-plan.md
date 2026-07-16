# 选区 Boolean 后整体羽化修复计划（Handoff）

> 日期：2026-07-16
> 状态：已确认，待实现
> 当前基线：`master@d47e6c62`
> 关联：`docs/plans/2026-07-16-selection-feather-implementation-plan-v2.md`
> 本文只覆盖“工具栏羽化参与 Boolean 组合时产生接缝”的后续修正；未被本文覆盖的羽化 UI、异步任务和右键对话框约束继续沿用 V2。

## 1. 目标

修复开启工具栏 Feather 后，使用 Add / Subtract / Intersect 组合选区时，旧选区软边残留在组合内部并形成接缝、凹口或 Alpha 低谷的问题。

目标语义：

```text
新建/追加的硬形状
        ↓
与 selectionSourceMask 做 Boolean
        ↓
得到本次完整组合的 source mask
        ↓
对完整组合统一应用当前工具栏 Feather
        ↓
selectionMask（绘画、填充、GPU、导出消费）
```

核心公式：

```text
正确：Feather(Boolean(sourceBase, hardShape), currentRadius)
当前：Boolean(previousFeatheredMask, Feather(hardShape, currentRadius))
```

## 2. 已确认产品决策

以下语义已经由用户确认，不再作为开放问题：

1. 工具栏 Feather 是“下一次选区创建或组合完成后，整个组合选区使用的羽化参数”。
2. 如果旧选区以 20px 创建，随后把工具栏改为 5px 并执行 Add，最终整个组合选区按 5px 重新羽化。
3. 单独修改工具栏数值不改变当前选区，也不触发 Worker。
4. New / Add / Subtract / Intersect 都遵循“Boolean 后整体羽化”。
5. 右键“Feather Selection”仍是显式的破坏性操作：对当前有效选区继续羽化，并把结果烘焙为后续 Boolean 的新 source base。
6. 蚂蚁线只从最终有效 mask 派生，不能作为 source mask 的重建来源。

## 3. 根因与当前证据

当前实现位于：

- `src/workers/selectionFeather.worker.ts`
- `src/stores/selectionMaskOperations.ts`
- `src/utils/selectionAlgorithms.ts`
- `src/stores/selection.ts`

现有 `commit-shape` 顺序是：

1. 栅格化本次硬形状。
2. 只对本次形状调用 `featherSelectionMask`。
3. 使用 `combineMasks(baseMask, featheredShape, mode)` 合并。

Add 使用 `max(baseAlpha, addedAlpha)`。两个已经独立羽化的软边相接时，原边界的低 Alpha 不会被完整组合重新计算，因此内部可能留下接缝。Subtract 和 Intersect 同样存在“滤镜与 Boolean 顺序不符合目标语义”的问题。

V2 文档当前写的是“只羽化本次新形状，再执行 Boolean”，本计划明确覆盖该条语义。实现完成后必须同步修改 V2 对应段落，避免文档继续指导错误顺序。

## 4. 状态模型

### 4.1 两份 mask 的职责

在 Selection Store 中引入两种明确状态：

- `selectionSourceMask`：下一次工具栏 Boolean 的输入真值。
- `selectionMask`：当前有效选区权重，是绘画、填充、移动内容、GPU、导出等消费者的唯一输入。

硬规则：

1. 两份 mask 必须在一次选区 mutation 中原子更新。
2. 没有选区时两者都为 `null`。
3. `selectionPath`、`bounds`、`hasSelection`始终从最终 `selectionMask`派生。
4. 渲染和内容编辑消费者不得读取 `selectionSourceMask`。
5. `selectionSourceMask`不得从 `selectionPath`或 Alpha=128 轮廓反推。
6. source mask 通常是 Boolean 后、工具栏羽化前的形状，但经过右键羽化、Invert 或变换重采样后允许是灰度 mask；因此不要命名为 `hardMask`。
7. 不保存“当前选区的总羽化半径”；当前有效结果由两份 mask 直接表达。

### 4.2 紧凑表示

不要给 Store 和 50 步历史额外增加一份整图 RGBA `ImageData`。

新增紧凑类型，建议放在 `src/stores/selectionSourceMask.ts`：

```ts
interface SelectionSourceMask {
  documentWidth: number;
  documentHeight: number;
  bounds: SelectionBounds;
  alpha: Uint8ClampedArray; // bounds-sized, row-major
}
```

约束：

- source 只保存 Alpha。
- source 只保存有效 bounds ROI。
- 类型必须不可变使用；每次 mutation 产生新对象。
- 提供集中 helper：从 `ImageData`压缩、展开为临时 `ImageData`、平移、检测有效 bounds、估算字节数。
- 不允许各调用方自行编写 ROI 索引逻辑；复杂度应隐藏在 source-mask module 的小 Interface 后。

最终 `selectionMask`暂时继续使用现有整图 `ImageData`，避免扩大 GPU/画笔消费者改造范围。

## 5. Selection Mask Operation Interface

调整 `src/stores/selectionMaskOperations.ts` 的 operation contract。

建议形态：

```ts
type SelectionMaskOperation =
  | {
      kind: 'commit-shape';
      path: SelectionPoint[];
      mode: SelectionMode;
      featherRadiusPx: number;
      baseSourceMask: SelectionSourceMask | null;
      documentWidth: number;
      documentHeight: number;
    }
  | {
      kind: 'feather-current';
      sourceMask: ImageData;
      sourceBounds: SelectionBounds;
      radiusPx: number;
    };

type SelectionMaskOperationResult = {
  sourceMask: SelectionSourceMask | null;
  mask: ImageData;
  hasSelection: boolean;
  path: SelectionPoint[][];
  bounds: SelectionBounds | null;
};
```

这个 module 是选区计算的 seam。Store 只提交一次 operation 并原子接收结果，不应了解 Worker 内部的 rasterize / Boolean / blur 顺序。

### 5.1 `commit-shape`算法

Worker 和测试用本地 adapter 必须执行完全相同的语义：

1. 将 path 栅格化为本次硬形状 source。
2. 根据 mode 计算 composed source：
   - New：hard shape。
   - Add：`max(baseSource, hardShape)`。
   - Subtract：`max(0, baseSource - hardShape)`。
   - Intersect：`min(baseSource, hardShape)`。
3. 对 composed source 的 bounds 按羽化 support padding 扩展 ROI。
4. radius = 0 时，有效 mask 与 composed source 逐像素一致。
5. radius > 0 时，只对完整 composed source 羽化一次。
6. 从最终有效 mask 派生 path、bounds、hasSelection。
7. 同时返回 composed source 和最终有效 mask。

不得保留“先羽化 hardShape，再与旧 `selectionMask`组合”的兼容分支。

### 5.2 `feather-current`算法

右键 Feather Selection：

1. 输入当前最终 `selectionMask`。
2. 对其继续羽化一次。
3. 最终结果同时成为：
   - 新 `selectionMask`。
   - 压缩后的新 `selectionSourceMask`。
4. 这一步称为 bake；后续 Boolean 不恢复到右键羽化之前的几何。

### 5.3 原子失败语义

operation 开始时保留旧的两份 mask，只更新 pending/job metadata。

- 成功：一次 set 同时提交 source、effective、path、bounds、hasSelection。
- Worker error：旧选区完整保留，只清除 pending，并补充上下文后抛出。
- Cancel / stale / superseded：不得提交任意一份新 mask。
- 禁止出现 source 已更新、effective 仍旧，或反过来的中间可见状态。

## 6. Store 与 Snapshot 改造

修改 `src/stores/selection.ts`：

1. `SelectionState`增加必需字段 `selectionSourceMask: SelectionSourceMask | null`。
2. `SelectionSnapshot`增加同名必需字段，不使用 optional 绕过调用点迁移。
3. `didSelectionChange`比较 source 引用。
4. `createSnapshot`和 `applySnapshot`保存/恢复 source。
5. 所有 selection mutation 必须明确处理 source：
   - commitSelection
   - featherCurrentSelection
   - selectAll
   - deselectAll
   - invertSelection
   - commitMove
   - commitMoveByOffset
   - applySnapshot
6. 测试或工具中所有手工构造的 `SelectionSnapshot`同步补齐字段，利用 TypeScript 编译错误定位遗漏。
7. `getSelectionMaskForLayer`继续只返回最终 `selectionMask`。

各操作语义：

| 操作 | source 更新 | effective 更新 |
| --- | --- | --- |
| New/Add/Subtract/Intersect | Boolean 后 composed source | 对 composed source 应用工具栏 radius |
| Select All | 全画布硬 source | 与 source 相同 |
| Deselect | null | null |
| Invert | 将当前 effective 反相后 bake 为 source | 反相结果 |
| Right-click Feather | 羽化结果 bake 为 source | 羽化结果 |
| Undo/Redo | 从 snapshot 恢复 | 从 snapshot 恢复 |

## 7. 移动、浮动会话与自由变换

### 7.1 Move

`commitMoveByOffset`必须对 source 和 effective 使用相同整数位移：

- source 使用紧凑 ROI translate helper。
- effective 继续使用 `translateSelectionMask`。
- path/bounds 从移动后的 effective 派生或平移，但不得用 path 重建任意 mask。

旧 `commitMove`虽然当前生产调用不明显，仍被测试覆盖。实现时二选一：

1. 让它计算位移并复用 `commitMoveByOffset`；推荐。
2. 若能证明已无生产入口，单独任务删除该 Interface 和测试。

不得继续使用 `resolveSelectionGeometryFromContours`重建软选区。

### 7.2 Snapshot / floating session

因为 Move、浮动会话和 Move → Transform handoff 都携带 `SelectionSnapshot`，必需字段迁移会覆盖主要链路。重点检查：

- `src/components/Canvas/freeTransform/freeTransformSessionStateUtils.ts`
- `src/components/Canvas/moveTool/floatingSelectionTransformHandoff.ts`
- `src/components/Canvas/moveTool/sessionPreparation.ts`
- `src/stores/floatingSelectionSession.ts`
- `src/components/Canvas/floatingEdit/*`

`cloneSelectionSnapshot`必须深拷贝紧凑 source 的 Alpha buffer。

### 7.3 Free Transform / Warp

提交变换时必须对 source 和 effective 应用同一个几何映射：

- Projective：复用 `transformSelectionMaskProjective`。
- Warp：复用 `transformSelectionMaskWarp`。
- source 可在提交边界临时展开为 `ImageData`，完成变换后再次压缩；不要让临时整图进入 Store 或 History。
- 两者使用相同 session sourceBounds / quad / warp，保证下一次 Boolean 不跳回变换前位置。
- path/bounds 只从变换后的 effective mask 派生。

需要修改手工构造 `selectionBefore`和 transform commit snapshot 的位置，特别是 `useFreeTransformSessionController.ts`。

## 8. Skysphere

本任务不引入球面羽化；继续遵守 V2 中“Skysphere 不启用普通 0-padding Feather”的约束。

但 Skysphere 选区提交必须维护 source invariant：

- `commitSkysphereSelectionMask`的 Boolean base 改为 source mask，而不是默认读取 effective mask。
- 因为本任务不应用球面 Feather，提交结果的 source 与 effective 可相同。
- `commitSkysphereCreationPath`必须同时写入两份 mask。
- 不允许普通画布 Feather Worker 悄悄处理经纬贴图水平接缝。

## 9. 历史与内存

History 的 `SelectionSnapshot`保存 source 引用，沿用当前不可变快照策略。

验收要求：

1. Undo 后再次 Add，必须以 Undo 恢复的 source 为 base。
2. Redo 后再次 Boolean 同理。
3. 4096×4096、25% 选区的 source 内存接近 ROI Alpha 大小，不得固定增加 64 MiB RGBA。
4. 日志或测试 helper 能报告：
   - source ROI 宽高。
   - source Alpha 字节数。
   - Worker 输入/输出 transfer 字节数。
5. 临时展开的 source `ImageData`不能被历史引用。

本任务不要求重写现有最终 `selectionMask`的整图存储；若最终 mask 历史内存仍过高，另立任务处理，不与接缝修复混杂。

## 10. 测试计划

### 10.1 算法单测

在 `src/stores/__tests__/selectionMaskOperations.test.ts`或新建聚焦测试中加入：

1. Add + feather 的结果逐像素等于 `Feather(Boolean(hardA, hardB), radius)`。
2. 结果不等于旧公式 `Boolean(Feather(hardA), Feather(hardB))`的已知接缝 fixture。
3. 两个相交圆/矩形在内部连接处没有 Alpha 局部低谷。
4. Subtract 等于“先硬减去、再整体羽化”。
5. Intersect 等于“先硬相交、再整体羽化”。
6. radius 0 与现有硬边 Boolean 逐像素一致。
7. 20px New 后改 5px Add，整个结果等于 hard union 的 5px 羽化。
8. 右键 Feather 后 source 被 bake；后续 Add 使用 baked source。
9. source ROI bounds 和 alpha buffer 尺寸正确。

Worker 与 local adapter 应共享纯算法 module，避免测试通过但 Worker 顺序不同。不要复制两套实现。

### 10.2 Store / History

覆盖：

- commit 成功后 source/effective 原子更新。
- Worker 失败、取消、stale 时两份旧 mask 都保留。
- createSnapshot / applySnapshot。
- Undo / Redo 后继续 Boolean。
- selectAll / deselect / invert。
- 最大 Alpha 低于 128 时 hasSelection 仍由 Alpha>0 判断。

### 10.3 Move / Transform

覆盖：

- Move 后两份 mask 位移一致。
- Cancel 不改变任意 mask。
- Projective 和 Warp 后 source/effective 都处于新位置。
- Transform 后再次 Add 不出现旧位置选区或接缝。
- Move → Transform handoff 与 Cancel 恢复包含 source。

### 10.4 视觉验证

使用 Codex 内置浏览器验证本地 Web 页面，先确认开发服务器 URL。

固定场景：

1. Feather 20px，新建圆形选区。
2. Add 一个明显重叠的圆形选区。
3. 在内部连接处执行 Auto Fill 或蒙版可视化。
4. 记录修复前后截图，确认内部无接缝，外轮廓整体连续。
5. 将 Feather 从 20px 改为 5px 后再次 Add，确认整个选区统一变窄。
6. 验证 Subtract / Intersect。
7. 验证右键 Feather 后继续 Add。
8. 验证 Undo / Redo、Move、Free Transform 后再 Add。

截图和浏览器日志写入可由 agent 读取的 artifacts 目录，并在交付摘要中给出绝对路径。

## 11. 建议实施顺序

建议按以下小提交推进：

1. `refactor(selection): add compact selection source mask contract`
   - 新类型和 helper。
   - Store / Snapshot 字段。
   - 所有构造点编译通过，暂不改变 Boolean 顺序。
2. `fix(selection): feather combined selection source mask`
   - 统一纯算法。
   - Worker / local adapter contract。
   - New/Add/Subtract/Intersect 正确顺序。
   - 右键 Feather bake。
3. `fix(selection): preserve source mask through history and move`
   - Snapshot、Undo/Redo、select/invert、Move、floating session。
4. `fix(selection): transform source mask with selection`
   - Projective、Warp、handoff、Cancel。
5. `test(selection): cover seamless feather boolean composition`
   - 算法、Store、历史、移动、变换和 Skysphere 回归。
6. `docs(selection): align feather semantics with composite-first behavior`
   - 更新 V2 被覆盖条款和验收矩阵。

如果实现过程中某一步无法独立保持 invariant，应与相邻提交合并；禁止提交“source 字段存在但部分 mutation 尚未维护”的可运行状态。

## 12. 涉及文件

主要文件：

- `src/stores/selection.ts`
- `src/stores/selectionMaskOperations.ts`
- `src/workers/selectionFeather.worker.ts`
- `src/utils/selectionAlgorithms.ts`
- `src/utils/selectionFeather.ts`
- `src/stores/selectionGeometry.ts`
- 新增 `src/stores/selectionSourceMask.ts`
- `src/stores/skysphereSelectionMask.ts`
- `src/components/Canvas/selectionSkysphereCommit.ts`
- `src/components/Canvas/freeTransform/freeTransformSessionStateUtils.ts`
- `src/components/Canvas/freeTransform/useFreeTransformSessionController.ts`
- `src/components/Canvas/freeTransform/freeTransformSessionUtils.ts`
- Move / floating session 中所有 `SelectionSnapshot`构造与克隆点
- 对应 `src/**/__tests__/*`
- `docs/plans/2026-07-16-selection-feather-implementation-plan-v2.md`

实现前使用 `rg`重新列出所有 `SelectionSnapshot`手工构造点，不依赖本文列表完整性。

## 13. 验证命令

实现涉及 `src/**`，完成前必须执行 `code-change-verification` skill，并至少包含：

```powershell
pnpm exec vitest run src/utils/__tests__/selectionFeather.test.ts
pnpm exec vitest run src/stores/__tests__/selectionMaskOperations.test.ts
pnpm exec vitest run src/stores/__tests__/selection.commit.test.ts
pnpm exec vitest run src/stores/__tests__/selection.feather.test.ts
pnpm exec vitest run src/stores/__tests__/selection.snapshot.test.ts
pnpm exec vitest run src/components/Canvas/freeTransform
pnpm exec vitest run src/components/Canvas/__tests__/useMoveTool.test.ts
pnpm check:all
```

若聚焦测试文件名在实现中调整，使用 code-change-verification 生成的确定性 profile 为准。任何未运行或失败的验证都必须在交付中明确说明。

## 14. 失败处理与回退

- 不使用 silent fallback 把 source 缺失替换为 path 重建。
- Worker 不可用或失败时保持旧选区，不在主线程对整图同步 blur。
- 如果紧凑 source 的 Worker transport 一次性改造过大，可以先在 module 内部临时展开，但 Store / Snapshot contract 仍必须保持 Alpha ROI；不得退回长期保存双份 RGBA。
- 若 Free Transform source 变换无法在本任务安全完成，则任务不算完成；不能只修普通 Add 后宣称问题已解决，因为后续 Boolean 会暴露旧 source。
- 如发现 Skysphere Feather 已经被 UI 或命令启用，先禁用该入口并记录，不使用普通画布算法临时兜底。

## 15. 完成定义

只有同时满足以下条件才算完成：

1. Add 重叠区域不再出现旧软边接缝。
2. New/Add/Subtract/Intersect 全部是 Boolean 后整体羽化。
3. 更改工具栏 radius 后，下一次组合会对整个选区使用新 radius。
4. 右键 Feather 的结果正确 bake 为后续 source。
5. source/effective 在所有 mutation 中原子一致。
6. Undo/Redo、Move、Projective、Warp 后继续 Boolean 不跳回旧几何。
7. Skysphere 未错误套用普通画布 Feather。
8. source 使用紧凑 Alpha ROI，未新增整图 RGBA 历史副本。
9. 聚焦测试与 `pnpm check:all`通过。
10. 内置浏览器视觉验证与截图 artifacts 已交付。
11. V2 文档的旧 Boolean 顺序已经同步修正。

## 16. Suggested skills

后续实现建议按顺序使用：

1. `codebase-design`：保持 Selection Mask Operation 为深 module，把双 mask invariant 收口在一个 seam。
2. `windows-patch-fallback`：Windows 文件编辑。
3. `code-change-verification`：所有 `src/**`改动完成前执行确定性验证。
4. `browser:control-in-app-browser`：本地 Web 复现与视觉回归。
5. `code-simplifier`：仅在功能和测试完成后，整理本次新增或修改范围，不扩大行为。
