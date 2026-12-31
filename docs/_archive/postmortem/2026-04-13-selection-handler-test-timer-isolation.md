# Postmortem: useSelectionHandler 测试定时器污染

**Date**: 2026-04-13
**Status**: Resolved
**Area**: Canvas selection tests

## Summary

`pnpm test` 全量运行时，`useSelectionHandler` 的一条 lasso spline 提交测试会失败，但单独运行该测试文件时始终通过。

失败断言是：

```ts
expect(state.selectionPath.length).toBeGreaterThan(0);
```

这说明问题不在 `commitSelectionCreationPath` 功能本身，而在测试运行环境被前序用例污染，导致这条用例进入时的全局计时器状态不可靠。

## Symptoms

全量测试中的失败用例：

- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
- case: `允许 lasso spline 会话通过 commitSelectionCreationPath 走统一提交协议`

单独执行时：

```bash
pnpm vitest run src/components/Canvas/__tests__/useSelectionHandler.test.ts
```

可以稳定通过。

## Root Cause

这组测试文件里有多条用例会调用 `vi.useFakeTimers()`，但测试文件自身没有在每个 case 的边界上强制恢复真实计时器，也没有清掉挂起 timer。

结果是：

1. 这组测试被单独运行时，初始环境较干净，所以通常通过。
2. 在全量 `pnpm test` 下，前序 suite 可能留下 fake timers 或挂起 timer。
3. `useSelectionHandler` 的提交流程依赖异步状态推进和 timer/宏任务边界。
4. 当进入该测试时全局 timer 状态不一致，就会出现 `selectionPath` 未按预期提交完成，最终触发断言失败。

本质上，这是 **测试隔离问题**，不是选区提交实现回归。

## Fix

在 `useSelectionHandler` 测试文件中增加统一的定时器清理 helper：

```ts
function resetTestTimers(): void {
  vi.clearAllTimers();
  vi.useRealTimers();
}
```

然后在 `beforeEach` 和 `afterEach` 都调用一次，确保：

- 每个测试开始前，运行在真实计时器环境
- 每个测试结束后，挂起 timer 被清空
- 同文件内使用 fake timers 的测试不会污染后续测试
- 全量测试时也不会继承前序 suite 的 timer 状态

## Verification

以下命令已经通过：

```bash
pnpm vitest run src/components/Canvas/__tests__/useSelectionHandler.test.ts
pnpm test
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --paths "src/components/Canvas/__tests__/useSelectionHandler.test.ts" --json
```

## Lessons Learned

1. 单测单跑通过、全量运行失败，优先怀疑测试隔离而不是业务逻辑。
2. 只要测试文件里使用了 `vi.useFakeTimers()`，就应该在 `beforeEach/afterEach` 明确恢复 timer 状态，而不是依赖个别用例手工收尾。
3. 全局对象状态包括 timers、RAF、Worker、store 单例，它们都可能成为跨 suite 污染源。
4. 对异步提交链路的测试，稳定性来自环境收口，而不只是断言本身正确。

## Related Files

- `src/components/Canvas/__tests__/useSelectionHandler.test.ts`
- `src/components/Canvas/useSelectionHandler.ts`
- `src/stores/selection.ts`
