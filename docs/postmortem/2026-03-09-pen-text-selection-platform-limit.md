# 网页版 pen 文本框选失败复盘（2026-03-09）

**日期**：2026-03-09  
**Issue**：[#212](https://github.com/LiuYangArt/sutu/issues/212)  
**状态**：暂停；问题保留跟踪，但本轮不落地代码修复

## 背景

用户反馈：

1. 在网页版中，使用笔无法在文本输入框内拖拽选中文字。  
2. 鼠标同场景可正常框选。  
3. 首次观察点出现在 Settings 数字输入框，随后在 AI Generator 的多行 `textarea` 中也稳定复现。  

由于此前仓库里记录过 Settings 滚动条 / Slider 的 `PointerEvent + pen` 兼容问题，本轮一开始曾怀疑是同类事件路由缺陷。

## 现象

本轮确认到的稳定现象：

1. Settings 中数字输入框，mouse 可拖拽选中文字，pen 不可。  
2. AI Generator 中 Prompt `textarea`，mouse 可拖拽选中文字，pen 不可。  
3. 问题跨多个面板复现，不局限于 Settings 局部实现。  
4. 关闭 Windows Ink 不可接受，因为会直接影响压感能力。  

## 初始假设

### 假设 A：复现的是 Settings 滚动条 / Slider 同类问题

依据：

1. `docs/postmortem/2026-02-08-wintab-pressure-drop-stopgap.md` 中补记了 Settings 滚动条的 `PointerEvent + pen` 异常。  
2. 当前用户体感也表现为“pen 路径和 mouse 路径不一致”。  

结论：**部分相关，但不是同一根因。**

原因：

1. Settings 主区拖拽逻辑已经显式避开了 `input / textarea / select`。  
2. AI Generator 的 `textarea` 也同样失败，说明不是 Settings 局部滚动逻辑独有问题。  

### 假设 B：全局 `touch-action: none / user-select: none` 误伤了文本选区

依据：

1. `src/styles/global.css` 曾在 `body` 上声明全局 `touch-action: none` 与 `user-select: none`。  
2. `index.html` 里还存在一份更早的内联 bootstrap 样式，也对 `body` 做了同样限制。  
3. 这类样式非常容易把 pen 输入从“文本选择”导向“触摸/手势语义”。  

结论：**这是一个真实问题，但不是最终根因。**

原因：

1. 本轮曾收紧这些样式范围，并恢复 `textarea / input / panelContent` 的文本选择能力。  
2. 浏览器自动化复测后，即使 `body / FloatingPanel / textarea` 的计算样式全部恢复为 `auto / text`，pen 仍无法拖拽选中文字。  

## 本轮排查过程

### 1. 仓库内链路排查

优先检查了以下方向：

1. `docs/postmortem` 中与 pen / PointerEvent / scrollbar / slider 相关的既有记录。  
2. Settings 面板中的自定义滚动拖拽与 `pointer capture` 逻辑。  
3. `FloatingPanel`、`global.css`、`Canvas.css`、`AIGeneratorPanel` 等祖先层样式与事件绑定。  

得到的阶段性结论：

1. Settings 的内容区拖拽逻辑不会主动接管 `input / textarea`。  
2. `FloatingPanel` 和全局样式里确实存在过宽的 `user-select / touch-action` 限制。  
3. 这些限制值得记录，但不足以解释最终现象。  

### 2. 尝试性改动与回退

本轮曾短暂尝试以下方向：

1. 收紧 `global.css` 中 `body` 级别的 `touch-action / user-select`。  
2. 收紧 `FloatingPanel` 中“整块面板不可选中”的策略，仅保留标题栏/resize handle 不可选中。  
3. 增加了对应的样式回归测试。  

后续结论：

1. 这些改动没有解决 pen 文本选择问题。  
2. 继续保留只会平白改变现有交互策略。  
3. 因此本轮已全部回退，不保留任何功能代码或测试改动。  

### 3. 浏览器自动化复现

为避免继续在代码层盲猜，本轮使用 Playwright + Chromium 做了两组对照实验。

#### 实验 A：在 PaintBoard 页面内复现

目标：

1. 打开 `/app`。  
2. 打开 AI Generator。  
3. 在 Prompt `textarea` 中分别用 mouse 和 pen 拖拽。  
4. 读取 `selectionStart / selectionEnd`。  

结果：

1. mouse：可正常选中文字。  
2. pen：事件能够到达 `textarea`，且 `defaultPrevented` 为 `false`，但选区始终不变化。  

这说明：

1. 不是某个 React 层 `preventDefault()` 在直接抢事件。  
2. 至少在 Chromium 中，pen 与 mouse 在原生文本编辑控件上的行为语义并不相同。  

#### 实验 B：最小空白页对照

目标：

1. 使用 `data:` 页面，只放一个原生 `textarea` 和一个原生 `input`。  
2. 不加载 PaintBoard 任何样式与逻辑。  
3. 对比 mouse 与 pen 的文本拖拽选择结果。  

结果：

1. `textarea`：mouse 可选中，pen 不可。  
2. `input`：mouse 可选中，pen 不可。  

这是本轮最关键的证据。

## 最终结论

本问题**不再归因于 PaintBoard 站内实现**，而更接近：

1. Windows 笔输入语义（Windows Ink / stylus）  
2. Chromium 系浏览器对 pen 在原生 editable 控件上的行为处理  
3. 宿主容器（如 WeCom 内嵌环境）进一步放大或延续该行为  

换句话说：

1. 我们的页面不是完全“没有噪音”，因为确实曾存在过宽的全局样式限制。  
2. 但即使移除这些站内限制，问题依旧在 Chromium 最小页里复现。  
3. 因而当前不能合理承诺“通过仓库内代码修复即可解决”。  

## 为什么本轮不继续实现

1. 关闭 Windows Ink 会直接影响压感，不符合产品底线。  
2. 继续堆叠 CSS / PointerEvent 补丁，已经缺乏证据支持。  
3. 在确认最小空白页也复现后，继续站内实现只会制造伪修复。  

## Issue 处理策略

本轮选择：

1. **Issue 保持 OPEN**，不关闭。  
2. **当前暂停**，不继续投入实现。  

原因：

1. 问题是真实存在的，不适合标记为“已解决”或“无效”。  
2. 当前证据表明它更像外部平台/浏览器限制，适合作为长期跟踪项保留。  
3. 若未来 Chromium / Edge / WeCom / Windows Ink 提供新线索，可以直接在原 issue 上续查。  

## 经验沉淀

1. 涉及 pen / touch / mouse 差异时，必须尽早做“最小空白页对照”，否则很容易把平台问题误判成站内缺陷。  
2. 仓库内已有相关 postmortem（如 scrollbar / slider / iPad PointerEvent）可以提供排查方向，但不能替代当前场景的独立证据。  
3. “看起来像同类问题”不等于“根因相同”；文本编辑控件的原生行为需要和自定义拖拽控件严格区分。  
4. 当站内改动不能改变最小复现结果时，应及时停止实现，转入外部兼容性调查。  

## 后续再开条件

满足任一项再继续：

1. Chromium / Edge / WeCom / Windows Ink 有新的公开修复信息。  
2. 同一支笔在 Firefox 或其他宿主中行为明显不同，能进一步缩小范围。  
3. 需要给用户提供运行时诊断面板或兼容性说明文档。  
