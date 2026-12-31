# Postmortem: Stroke Spline 首次撤销与选区复制快捷键回归

## 日期
2026-03-17

## 问题描述
本次用户反馈包含两个表面上不相关、但本质上都属于“局部上下文没有优先消费输入”的回归：

1. 在 `stroke spline` 模式里，长按刚进入编辑态、还没真正拖动任何 anchor 时按 `Ctrl+Z`，错误地撤销了上一笔全局历史，而不是取消当前 spline 会话。
2. 在存在选区时按 `Ctrl+J`，错误地复制了整层内容，而不是仅复制选区内像素。

两个问题都表现为“用户当前正在操作的局部态”没有拦住快捷键，事件继续落到了更泛化的全局路径。

## 现象与线索

### 现象 1：刚进入 spline 会话时，`Ctrl+Z` 会撤销上一笔全局历史
可稳定复现的步骤：

1. 正常画一笔。
2. 长按进入 `stroke spline` 编辑态。
3. 不做任何 anchor/handle 编辑，直接按 `Ctrl+Z`。

错误结果：

- 上一笔 document history 被撤销。

期望结果：

- 当前 spline 会话被取消。
- 退出 spline 模式。

### 现象 2：有选区时，`Ctrl+J` 会复制整层
可稳定复现的步骤：

1. 在活动图层创建选区。
2. 按 `Ctrl+J`。

错误结果：

- 新图层包含整层像素。

期望结果：

- 新图层只包含选区内像素，图层外部区域应保持透明。

## 根因分析

### 根因 1：last-stroke spline 的“可撤销”判定和“应拦截 undo”判定被错误绑定在一起
`src/components/Canvas/index.tsx` 里的本地撤销路由原来是：

- 只有 `isLastStrokeSplineEditingActive() && canUndoLastStrokeSplineSession` 时才拦截 `Ctrl+Z`

而 `src/components/Canvas/splineStroke/useLastStrokeSplineSession.ts` 中：

- 刚进入 session 时，本地栈只包含初始 spline 快照
- `canLocalUndo` 的条件是 `undoStack.length > 1`

这导致一个错误耦合：

1. “当前是否处于 spline 局部态”
2. “当前是否已经产生过可回退的局部编辑快照”

实际上这是两个不同问题：

- 只要处于 spline 编辑态，`Ctrl+Z` 就应该先交给 spline 会话消费
- 即使没有局部编辑快照，也应该执行“取消当前会话”

旧逻辑因为把这两个判断绑死，导致首次 `Ctrl+Z` 没有被局部会话消费，事件穿透到全局 `undo`。

### 根因 2：`Ctrl+J` 的统一命令路径绕过了 Canvas 内部已有的“选区复制”分支
Canvas 内部实际上已经有正确逻辑：

- `handleDuplicateActiveLayer()` 会读取当前选区状态
- 若存在选区，则调用 `handleDuplicateLayer(..., { selectionOnly: true })`
- `applyLayerDuplicateContent(...)` 会基于 selection mask 仅复制选区内容

但统一命令 `src/commands/registry.ts` 里的 `layer.duplicate` 没有走这条路径，而是自己直接：

1. `duplicateLayer(activeLayerId)` 创建新图层
2. `__canvasDuplicateLayer(from, to)` 复制内容

问题在于这条命令链没有把“当前是否存在选区”一并传下去，因此复制逻辑退化成整层复制。

换句话说：

- Canvas UI 快捷键路径是对的
- Unified command / `Ctrl+J` 路径是旁路
- 两条路径的行为契约发生了漂移

## 修复方案

### 修复 1：把 spline 首次 `Ctrl+Z` 统一定义为“取消当前会话”
修复点：

- `useLastStrokeSplineSession.undoLocal()`
- `Canvas` 入口里的 `localUndoRef`

具体调整：

1. 只要当前处于 spline `editing` 状态，就允许局部 undo 路由先消费这次 `Ctrl+Z`。
2. 当本地历史栈只有初始快照时，不再返回 `false`，而是执行 `cancelSession('undo-cancel-session')` 并返回 `true`。

这样：

- 已有局部编辑快照时，行为仍是普通局部撤销
- 尚无局部编辑快照时，行为升级为“取消当前 spline 会话”
- 全局 document history 不再被误撤销

### 修复 2：统一命令 `layer.duplicate` 改为委托给 Canvas 的活动图层复制桥接
修复点：

- `src/commands/registry.ts`
- `src/components/Canvas/useGlobalExports.ts`

具体调整：

1. 新增 `window.__canvasDuplicateActiveLayer`
2. 让统一命令 `layer.duplicate` 直接调用这条桥接
3. 由 Canvas 现有的 `handleDuplicateActiveLayer()` 统一处理“有无选区”的差异

这样可以确保：

- `Ctrl+J`
- Canvas 内部快捷键
- 未来面板或命令面板触发的 duplicate

都共享同一条复制路径，而不是再复制一套分支判断。

## 为什么这两个问题本质类似
虽然一个出现在 spline 编辑，一个出现在图层复制，但它们的失效模式高度一致：

1. 用户已进入更具体的局部上下文
2. 系统却让快捷键落到了更泛化的全局路径
3. 局部上下文该处理的行为没有优先级

对应到这次：

- spline 会话没有优先消费首次 `Ctrl+Z`
- 选区复制上下文没有优先消费 `Ctrl+J`

所以后续排查这类问题时，应该优先检查：

1. 当前是否已经有局部态存在
2. 快捷键/命令是否先路由到局部态
3. unified command 是否绕过了 Canvas/Tool 内部已有的正确入口

## 回归测试
本次补了三类回归：

### 1. spline 首次撤销
文件：

- `src/components/Canvas/__tests__/useLastStrokeSplineSession.test.ts`

验证点：

- 刚进入 spline session、还没有局部编辑快照时
- `undoLocal()` 会取消当前 session
- 不会留在 `editing` 状态

### 2. Canvas bridge 暴露正确 duplicate 入口
文件：

- `src/components/Canvas/__tests__/useGlobalExports.test.ts`

验证点：

- `useGlobalExports` 会注册 `__canvasDuplicateActiveLayer`
- 调用时确实落到 `handleDuplicateActiveLayer`

### 3. unified command 不再绕过 Canvas
文件：

- `src/commands/registry.test.ts`

验证点：

- `layer.duplicate` 命令会调用 `__canvasDuplicateActiveLayer`
- 不再自行拼装 `duplicateLayer + __canvasDuplicateLayer` 的旁路链路

## 经验总结

### 1. “当前可局部处理”与“当前有局部历史可回退”不是一回事
局部工具态存在时，快捷键应该先被局部态消费；至于是“撤销一步”还是“取消整个会话”，应由局部态自己决定，而不是由全局路由提前剪掉。

### 2. unified command 不能复制业务分支，只能复用业务入口
一旦 unified command 自己去拼装底层动作，就很容易漏掉：

- 选区
- 临时会话
- tool-specific guard
- GPU/CPU fallback 差异

正确做法是让 unified command 调用已有的高层业务入口，而不是旁路重组。

### 3. 当用户描述“这个快捷键在某个模式里不对”时，先怀疑路由优先级
这类 bug 往往不是底层算法坏了，而是：

- mode/session priority 错了
- 快捷键被错误地下沉到全局
- 某条命令链绕过了当前上下文

先查“谁先消费事件”，通常比先查具体功能实现更快。
