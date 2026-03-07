# Pointer 拖拽会话模型规范（Pointer Drag Session Model）

> 状态：Active  
> 适用范围：所有连续拖拽 UI，包含自定义拖拽控件、`input[type="range"]`、可滚动容器的 scrollbar 拖拽  
> 最后更新：2026-03-07

## 1. 目标与边界

本规范用于统一 Sutu 内所有“连续拖拽”交互的实现方式，避免再次出现以下问题：

1. 光标或笔尖只要稍微离开 knob / thumb 可视区域，拖拽就中断。
2. 鼠标可用，但 Windows + pen / 高速拖动下体验明显变差。
3. 父层滚动、面板拖拽、子控件拖拽并行抢占同一 pointer 会话。

本规范只约束 **UI 连续拖拽交互**，不覆盖画布绘制主链路本身。

## 2. 核心不变量

1. 一旦用户已经进入拖拽会话，后续事件必须绑定到同一会话，而不是继续依赖 hover 命中维持。
2. 拖拽结束条件必须统一收敛到：`pointerup`、`pointercancel`、`lostpointercapture`、`blur`，或显式 abort。
3. 实现必须追踪活动 `pointerId`，禁止不同 pointer 混用同一会话状态。
4. 父层容器必须尊重已进入拖拽的子控件，避免 ownership 竞争。
5. 禁止把 `pointerleave` 当作拖拽结束条件。

## 3. 统一实现入口

### 3.1 `usePointerDrag`

适用场景：

1. 自定义 slider / picker。
2. 色盘、hue slider。
3. 曲线控制点等自绘拖拽目标。

要求：

1. 起拖时追踪活动 `pointerId`。
2. 需要时使用 `setPointerCapture` 锁定会话。
3. 子控件入口显式 `stopPropagation()`，或通过交互标记阻止父层接管。
4. 收尾统一走 `pointerup` / `pointercancel` / `lostpointercapture`。

当前统一入口：`src/hooks/usePointerDrag.ts`

### 3.2 `useStableRangeInput`

适用场景：

1. 所有 `input[type="range"]`。

要求：

1. 起拖后使用稳定会话追踪，不依赖浏览器默认 thumb 热区维持拖拽。
2. 明确区分 **thumb 起拖** 与 **track 起拖**：
   - thumb 起拖：按位移连续拖，不先跳值。
   - track 起拖：允许跳到点击位置。
3. 结束条件统一为 `pointerup` / `pointercancel` / `lostpointercapture` / `blur`。

当前统一入口：`src/hooks/useStableRangeInput.ts`

### 3.3 `useStableScrollbarDrag`

适用场景：

1. 长页面。
2. 长列表。
3. 面板内容区、自定义弹层内容区等可滚动容器的 scrollbar 拖拽。

要求：

1. 命中 scrollbar 区域后进入稳定拖拽会话，不要求指针持续留在 thumb 可视区域。
2. 使用 `window pointermove/up/cancel` 持续追踪；如平台支持，可同时监听 `pointerrawupdate`。
3. 命中区域允许 fallback 宽度，避免 overlay / 特定平台下 scrollbar 实际热区过窄。
4. 收尾统一处理 `pointerup` / `pointercancel` / `lostpointercapture` / `blur`。

当前统一入口：`src/hooks/useStableScrollbarDrag.ts`

## 4. 父子控件 ownership 规则

1. 父层滚动、面板拖拽、容器级 drag-to-scroll 逻辑，必须先判断事件目标是否属于子交互控件。
2. 子控件若已持有拖拽会话，应显式 `stopPropagation()` 或使用统一阻断标记。
3. 需要被父层识别为“不可抢占交互目标”的节点，统一使用 `data-pointer-drag-interactive="true"`。
4. 禁止父层与子层同时维护各自独立的 `pointerdown -> pointermove -> pointerup` 并行链路。

## 5. 新增功能的接入决策

新增连续拖拽交互时，按下列顺序判断：

1. **自定义拖拽目标** → 复用 `usePointerDrag`。
2. **原生 range** → 复用 `useStableRangeInput`。
3. **滚动条拖拽** → 复用 `useStableScrollbarDrag`。

如果某个需求不完全匹配现有入口，应优先扩展已有 hook，而不是为单个组件重新写一套轻量 pointer 逻辑。

## 6. Code Review / PR 检查清单

1. 是否追踪活动 `pointerId`。
2. 是否显式处理 `pointercancel`。
3. 是否显式处理 `lostpointercapture`。
4. 是否在需要时使用 `setPointerCapture`。
5. 是否避免把 `pointerleave` 当结束条件。
6. 是否避免父层和子层并行抢同一 pointer 会话。
7. 是否补了对应的自动化回归测试。

## 7. 推荐回归验证

自动化：

1. `pnpm test -- src/hooks/usePointerDrag.test.tsx`
2. `pnpm test -- src/hooks/useStableRangeInput.test.tsx`
3. `pnpm test -- src/hooks/useStableScrollbarDrag.test.tsx`
4. `pnpm test -- src/components/SettingsPanel/__tests__/SettingsPanel.pointerDrag.test.tsx`

手动：

1. 按住自定义 slider / 色盘 / 曲线点，快速拖出原始命中区，确认松手前不会中断。
2. 拖动 `input[type="range"]` 的 thumb，确认不需要持续精确压住 knob 也能连续跟随。
3. 长页面或长列表里拖 scrollbar，确认离开 thumb 可视区域后仍可持续拖动，直到松手才结束。

## 8. 相关文档

1. UI 入口引用：`docs/ui-guidelines.md`
2. 缺陷复盘：`docs/postmortem/2026-03-07-pointerevent-drag-unification.md`
