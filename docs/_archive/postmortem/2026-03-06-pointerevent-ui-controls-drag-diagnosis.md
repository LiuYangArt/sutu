# PointerEvent 模式下 UI 控件拖拽中断诊断

**日期**: 2026-03-06  
**状态**: 已诊断，未修复  
**问题类型**: PointerEvent / UI 交互冲突 / 父层拖拽会话抢占
**关联 Issue**: [#191](https://github.com/LiuYangArt/sutu/issues/191)

## 问题描述

在 PointerEvent 路径下，部分 UI 控件操作手感明显变差，尤其是 slider 与若干需要持续拖拽的控件。用户主观感受为：

- 拖到一半会“断开”
- 按住继续拖时，控件不再持续响应
- 某些场景下更像是拖拽会话被中途接管或提前结束

本次仅做诊断，不修改实现。

## 直接结论

当前证据显示，**“项目代码把 pen 主动识别成 touch”不是首要根因**。更高概率的主因是：

1. **父层自定义拖拽/滚动逻辑抢占了子控件的 pointer 会话**
2. **部分自定义拖拽控件没有完整处理 `pointercancel` / `lostpointercapture`**
3. **画布层存在全局 `window capture` 监听与 input lock，会放大浮层控件的竞争问题**
4. **如果系统或浏览器底层确实把笔上报为 `touch`，全局 `touch-action: none` 会进一步放大以上问题，但更像“放大器”，不是唯一根因**

## 诊断过程摘要

本次重点检查了以下几类实现：

- PointerEvent 输入归一化与 `pointerType` 使用位置
- Settings 面板的主容器拖拽/滚动逻辑
- Brush Quick Panel / Floating Panel / Color Panel 等自定义 pointer 拖拽逻辑
- Canvas 层的全局 pointer capture / input lock 逻辑
- 全局与局部 `touch-action` CSS 配置

## 关键证据

### 1. PointerEvent 输入归一化没有把 pen 映射成 touch

`parsePointerEventSample` 在归一化 PointerEvent 时，不读取 `evt.pointerType` 来决定内部 source，而是固定写成 `pointerevent`：

- `src/components/Canvas/inputUtils.ts`

这意味着从应用内部输入主链路看，当前并不存在“代码层把 pen 识别成 touch 再路由”的直接证据。

### 2. Settings 面板父层会主动接管 pen/touch 拖拽

`SettingsPanel` 的 `.settings-main` 在 `onPointerDown` 中会：

- 判断目标是否被 block selector 排除
- 判断是否命中滚动条
- 对 `pen` / `touch` 内容区拖拽直接启动自定义滚动会话
- 执行 `preventDefault()`
- 执行 `stopPropagation()`
- 执行 `setPointerCapture()`

相关位置：

- `src/components/SettingsPanel/index.tsx`

这意味着：**只要子控件没有被 `SETTINGS_SCROLL_DRAG_BLOCK_SELECTOR` 正确排除，就可能被父层当成“面板内容拖拽”接管**。

当前 block selector 为：

- `button, input, textarea, select, option, a, [role="button"], .toggle-switch, .settings-select, .settings-number-input`

该策略能覆盖部分原生控件，但对于自定义控件容器、SVG 图表、颜色面板等，只要点击命中外层容器而非内部 `input/button`，仍然存在父层抢会话的风险。

### 3. 自定义拖拽 hook 没有处理 `pointercancel` / `lostpointercapture`

`usePointerDrag` 当前只绑定了：

- `onPointerDown`
- `onPointerMove`
- `onPointerUp`
- `onPointerLeave`

没有处理：

- `onPointerCancel`
- `onLostPointerCapture`

相关位置：

- `src/hooks/usePointerDrag.ts`

这类缺口非常容易表现成：

- 拖拽过程中 pointer capture 丢失
- 系统打断会话后控件内部状态未正确收尾
- 用户感知为“拖到一半断开”

这对色盘、Hue slider、其他自定义拖拽控件尤其敏感。

### 4. Canvas 层存在全局 capture 监听与 input lock

`usePointerHandlers` 在 `window` capture 阶段监听了全局：

- `pointerdown`
- `pointerup`
- `pointercancel`

当事件目标不在画布容器内时，会维护一个 `nonCanvasPointerIdsRef`，并调用：

- `acquireCanvasInputLock()`
- `releaseCanvasInputLock()`

相关位置：

- `src/components/Canvas/usePointerHandlers.ts`
- `src/stores/uiInteraction.ts`

这套机制本意是避免非画布 UI 操作与画笔链路冲突，但也说明当前系统中存在第二套全局 pointer 会话管理。若浮层控件本身又有自定义 capture / preventDefault / stopPropagation，就更容易出现边界竞争。

### 5. 全局 `touch-action: none` 会放大 pen 被报为 touch 的问题

当前全局样式中，`body` 设置了：

- `touch-action: none`

相关位置：

- `src/styles/global.css`

这本身不等于 bug，但如果某些平台/设备/浏览器组合下，笔被上报成 `touch`，则：

- 原生控件默认手势行为可能被整体抑制
- 父层基于 `pen/touch` 的自定义拖拽逻辑更容易生效
- 问题体感会明显恶化

因此，“pen 被底层报成 touch”更像是一个**加剧因素**。

## 当前根因排序

### P1：父层容器抢占子控件拖拽会话

最值得优先处理的是 Settings/Panel 这类父层容器的自定义 pointer 拖拽逻辑。其特征与用户描述高度一致：

- 起拖后能响应一段距离
- 之后像是会话被改道
- 尤其容易发生在有自定义滚动 / 捕获逻辑的面板内部

### P1：自定义控件缺少 `pointercancel` / `lostpointercapture` 兜底

这类问题常见于：

- 颜色面板
- 曲线编辑器
- 非原生 slider 的自定义拖拽控件

如果 capture 丢失时没有收尾，控件状态机会残缺，直接表现为“拖拽半路断掉”。

### P2：Canvas 全局 input lock 与浮层 pointer 会话竞争

当前还没有直接证据证明它是这次问题的主因，但它明显是一个交互复杂度放大器。后续修复时需要一起评估，避免出现“修一个控件，另一个控件又被画布输入链影响”的回归。

### P3：底层将 pen 上报为 touch

这是需要验证的分支，不应直接假定为根因。当前代码里只有诊断面板展示了原始 `pointerType`，并没有主链路层面的 pen→touch 映射逻辑。

## 为什么这不像单纯的“识别成 touch”问题

如果主问题只是“笔被报成 touch”，理论上应该看到更统一、更稳定的症状，例如：

- 所有控件在同一平台上都普遍异常
- 应用内部会大量分支按 `pointerType === 'touch'` 处理

但当前代码检查结果是：

- 输入主链路并不依赖 `pointerType` 做 source 路由
- 真正高风险的实现集中在父层拖拽会话和自定义 capture 管理
- 某些控件已经显式用 `stopPropagation()` 把父层拦住，这类实现相对更稳

因此，更合理的判断是：

> 当前问题是“多层 pointer 会话管理相互竞争”，而不是“pointerType 分类错误”单点故障。

## 建议的后续验证

后续处理前，建议先补最小诊断证据，避免盲修：

1. **确认原始 `pointerType`**
   - 打开 Settings → Tablet 诊断面板
   - 用笔去拖异常控件
   - 记录显示的是 `pen` / `touch` / `mouse`

2. **记录是否出现 `pointercancel` 或 `lostpointercapture`**
   - 优先在 `usePointerDrag`、Settings 主容器、自定义 panel 拖拽处加临时日志
   - 确认会话是否在中途被浏览器或父层终止

3. **确认是父层抢占还是子控件自己断开**
   - 对异常控件记录 `pointerdown` 目标元素与最近父层容器
   - 检查是否命中了 Settings 的 scroll drag 或 panel drag 分支

4. **区分原生 range slider 与自定义拖拽控件**
   - 若原生 `input[type="range"]` 也异常，优先看父层会话与 `touch-action`
   - 若只有色盘/曲线类异常，优先看 `usePointerDrag` / 自定义控件状态机

## 影响范围

当前已确认需要重点关注的区域：

- `src/components/SettingsPanel/index.tsx`
- `src/hooks/usePointerDrag.ts`
- `src/components/ColorPanel/SaturationSquare.tsx`
- `src/components/ColorPanel/VerticalHueSlider.tsx`
- `src/components/Canvas/usePointerHandlers.ts`
- `src/components/Canvas/BrushQuickPanel.tsx`
- `src/components/UI/FloatingPanel/usePanelDrag.ts`
- `src/styles/global.css`

## 后续修复方向（供实现时参考）

以下只是实现方向，不是本次诊断结论：

1. 收紧父层拖拽接管条件，避免普通控件触发父层内容拖拽
2. 为所有自定义 pointer drag 统一补齐 `pointercancel` / `lostpointercapture`
3. 统一浮层与画布的 pointer ownership 规则，避免并行状态机抢占
4. 复核全局 `touch-action: none` 的作用域，避免影响普通 UI 控件
5. 为“笔拖 slider / 色盘 / 曲线编辑器 / 滚动条”补专门回归测试

## 备注

- 本文档基于 2026-03-06 的代码静态诊断与局部测试结果。
- 本次未修改代码。
- 后续应结合真实设备日志和手动复现录像进一步收敛根因。
