# 2026-03-08 窗口移动后首笔串线复盘

## 结论

本次“画一笔后移动窗口，再点一下会从旧位置拉直线”的主因不是直线模式，也不是 Shift 状态残留，而是：

1. 系统标题栏拖窗期间，前端画布输入链路未必能收到对应的 DOM `pointerdown/up/blur`。
2. WinTab / MacNative 仍可能把这段系统拖窗过程里的按下样本写入 native point buffer。
3. 下一次真正回到画布 `pointerdown` 时，旧逻辑仍可能把这段残留 native seed 当成新笔起点。

结果就是新笔首段被错误锚定到“拖标题栏时的位置”，表现为跨窗口位置的长直线。

---

## 现象

用户稳定复现：

1. 正常画一笔并抬笔。
2. 用鼠标拖标题栏把窗口移动到新位置。
3. 回到画布点一下或起下一笔。
4. 画面会从标题栏附近位置向新落笔点连出一条直线。

关键观察：

1. 用户确认未按 Shift。
2. 与 classic/ruler 直线模式无关。
3. 连线起点更像“拖标题栏时的系统交互位置”，不是上一笔画布内的尾点。

---

## 根因

现有输入链路对“窗口失焦”已有隔离逻辑，但**拖动原生窗口位置不等于窗口 blur**。

这导致一条漏网路径：

1. 标题栏拖窗没有触发 `window.blur`。
2. `usePointerHandlers` 没有把“window moved”视为需要终止当前输入语义的边界。
3. native buffer 中残留的旧 seed 在下一次 trusted `pointerdown` 时仍可被读取。
4. 如果残留点与新的 DOM `pointerdown` 在时间/距离阈值内，seed 绑定不会拒绝它。

所以真正的问题是：

> 缺少“窗口移动”这一类系统级交互边界的输入隔离，导致 native seed 跨语义污染到下一笔。

---

## 修复

### 1. 把窗口移动纳入 focus isolation 边界

文件：

- `src/components/Canvas/usePointerHandlers.ts`
- `src/platform/adapter/types.ts`
- `src/platform/adapter/tauri/index.ts`

做法：

1. 在平台适配层暴露 `onMoved`。
2. Tauri 桌面端注册 `getCurrentWindow().onMoved(...)`。
3. 一旦窗口移动，立即进入输入隔离态。

### 2. 进入/离开隔离态时清空 native point buffer

仅 reset 前端 router 还不够，因为旧 native 样本还留在共享 buffer 里。

所以这次修复把以下动作绑定为同一语义操作：

1. `flushNativePointBuffer(...)`
2. `clearPointBuffer()`
3. `resetNativeSessionRouter()`

这样窗口移动期间留下的旧 seed 不会在下一笔重新参与绑定。

---

## 验证

自动化：

1. `pnpm test -- src/components/Canvas/__tests__/usePointerHandlers.nativeOffset.test.ts`
2. `pnpm test -- src/components/Canvas/__tests__/usePointerHandlers.test.ts`
3. `pnpm test -- src/components/Canvas/__tests__/usePointerHandlers.classicNativePointerUp.test.ts`
4. `pnpm -s typecheck`

新增回归点：

1. 模拟 `window moved` 后进入隔离态。
2. 注入一个与新落笔“时间/距离都很像”的旧 native down seed。
3. 验证下一次 trusted `pointerdown` 不再把该 seed 接入当前笔触。

手动验证：

1. 画一笔并松开。
2. 拖标题栏移动窗口。
3. 在新位置重新点按画布。
4. 预期不再出现从标题栏位置连向新落笔点的直线。

---

## 经验

1. 对原生输入链路来说，`window moved` 和 `window blur` 一样，都是必须显式建模的“交互语义边界”。
2. 只 reset 前端 ingress router 不足以隔离旧样本；共享 native point buffer 也必须一起清空。
3. “下一笔从系统 UI 位置拉线过来”优先怀疑跨语义 seed 污染，而不是先怀疑笔刷逻辑或直线模式。
