# Alt 临时吸管回归（键盘事件兼容）

**日期**: 2026-03-12  
**问题**: 画笔/橡皮工具下按住 Alt，未切换到临时吸管（eyedropper）  
**状态**: 已修复

## 现象

- 用户反馈：按住 `Alt` 时没有进入吸管工具。
- 影响范围：`brush` / `eraser` 的临时吸色操作，属于高频绘画链路。

## 根因

`useAltEyedropper` 之前对按键识别依赖过强，只判断：

- `e.code === 'AltLeft' || e.code === 'AltRight'`

在部分运行环境中，`KeyboardEvent.code` 可能缺失或不稳定（但 `key` 仍是 `Alt`），导致 Alt 事件未被识别，切换逻辑不触发。

此外，这条链路需要尽早拿到首次 keydown；在多监听器场景下，非 capture 监听更容易受注册顺序影响。

## 修复

1. 放宽 Alt 识别条件（兼容 `key`）：
   - 支持 `e.key === 'Alt' | 'AltGraph'` 作为兜底。
2. 将 `keydown/keyup` 监听切到 `capture: true`：
   - 提高首次按键捕获稳定性，降低与其他冒泡监听冲突概率。
3. 进行一次轻量可读性收敛（Code Simplifier）：
   - 提取 `isBrushLikeTool`，统一 early-return 结构，减少重复分支。

## 测试补充

在 `src/components/Canvas/__tests__/useAltEyedropper.test.ts` 新增回归测试：

- `code` 缺失、`key=Alt` 时仍可切换吸管。
- `code` 缺失、`key=AltGraph` 时仍可切换吸管。
- `code` 缺失、`keyup key=Alt` 时仍可恢复原工具。

并同步修正监听清理断言，匹配 `capture: true`。

## 验证结果

- `vitest` 定向测试通过：`useAltEyedropper.test.ts`
- `code-change-verification`（standard）通过：
  - `pnpm typecheck` ✅
  - `pnpm test` ✅
  - 文件体积 guardrail 仅提示既有超长文件（`src/App.tsx`），与本回归无直接关系。

## 经验与防回归策略

1. 修饰键监听不要只绑定 `code`，应包含 `key` 兼容分支。
2. 涉及“首次 keydown 才生效”的交互，优先考虑 capture 监听。
3. 回归用例要覆盖“字段缺失/不稳定”的事件对象，而不只覆盖理想浏览器行为。
