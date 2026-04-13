# Artboard 返回保存提示不明显 + 内部保存误触发 Save Artboard（2026-04-13）

## 问题现象

本次处理了两个关联问题：

1. 从 `canvas` 返回 `artboard` 后，如果该 canvas 仍在异步保存，用户几乎看不出对应 artboard item 还在保存中，容易误判为“没有保存成功”。
2. mac 重启软件后，从已恢复的 `artboard` 进入 `canvas` 编辑时，每次都会弹出 `Save Artboard`，即便当前已有可恢复的 artboard 会话。

## 影响范围

- UI 模块：`src/components/Artboard/ArtboardWorkspace.tsx`
- 样式模块：`src/components/Artboard/ArtboardWorkspace.css`
- 保存链路：`src/stores/artboard.ts`
- 文件保存入口：`src/stores/file.ts`
- 应用生命周期自动保存：`src/App.tsx`

## 根因分析

### 1. 保存提示不明显

根因不是状态缺失，而是 **状态表达过弱**：

1. `artboard` 已经具备 `returnCommitState + returnCommitItemId`，能准确表达“哪个 canvas 正在后台返回保存”。
2. 但 UI 初版只把它渲染成一个很小的中心标签。
3. 在大画布缩略图场景下，这个标签的视觉权重远低于画面内容本身，用户扫一眼很容易忽略。

也就是说，问题在于“已有正确状态，但没有用足够强的视觉语言表达出来”。

### 2. 内部保存误触发 Save Artboard

根因是 **内部持久化流程复用了显式保存弹框语义**：

1. `enterSelectedCanvas` 在桌面端进入 canvas 前，会先调用 `persistCurrentBoardState(...)`，确保 board 与 managed canvas 落盘同步。
2. `persistCurrentBoardState(...)` 之前的弹框条件是：`saveAs || !targetPath || isBoardTempPath`。
3. 启动恢复后的 artboard 会话路径仍然可能位于内部 session 目录，因此会继续保留 `isBoardTempPath = true`。
4. 结果就是：即便这是应用内部可继续使用的会话 board，只要进入 canvas，内部同步保存也会被误当成“用户正在显式保存”，从而弹出 `Save Artboard`。

问题本质不是路径不存在，而是“内部自动写盘”和“用户显式另存”被混在了一套触发条件里。

## 修复方案

### 1. 放大并强化 Saving 提示

保留现有 `returnCommitState + returnCommitItemId` 状态，不新增状态源，只调整表达方式：

1. 为正在后台保存的 artboard item 增加更强的遮罩。
2. 把中心提示从小胶囊标签升级为大号横幅。
3. 由于提示仍然位于 artboard 世界坐标中，它会继续跟随 zoom 一起缩放。

### 2. 拆分显式保存与内部持久化语义

在 artboard 保存链路中新增 `trigger` 概念：

1. `explicit`：用户主动保存或另存，允许 temp board 触发保存弹框。
2. `internal`：进入 canvas 前同步、返回 artboard 后后台提交、自动保存、关闭前保存等内部写盘流程，不应弹框，只写当前会话路径。

这样可以保证：

1. 用户主动保存时，仍然保留显式保存行为。
2. 应用内部为了状态一致性而写盘时，不再打断用户流程。

## 代码简化（本次顺带）

1. 把桌面端 `Save Artboard` 弹框判定抽成 `shouldPromptForDesktopBoardSave(...)`，避免条件散落。
2. `App.tsx` 中重复传入的内部保存参数改回默认内部保存调用，减少重复和噪音。
3. 保持修复范围聚焦在 artboard 存储语义与提示 UI，没有扩散到无关模块。

## 验证结果

- `pnpm typecheck` 通过
- `pnpm test` 通过
- `code-change-verification --profile standard` 通过
- 仅保留 file-size guardrail warning，属于既有长文件告警

## 经验沉淀

1. 只要一个写盘动作是“应用内部为了保持状态一致性而执行”，就不应该默认复用用户显式保存的弹框语义。
2. `temp path` 不等于“必须立刻要求用户另存”；还要看当前动作是用户意图，还是系统内部同步。
3. 对于 artboard 这类缩略图/总览界面，状态提示不能只“技术上存在”，还必须在视觉上压过内容噪音，否则用户依然会误判。
4. UI 状态提示若依赖缩放场景，优先挂在世界坐标里统一缩放，再通过基准尺寸控制可见性，而不是单独做反向缩放补偿。
