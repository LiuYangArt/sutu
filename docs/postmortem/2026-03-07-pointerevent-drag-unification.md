# PointerEvent UI Drag Unification（2026-03-07）

## 背景

Issue `#191` 最初暴露的是 PointerEvent 模式下，笔拖 UI 控件时经常出现“拖到一半断开”“必须非常精准压住 knob / scrollbar thumb 才能继续拖”的问题。

最开始的静态诊断已经证明：这不是单纯的 `pen -> touch` 误分类问题，而是 **多层 pointer 会话管理并行存在、各自收尾条件不一致** 导致的交互链路脆弱。

在本轮修复中，问题进一步被拆成三类：

1. **自定义拖拽控件**：色盘、色相条、曲线编辑器等
2. **原生 range slider**：`input[type="range"]`
3. **原生滚动条拖拽**：长页面 / 长列表的 scrollbar thumb

这三类虽然 UI 形态不同，但本质上都属于同一个问题：

> 当用户已经明确进入“拖拽会话”后，后续事件必须绑定到同一会话，直到 `pointerup` / `pointercancel` / `lostpointercapture` / `blur` 才结束，而不能依赖“光标仍然精确停留在原始命中区域里”。

---

## 本次根因归纳

### 1. 自定义拖拽控件把“离开元素”误当成“拖拽结束”

典型表现：

- 拖色盘 / hue slider / 曲线点时，笔移动稍快就中断
- `pointerleave` 被错误地当成结束条件
- `pointercancel` / `lostpointercapture` 没有完整收尾

这类问题的根因是：**把 hover 边界误当成 drag session 生命周期边界**。

### 2. 原生 range slider 过度依赖浏览器自身的 thumb 会话

典型表现：

- 必须一直把 cursor 压在 knob 内部才拖得顺
- 从 thumb 边缘起拖时容易跳值
- 快速移动时，一旦指针离开 thumb 可视区域，体感立即变差

这类问题在 Windows + WebView / PointerEvent + pen 组合下尤其明显。根因是：**默认行为只保证“元素内部操作”还算可用，但不保证“笔式持续拖拽”的体验稳定性**。

### 3. 长页面 scrollbar 也有同样的会话脆弱性

典型表现：

- 长列表 / 长页面里按住 scrollbar thumb 拖动
- 只要指针稍微偏离 thumb，可持续性就变差
- 用户主观感觉和原生桌面应用差距明显

根因与 slider 类似：**drag 已经开始，但系统仍然要求用户持续命中很小的视觉热区**。

---

## 统一修复策略

本轮没有继续为每个控件单独打补丁，而是按“拖拽类型”抽象成三个统一入口：

### A. `usePointerDrag`

适用：自定义色盘 / 自定义滑块 / 曲线类控件

准则：

- 不再用 `pointerleave` 结束拖拽
- 必须追踪活动 `pointerId`
- 统一处理 `pointerup` / `pointercancel` / `lostpointercapture`
- 起拖时显式 `setPointerCapture`
- 子控件入口显式 `stopPropagation()`，避免父层误抢会话

### B. `useStableRangeInput`

适用：所有 `input[type="range"]`

准则：

- 起拖后使用 `window pointermove/up/cancel` 持续追踪
- 结合元素自身 `setPointerCapture`
- 区分 **thumb 起拖** 与 **track 起拖**：
  - thumb 起拖：按位移连续拖，不先跳值
  - track 起拖：允许跳到点击位置
- 结束条件统一为 `pointerup / pointercancel / lostpointercapture / blur`

### C. `useStableScrollbarDrag`

适用：所有需要长列表 / 长页面 scrollbar 拖拽的滚动容器

准则：

- 统一命中竖向 scrollbar 区域
- 起拖后进入稳定会话，不要求指针持续留在 thumb 视觉范围内
- 使用 `window pointermove/rawupdate/up/cancel` 持续更新
- 统一 `blur / lostpointercapture` 收尾
- 命中区域允许 fallback 宽度，避免 overlay / 特定平台下 scrollbar 实际宽度过窄

---

## 这次改动后形成的工程经验

### 经验 1：不要把 hover 命中区当作 drag 生命周期

对于笔、触摸、以及高 DPI / 高速移动场景：

- hover / hit test 只适合决定“是否允许开始拖拽”
- 一旦 drag session 开始，就应该切换到 **会话状态机**，而不是继续靠 hover 命中维持它

### 经验 2：PointerEvent UI 交互要统一按“会话模型”设计

以后新增任何“连续拖拽”的 UI 功能时，先判断属于哪一类：

- 自定义拖拽控件 → `usePointerDrag`
- 原生 range → `useStableRangeInput`
- 滚动条拖拽 → `useStableScrollbarDrag`

禁止再为单个控件写一套新的、只覆盖 `pointerdown/move/up` 的轻量逻辑后就结束。

### 经验 3：父层容器要默认尊重已进入拖拽的子控件

父层内容拖拽、面板拖拽、滚动接管逻辑，都必须：

- 先判断子控件是否是交互目标
- 或者由子控件显式 `stopPropagation()`
- 避免“父层以为用户想滚页面，子层以为用户想拖 knob”这种 ownership 竞争

### 经验 4：Windows + pen 体验不能只用鼠标逻辑做判断

鼠标操作可用，不代表笔操作可用。

对于以下场景要优先考虑笔体验：

- 小型 knob / thumb
- 长列表 scrollbar
- 曲线点、色盘指针这类高频连续拖拽目标

因为笔的高速拖动更容易离开视觉命中区域，从而暴露会话管理缺陷。

---

## 建议的后续规范

后续 code review 如涉及 UI 连续拖拽，至少检查以下清单：

1. 是否追踪活动 `pointerId`
2. 是否显式处理 `pointercancel`
3. 是否显式处理 `lostpointercapture`
4. 是否在需要时使用 `setPointerCapture`
5. 是否避免用 `pointerleave` 作为结束条件
6. 是否避免父层和子层并行抢同一 pointer 会话
7. 是否补了对应的回归测试

---

## 对应实现入口

本轮统一后，后续应优先复用以下入口：

- `src/hooks/usePointerDrag.ts`
- `src/hooks/useStableRangeInput.ts`
- `src/hooks/useStableScrollbarDrag.ts`

如果未来还出现“拖动时必须一直压在很小的热区里”的问题，先检查是否错误绕过了这三个入口，而不是先怀疑 `pointerType` 或平台上报差异。
