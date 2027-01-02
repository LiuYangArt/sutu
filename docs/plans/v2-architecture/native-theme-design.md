# Sutu 原生主题系统 · 调研与建议（2027-01-02）

状态：**设计草案，尚未实现主题编辑器、导入导出或新渲染效果。** 不阻塞当前原生绘画引擎重构。继承 [UI Element Library / Draft10](native-ui-element-library.md) 的交互合同，配色只是默认方案，不改变文档颜色。

## 1. 参考成熟设计系统，而不是照搬复杂设置

- [Design Tokens Community Group 2025.10](https://www.designtokens.org/tr/2025.10/format/)：JSON 中的命名、类型、引用、分组与复合 token。适合平台无关的可交换设计参数。Sutu 借用“种子值 → 语义值 → 控件”的思路，不要求终端用户填写完整 DTCG 结构。
- [Qt QPalette](https://doc.qt.io/qt-6/qpalette.html)：控件引用颜色角色而非写死具体色值，并区分可用/禁用/非活动状态。采用角色，不给每个 Button/Select/LayerRow 重复建参数。
- [Material 3 interaction states](https://m3.material.io/m3/pages/interaction-states) 与 [easing/duration](https://m3.material.io/styles/motion/easing-and-duration)：统一交互的 hover/pressed/focus 等反馈类型，按语义选动画速度。Sutu 默认更紧凑、更快，不复制移动端时长、波纹或弹跳。
- [Apple HIG Motion](https://developer.apple.com/design/human-interface-guidelines/motion)：频繁操作要避免花哨运动；强调短促明确反馈与减少运动选项。绘画软件尤其如此。
- [Blender Theme Preferences](https://docs.blender.org/manual/en/latest/editors/preferences/themes.html)：即时预览、主题预设和导入导出值得学；不照搬数量繁多的逐编辑器/逐控件颜色属性。Sutu 优先少量统一参数。
- [WCAG 2.2 text contrast](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum) 和 [non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast)：文字普通尺寸 4.5:1、必要图标/焦点/状态提示 3:1，可作为桌面主题的可读性参考，不宣称由此完成全部无障碍认证。
- [Slint global](https://docs.slint.dev/latest/docs/slint/reference/language/globals/) / [Rectangle](https://docs.slint.dev/latest/docs/slint/reference/elements/rectangle/) / [Animations](https://docs.slint.dev/latest/docs/slint/reference/language/animations/)：已有全局属性、圆角、描边、阴影和状态动画，Rust 可向导出的 global 注入数据。当前 repo 锁定 Slint 1.19.1、software renderer（见 `ui/slint-panel/Cargo.toml`）；本机对应 crate 源码明确注明 inner-shadow 仅 Skia 支持。不能把最新 API 存在当作当前渲染器效果已支持。

## 2. 推荐格式：简洁的版本化 JSON

不采用 CSS（原生 Slint 没有浏览器 CSS cascade；任意样式覆盖也会破坏共享组件契约）；XML 在此不提供额外价值。采用易读、易分享、Rust 可严格校验的 `.sutu-theme.json`。数据文件无代码/脚本/外部资源引用。首次版本只存用户主动编辑的种子值，不存计算出的 hover、圆角或每个控件的最终颜色。DTCG 兼容导出可延后独立评估。

以下 JSON 为提案示例，不是已冻结的格式。快照使用当前中性深色调，青色可自由替换。

```json
{
  "schemaVersion": 1,
  "name": "Sutu Neutral",
  "colors": {
    "workspace": "#393939",
    "canvasSurround": "#454545",
    "panel": "#242424",
    "control": "#303030",
    "text": "#F5F5F5",
    "accent": "#13E6D0",
    "danger": "#F24B2C"
  },
  "states": {
    "hoverStrength": 0.09,
    "pressedStrength": 0.16,
    "selectedStrength": 0.22
  },
  "shape": {
    "radius": 10,
    "inset": 4,
    "density": 1.0,
    "fontSize": 14
  },
  "effects": {
    "stroke": { "width": 0, "opacity": 0.3 },
    "shadow": { "opacity": 0.18, "blur": 12, "offsetY": 3 },
    "innerGlow": { "opacity": 0, "size": 4 }
  },
  "motion": { "mode": "snappy", "speed": 1.0 }
}
```

### 颜色：七个种子 + 三个统一状态强度

| 可编辑参数 | 作用和推导 |
|---|---|
| workspace、canvasSurround | 软件外壳和画布周围的灰，并非绘画像素或色彩空间。 |
| panel、control | 面板/弹窗基底、按钮/输入框基础底色；raised/secondary/slider fill 由同一中性表面相对亮度推导，使取消按钮和底色可区分。 |
| text | 主文字；次级文字与禁用态按对比、层级推导。 |
| accent、danger | 激活/确认与危险操作；各自的前景色从深/浅候选中按对比选取，hover/pressed 用同一套色调变化。 |
| hover/pressed/selected strength | 对中性表面按统一规则生成状态色；Accent 变体仍保持语义色。菜单当前导航只用中性 hover 灰，不同时着色已选行；真实选中/激活仍是 accent 或标记。 |

状态优先级原则：disabled > pressed > hover > normal；selected 是独立语义状态，焦点是独立的键盘可见指示，不靠同一个填充色表达。一项只呈现一个当前 hover/keyboard 导航高亮；选中不等于 hover。鼠标拖动 Slider 不出现外圈，文本编辑/键盘焦点保持可辨。颜色推导集中在 Rust（简单确定的 sRGB 混合，深浅体系都测试），不能各控件自行随意加暗色。可读性检测在编辑器提示冲突并推荐更清楚的前景，不悄悄覆盖用户选中的颜色。无意义描边默认关闭。

### 几何：一个圆角 + 一个基准间距

正常按钮、输入框、下拉 trigger 与 popup 外框 = radius；menu inset = inset；每条菜单项的半径 = max(0, 外框实际半径 - inset)。以默认 10/4 为例，外框/trigger R10 → 内菜单项 R6。面板默认内边距 1.5 × inset，即 6；面板外半径 radius + panel inset，即16。再嵌套 4px 的元素 R6。统一逻辑坐标，一次 DPI 换算；按控件可用宽高的一半 clamp 实际半径，计算子圆角时使用该实际外半径。图标圆形命中区、渐变 marker、连接 tab 的过渡圆弧是几何语义，不能把所有控件机械设成同一半径。密度与字体尺度独立于装饰圆角，约束行高/点击区域，不允许把文字切掉。默认预览保留 Draft10，数值范围待实际布局测试再冻结。

### 质感：只保留描边、投影、内发光

- 描边：width、opacity，颜色默认从可读中性色 derive；width=0 关闭普通装饰描边。键盘 focus 与渐变 marker、画布 gizmo 属功能提示，不随装饰描边关闭。
- 投影：opacity、blur、offsetY，X 默认 0，spread 默认0；color 为中性深色。默认只给浮动层（popup、dialog、floating panel）轻投影；不让每行列表或每个 slider 都生成模糊区域。opacity=0 关闭；blur=0 是锐利投影，不等于关闭。
- 内发光：opacity、size，默认从浅中性色推导，偏移为零以形成均匀内缘光。opacity=0 关闭。当前 software renderer 不实现原生 inner-shadow，先验证小型缓存圆角遮罩/九切片或等效渐变是否视觉一致且成本可控；无法满足就明确显示暂不可用，不为了这一装饰切换 Skia、引入重依赖、每帧进行模糊或假装支持。高级自定义颜色可在真实需求出现后再考虑，不预先加入几十个参数。
- 主题图片中的描边、投影、内发光是同一表面材质；在组件库封装一套 Surface/Control 样式，不在业务组件分别绘制。主题默认仍是用户认可的实心低装饰风格。

## 3. Motion：默认 Snappy，反馈立即发生

这些是 Sutu 建议的初始时长，不是外部规范规定值。先以用户输入与状态变化是否在下一次 UI 帧可见为验收；动画只是装饰层，不延后 hit test、输入处理、命令或绘画提交。

| 交互 | 默认 |
|---|---|
| Press / 按下、焦点、工具激活、关闭命令 | 状态/命令立即，按下无需等待插值 |
| Hover/释放颜色 | 约 50–80ms 短颜色过渡，只改变视觉，不妨碍连续点选 |
| 菜单与小弹出层 | 打开约 90–110ms 的淡入；关闭 60–80ms 或直接消失；不弹跳，不把鼠标移动和 Safe Triangle 绑定到动画 |
| Dialog/Panel 折叠或切换 | 非高频可选约 120–150ms；Dock 拖动和 resize 直接跟手 |
| Slider 拖动、笔刷/画布、Gizmo | 0ms，真实值与光标同步；不在输入链平滑状态或故意延迟 |
| 系统减少动态效果或用户 Off | 禁用非必要运动，状态和可读提示仍即时 |

短颜色反馈用简单、无 overshoot 的 ease-out；小弹层使用快收尾 cubic-bezier(0.2,0,0,1)，不需要用户调四个控制点。退出优先减少占屏时间；不排队旧动画，状态改变可重定向。编辑器只提供 Off / Snappy / System（遵循系统 Reduce Motion）与一个可选总速度滑条，先不暴露弹簧质量/阻尼曲线。连续绘画期间避免装饰性动画唤醒或引发 GPU canvas redraw；UI peer 独立，不影响笔刷或文档的事务。

## 4. 主题编辑器与组件库的唯一数据流

- Settings → Appearance → Theme：选内置/自定义预设，实时预览按钮、slider、Select/Context Menu、浮动 Panel、确认框与禁用态。预览使用真实共享 Slint controls，不是单独绘制的网页或第二套 CSS。左侧基础颜色、形状、质感、动效四组，日常设置只显示少量 seed 参数；转换出的状态/圆角可显示只读值供检验。
- Edits 只改本地 draft，刷新组件库和安全预览；Apply/Cancel/Reset/Save As/Import/Export；恢复默认不删除其他已保存预设。主题切换不得留下半套 token，坏版本、非法类型/NaN、超界值、未知字段应明确报错并保持原主题。有限文件大小（建议64KiB），版本号、严格类型和范围（具体上限随布局验收冻结）；不接受 CSS、Slint、脚本、任意字体路径或外部 URL。存储主题与 UI 布局/绘画文档独立，写新文件/原子替换由正常设置保存流程处理。
- Rust 维护 ThemeSpec（JSON 种子）→ 一次解析、验证、求值 → ResolvedTheme（全量语义参数）→ 当前 SutuTheme global。在真实 UI peer 内同步更新各组件实例；HTML 设计审阅可以从同一个 schema/样例生成，但不变成第二权威实现。无需编译项目即可修改颜色、圆角等主题数据。
- 现有 `ui/slint-panel/ui/components/theme.slint` 已具角色属性及 R16/6→R10→R6 关系。下一步只补共享种子输入/派生层和真实 gallery 回归，再扩主题页面；不要在当前未完全迁移的菜单、Dock 或复杂工具尚未实现时加入逐控件专有参数。若需要 JSON 解析依赖，复用现有锁中可用的 serde/serde_json 版本，评估新增 feature 和编译体积，不另引 CSS 引擎。
- 主题绝不修改画布像素、ICC/LUT、笔刷颜色、材质、文档历史、活动 layer、GPU tile 或保存版本。颜色周围背景是显示外壳，不是文档工作空间；外观设置也不是 #255/#256 增加颜料混色。

## 5. 工作顺序与验收

1. **当前仅调研和设计存档**。先明确现有 Slint 实际皮肤的 baseline palette/控件状态/圆角，所有旧用户审阅意见保持不变。
2. UI 迁移时补共享 Type/Palette/Geometry/Effect/Motion resolver，真实 Dev gallery 除当前深色外，至少测试替代 accent、浅/深及高对比主题；按不同 DPI 验证同心圆角，Select/右键菜单、tab、Slider、Cancel、Focus/Disabled，验证一处修改全部使用同源值。
3. 主题页面/JSON import export：有效文件 round-trip、错误和超界不部分应用、未知 schema 可恢复，取消还原，文件安全和默认恢复；不需要重启 UI 或绘画 host 才换主题。
4. 质感单独做实际软件 renderer 像素与性能证据，0 关闭、圆角阴影无裁切、内缘光形状一致、滚动/resize 不做每控件全屏 blur。动画同样测关闭/低运动、立即输入、无动画热路径、连续真实 UI 窗口帧响应，保持绘画过程中 GPU/CPU 资源可控。
5. 用户真正选择喜欢的主题、质感和动效后再冻结默认值。无真实窗口证据不得把 HTML 预览或数据解析验收当成产品完成。
