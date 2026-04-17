# 2026-04-15 Restore Checkpoint Save Prompt And Duplicate Labels Postmortem

## 1. Summary

这次 `Restore Checkpoint` 不可用，实际是两个独立问题叠在一起：

1. 选择 checkpoint 后，恢复流程又走了一次 `explicit save`，导致 temp board 被误判成需要 `Save Artboard`，直接打断 restore。
2. `.sutu` checkpoint 菜单沿用了“文件名优先”的旧标签格式，而同一 board 下所有 checkpoint 的文件名都一样，真正有区分度的时间和状态信息被挤到后面，用户视觉上只看到一排“重名 checkpoint”。

## 2. User Impact

**用户可见现象**:
- 点击 `Restore Checkpoint` 某个条目时，会突然弹出 `Save Artboard`。
- 菜单里能看到多个看起来同名的 checkpoint，无法判断该选哪一个。
- 整个恢复体验像是“行为很怪、不可用”，用户无法建立稳定预期。

**影响范围**:
- checkpoint 恢复入口：`src/stores/artboard.ts`
- checkpoint 菜单 UI：`src/components/Toolbar/WorkspaceCheckpointSubmenu.tsx`
- checkpoint 菜单接线与 i18n：`src/components/Toolbar/index.tsx`、`src/locales/en-US.json`、`src/locales/zh-CN.json`

## 3. Root Cause

### 3.1 Restore path reused explicit save semantics

`restoreCurrentBoardCheckpoint()` 在加载 checkpoint 后，会继续调用：

```ts
persistCurrentBoardState(get, set, false, 'all', 'explicit')
```

而当前 board 如果还处于 temp path，`shouldPromptForDesktopBoardSave()` 会把 `explicit` 视为“用户主动保存”，于是弹出 `Save Artboard`。

也就是说，问题不在 checkpoint 加载本身，而在于 restore 后的“内部同步写盘”错误复用了“用户显式保存”的触发语义。

### 3.2 Checkpoint menu showed shared filename before unique information

`.sutu` checkpoint 列表本来就限定在“当前 board 的 checkpoint”。在这个上下文里：

- `sourceFilePath` 基本恒定
- 文件名信息没有区分度
- 真正有用的是 `createdAtMs`、`reason`、`isActiveHead`、`isLastManualSyncHead`

但菜单仍然沿用旧格式：

```text
board.sutu · 04/15 19:14:32 · Last Saved
```

由于菜单宽度有限，前缀重复文件名会抢占可见空间，用户看到的就是多个“board.sutu ...”，从而误以为系统产生了无意义重复 checkpoint。

## 4. Fixes

### 4.1 Restore after checkpoint now uses internal persistence

将 restore 末尾的持久化改为：

```ts
persistCurrentBoardState(get, set, false, 'all', 'internal')
```

这样 restore 完成后仍会把当前 board 状态落盘，但不会再触发 temp board 的显式保存弹框。

### 4.2 `.sutu` checkpoint labels are now timestamp-first

对 `.sutu` checkpoint 菜单单独使用“时间优先”的标签格式：

```text
04/15 19:14:32 · Autosave
04/15 19:15:07 · Current · Last Saved
```

调整原则：
- 同 scope 下重复的文件名不再放最前面。
- 优先展示时间、保存原因、head 状态。
- `sourceFilePath` 继续放在 tooltip，不丢调试信息。
- 旧 legacy workspace checkpoint 仍保留原来的文件名优先格式，不混改旧路径。

### 4.3 Small simplification follow-up

顺手把 checkpoint 菜单的 label formatting 收成更清晰的 helper：
- 用 `CheckpointLabelCopy` 集中传递文案，避免多个位置传大量位置参数。
- 用显式 helper 区分 `.sutu` 与 legacy checkpoint 标签构建逻辑，后续再改菜单文案时不容易串语义。

## 5. Verification

本轮验证包括：

```bash
pnpm vitest run src/components/Toolbar/WorkspaceCheckpointSubmenu.test.tsx src/artboard/__tests__/persistQueue.test.ts src/artboard/__tests__/storeCanvasNavigation.test.ts src/artboard/__tests__/persistence.test.ts
pnpm typecheck
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

验证结果：
- restore checkpoint 不再触发 `Save Artboard`。
- `.sutu` checkpoint 菜单能直接看到时间与状态，不再视觉重名。
- 标准验证通过，仅保留既有 file-size guardrail warning。

## 6. Lessons Learned

1. 只要一个动作本质上是“恢复后内部同步状态”，就不能默认复用 `explicit save` 语义。
2. 列表项的主标签必须优先显示“在当前列表作用域里最有区分度的信息”，不能机械复用别处的展示格式。
3. “看起来重复”不一定是存储层真重复；很多时候是 UI 把无区分度字段排在了最前面。
4. 对恢复/自动保存/checkpoint 这类链路，除了数据正确，还必须单独审视交互语义是否和用户心智一致。

## 7. Guardrails

1. 后续任何 checkpoint restore / startup restore / crash restore 路径，默认都应走内部持久化语义，除非明确是用户主动另存。
2. 菜单或列表若已经限定在单文件/单 board 上下文，默认禁止再把同一个文件名作为首要标签信息。
3. 只要 checkpoint 菜单文案或 badge 规则再改动，必须补 UI 测试锁住“时间优先”和“状态标签不重复”这两个行为。