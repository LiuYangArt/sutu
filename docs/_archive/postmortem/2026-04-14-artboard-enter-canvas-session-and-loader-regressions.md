# 2026-04-14 Artboard Enter Canvas Session And Loader Regressions Postmortem

## 1. Summary

这次 `artboard -> canvas` “进不去”的表象，实际由两段独立回归串联造成：

1. 先是 `.sutu` 写会话在 board save 后被旧 heartbeat cleanup 提前关闭，导致进入 canvas 前的保存报错：`[sutu] write session is no longer active`。
2. 修掉写会话后，又暴露出第二个竞态：canvas hydration 等待 `__loadLayerImages` 时，旧 `Canvas` 实例的 cleanup 会把新实例刚注册好的 loader 删除，最终报错：`Canvas layer loader unavailable while restoring project snapshot`。

本轮修复后，artboard 中已能稳定进入 canvas，且对应两条回归链都有测试锁住。

## 2. User Impact

**用户可见现象**:
- 在 artboard 中双击或进入 canvas 时失败，看起来像“点不开”。
- 第一阶段会在 console 中看到：`[artboard] save failed [sutu] write session is no longer active`。
- 第二阶段会在 console 中看到：`[artboard] canvas hydration failed ... Canvas layer loader unavailable while restoring project snapshot`。

**影响范围**:
- `.sutu` board 的 desktop save / reopen / enter canvas 流程。
- artboard linked canvas hydration。
- React 切换 `Canvas` 实例时的全局导出注册逻辑。

## 3. Root Cause

### 3.1 Session object refresh accidentally closed the active write session

`useSutuSessionHeartbeat()` 原先以 `[boardPath, sutuSession]` 为依赖，并在 effect cleanup 中无条件执行：

- `window.clearInterval(timerId)`
- `closeSutuBoardSession(boardPath, sessionId)`

而 `persistCurrentBoardState()` 在 save 成功后会通过 `materializeRuntimeBoard()` 刷新 `sutuSession` 对象。即使 `sessionId` 没变，旧 effect cleanup 也会运行，并把当前仍然活跃的写会话关闭。

于是接下来的 enter/save 再拿旧 `sessionId` 写入时，后端 `ensure_sutu_write_session()` 看到该 session 已不再 `open`，就返回：

```text
[sutu] write session is no longer active
```

根因不是后端 session 判定错，而是前端把“对象刷新”误判成了“会话切换”。

### 3.2 Global loader registration was owned by an unstable mega-effect

修掉 session 生命周期后，进入 canvas 仍偶发失败，栈落在：

- `waitForLayerImageLoader()`
- `hydrateProjectLayerImages()`
- `startCanvasHydrationJob()`

进一步确认后发现：`window.__loadLayerImages` 的注册和清理挂在 `useGlobalExports()` 的一个大 `useEffect` 中，这个 effect 依赖了大量 handler / callback。

结果是：

1. 新 `Canvas` 实例挂载，注册了新的 `__loadLayerImages`
2. 旧 `Canvas` 实例 cleanup 稍后运行
3. cleanup 无差别 `delete win.__loadLayerImages`
4. 新实例 loader 被删掉
5. hydration 等待结束后仍取不到 loader，于是抛出：

```text
[artboard] Canvas layer loader unavailable while restoring project snapshot
```

这里的本质问题是：**全局 singleton API 的清理必须有 owner 语义，不能由旧实例无条件删除当前实例资源。**

## 4. Fixes

### 4.1 Heartbeat/session lifecycle fix

- `useSutuSessionHeartbeat()` 改为基于 `boardPath + sessionId` 判断“是否同一活跃会话”。
- 只有在以下情况才关闭旧 session：
  - `sessionId` 真正变化
  - `boardPath` 真正变化
  - 组件卸载
- 普通的 `sutuSession` 对象刷新不再关闭当前写会话。
- 补充回归测试：
  - 同一 `sessionId` 刷新对象时不得触发 close
  - `sessionId` 切换时必须关闭旧 session

### 4.2 Loader registration ownership fix

- 将 `__loadLayerImages` 从 `useGlobalExports()` 的大 effect 中拆出，变成单独的稳定注册路径。
- cleanup 改为 owner-safe：只有当前 window 上的 loader 仍然是“自己注册的那个函数”时，才允许删除。
- 这样旧 `Canvas` cleanup 不会误删新实例的 loader。
- 补充回归测试：两个 hook 实例交接时，旧实例 unmount 后必须保留新实例 loader。

### 4.3 Small simplification follow-up

在修复后做了一轮最小范围 `code simplifier`：

- 将 session close 动作抽成独立 helper，减少重复逻辑。
- 将 loader 注册抽成 `registerLayerImageLoader()`，把 owner-safe 语义集中到一个 helper 内，避免继续散落在 effect 里。

## 5. Verification

本轮验证包括：

```bash
pnpm vitest run src/hooks/useSutuSessionHeartbeat.test.ts src/artboard/__tests__/storeCanvasNavigation.test.ts src/artboard/__tests__/storeMaterialize.test.ts
pnpm vitest run src/components/Canvas/__tests__/useGlobalExports.test.ts src/artboard/__tests__/projectBridge.test.ts
pnpm typecheck
pnpm test
node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile standard --json
```

验证结果：
- `artboard -> canvas` 可重新进入。
- `sessionId` 未变时不再误关写会话。
- `__loadLayerImages` 在新旧 `Canvas` 实例交接期间不再被旧 cleanup 误删。
- 标准验证通过；当前仅剩 file-size guardrail warning，不阻塞提交。

## 6. Lessons Learned

1. 对于持久化返回的新 runtime/session 对象，必须先区分“对象刷新”和“身份切换”；不能把所有对象变化都当成资源 ownership 变化。
2. `window.__xxx` 这类全局导出，如果可能被多个实例接力注册，cleanup 一定要有 owner 检查。
3. 遇到“修完 A 后才暴露 B”的情况，不代表第一次修错了；它常常说明原先有两层问题叠在一起，被前一层错误掩盖了。
4. `artboard save -> materialize -> enter canvas hydration` 这类跨阶段链路，必须把每一层的 ownership 和生命周期边界讲清楚，否则极容易出现“旧实例清理新实例资源”的问题。

## 7. Guardrails

1. 后续任何 `sutuSession` / heartbeat 逻辑改动，都必须用 `sessionId` 级别而不是对象引用级别判断会话身份。
2. 后续新增 `window.__*` 全局导出时，若存在多实例切换可能，必须显式定义 owner-safe cleanup 语义。
3. 进入 canvas 的 hydration 失败时，优先先区分：是 project snapshot 缺失、loader 未注册，还是 loader 被旧实例误删，不要只停在最终报错文案。
4. React effect cleanup 一旦触碰全局单例或持久化句柄，必须先问一句：cleanup 删除的是“我的资源”，还是“当前进程的资源”。