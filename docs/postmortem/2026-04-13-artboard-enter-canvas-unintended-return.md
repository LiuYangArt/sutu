# 2026-04-13 Artboard Enter Canvas Unintended Return Postmortem

## 1. Summary

artboard 中双击进入 canvas 编辑态时，用户偶发遇到“刚进入就立刻回到 artboard”的问题。这个问题在数位板笔双击不稳定、伴随轻微抖动时更容易暴露。

最终确认这不是显式的 `returnToBoard()` 调用，也不是专门设计的返回按钮路径被误触发，而是 artboard 侧一次非预期的 autosave 在 canvas 进入过程中重置了导航态，导致 app 从 `canvas-edit` 被踢回 `artboard-browse`。

本轮修复后：

- 进入 canvas 前，artboard 会先进入 `persisting-board` 状态，阻断画板侧继续交互。
- 轻微 pointer jitter 不再立即触发 canvas item 拖拽。
- 无实际 transform 变化时不再触发 autosave。
- board materialize 在活跃 linked-canvas 会话中不再重置导航态。
- 返回 artboard 收紧为显式按钮路径，不再保留默认快捷键旁路。

## 2. User Impact

**用户可见现象**:

- 双击 artboard item 进入 canvas 后，界面会立即弹回 artboard。
- 使用数位板笔双击时更容易复现，因为双击过程里可能伴随极小位移。
- 用户主观上会感觉“进不去 canvas”或者“进入动作很脆弱”。

**影响范围**:

- artboard 浏览态进入 linked canvas 的交互。
- desktop / web artboard 持久化 materialize 路径。
- artboard item 的 pointer down / drag 激活逻辑。

## 3. Root Cause

### 3.1 轻微抖动会过早触发 item transform

原先 artboard item 在 pointer down 后立即进入 move-item 会话，缺少稳定的拖拽阈值。对数位板笔来说，双击过程中的轻微 jitter 就可能进入 `updateItemTransform()`。

### 3.2 无意义 transform 仍会触发 autosave

即使 transform 最终 round/clamp 后没有真实变化，旧逻辑仍会继续走 `scheduleAutosave()`。这让“只是轻微抖了一下”的 pointer 会话也可能触发 board save。

### 3.3 board save materialize 错误地接管了导航状态

问题真正导致“立即回到 artboard”的链路是：

1. 双击进入 canvas
2. artboard item 的轻微 jitter 触发 autosave
3. autosave 调用 `saveCurrentBoard()`
4. `persistCurrentBoardState()` 内重新 materialize runtime board
5. 旧的 materialize 逻辑无条件把：
   - `appMode` 重置为 `artboard-browse`
   - `canvasEntryState` 重置为 `idle`
   - 相关 linked canvas 导航态一并清空
6. 此时 canvas entry hydration 仍在进行中，于是 app 立刻被踢回 artboard

本质上，**board persistence 不应该在活跃 linked canvas 会话里拥有导航态的最终所有权**。

## 4. Fixes

### 4.1 进入 canvas 前先进入受控持久化阶段

- 新增 `persisting-board` entry state。
- `enterSelectedCanvas()` 进入 linked canvas 前先取消挂起的 autosave，并同步持久化当前 board。
- 在 `canvasEntryState !== 'idle'` 或 return commit 未完成时，artboard 侧交互被阻断。

### 4.2 item 拖拽改为阈值激活

- 新增 `ARTBOARD_ITEM_DRAG_THRESHOLD_PX = 5`。
- 只有 pointer 位移超过阈值，才真正激活 item move。
- 双击过程中的轻微抖动不会再被当作拖拽开始。

### 4.3 无变化 transform 直接 no-op

- `updateItemTransform()` 先对 x/y/scale 做 round / clamp。
- 如果结果与当前 transform 完全一致，直接返回，不再触发 autosave。

### 4.4 materialize 在活跃 canvas 会话中保留导航态

- 抽出 `buildMaterializedRuntimeBoardPatch()`。
- 当保存发生在 linked session / canvas-edit / return-commit 期间时，materialize 保留：
  - `pendingResizeSync`
  - `canvasEntryState`
  - `canvasHydrationSessionId`
  - `canvasHydrationError`
  - `returnCommitState`
  - `returnCommitItemId`
  - `returnCommitError`
- 只在真正回到 board browse 场景下，才重置这些导航状态。

### 4.5 返回 artboard 收紧为显式按钮

- 移除 `artboard.returnToBoard` 默认快捷键命令。
- 返回 artboard 仅保留工具栏显式按钮路径。

## 5. Verification

本轮补充并保留的回归覆盖：

- `src/artboard/__tests__/storeMaterialize.test.ts`
  - 锁定“in-session save 不得重置导航态”
- `src/components/Artboard/__tests__/interactionUtils.test.ts`
  - 锁定“轻微 jitter 不触发拖拽”

收尾阶段执行：

```bash
pnpm typecheck
pnpm test
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

## 6. Lessons Learned

1. 进入 linked canvas 的过程中，board save 可以更新内容，但不能顺手重置导航态。
2. 笔输入下的双击交互必须假设存在轻微位移，drag 激活必须是阈值制，而不是 pointerdown 立即生效。
3. “值经过 round/clamp 后没变”的 transform 必须视为 no-op，否则 autosave 会把输入抖动放大成状态跳转问题。
4. 进入 canvas 这种跨模式跳转，需要先冻结 artboard 侧的次级交互和持久化风险，再做 hydration。

## 7. Guardrails

1. 后续任何 board materialize / restore 改动，都必须明确区分“内容状态”和“导航状态”的所有权。
2. 任何 artboard item 拖拽逻辑都必须保留明确阈值，不能恢复成 pointerdown 即开始移动。
3. 进入 canvas 或返回 artboard 的模式切换，必须只允许设计好的显式路径；如果要增加新入口，必须先审查是否会绕过现有状态机。
4. 这类问题复发时，优先排查 `autosave -> materialize -> navigation reset` 链路，而不是先怀疑返回按钮本身。
