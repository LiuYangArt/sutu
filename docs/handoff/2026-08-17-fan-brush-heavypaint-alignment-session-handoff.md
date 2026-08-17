# 扇形笔刷 HeavyPaint 效果对齐任务交接

- 来源任务 ID：`01a00834-11c8-7743-92fe-9265bf160502`、`01a00d93-ff87-7e71-b1ae-02cc0ab8c88b`
- 日期：2026-08-17
- 项目目录：`/Users/apple/CodeProjects/sutu`
- 旧任务状态：两次恢复任务均因请求超时中断；最后一个实现回合未完成

## 用户目标与约束

修复当前扇形笔刷与 HeavyPaint 参考效果之间的差距。先沿用旧任务已经完成的差异诊断，再做最小充分实现和验证，不重做无关功能。

需要遵守项目根目录 `AGENTS.md`：UI 改动前阅读 UI 指南；代码改动使用项目的代码验证 Skill；用户可见文案走 i18n；不创建分支；不覆盖或回滚用户修改。

## 已完成且有证据的工作

旧任务已完成只读诊断，没有修改代码。诊断结论可由以下现有材料复核：

- HeavyPaint 研究文档：`/Users/apple/CodeProjects/sutu/docs/research/2026-08-12-heavypaint-fan-charcoal-brush-analysis.md`
- 当前 GPU 着色实现：`/Users/apple/CodeProjects/sutu/src/gpu/fanBrush/FanBrushPipeline.ts`
- 当前纹理定义：`/Users/apple/CodeProjects/sutu/src/stores/fanBrushTextures.ts`

截至第二次恢复后的复核，除本交接文档外，`git status --short` 和 `git diff --stat` 均无输出。第二个任务完成了素材与实现方式的只读探索和实现规划，但没有产生可恢复的代码写入、测试结果或 artifact。

## 已确认结论与关键数据

1. 扇形几何与参考实现基本等价，主要差异不在拓扑。
2. 当前刷毛素材是 RGB 图片，没有真正的 Alpha；实现用亮度充当遮罩，同时又让 RGB 参与着色，导致发黑、发脏、层次生硬。
3. 当前纹理纵向采样靠近约 0.16，部分范围越过图片上边界，在夹边采样下形成平直、黏连或重复区域；参考实现使用中心窄带。
4. 当前噪声形变幅度比参考实现弱一个数量级左右，且没有随形变同步调整纹理采样范围。
5. 当前缺少沿刷毛方向、随笔画进度衰减的轻微顺丝偏移。
6. 颜色噪声的总体方向接近参考，但刷毛 RGB 的额外混色放大了脏暗问题；现有“饱和度”参数未实际生效。
7. 过密输入过滤、长笔画采样压缩和前两个点不显示扇面属于次要差异。

## 已否定路线

- 不应优先重写扇形拓扑：现有三角列表与参考三角扇的最终形状等价。
- 只调不透明度、刷毛密度或色彩变化无法解决素材语义、夹边采样和形变不足这些根因。

## 当前阻断与第一处失败

没有代码层阻断。原任务及第一次恢复任务都在实现规划阶段发生 HTTP 408 请求超时。实现、测试和视觉验收均未开始；不能把其推理摘要中的方案视为已经落地或验证。

## 下一任务应立即执行

1. 完整读取 HeavyPaint 研究文档，并按 `heavypaint-brush-analysis` Skill 复核参考源码中的 Alpha、采样窗口、形变、顺丝偏移和颜色公式。
2. 检查当前刷毛与颜色噪声素材的通道、尺寸和像素分布；制作或替换为真正带 Alpha 的刷毛素材，保留可追溯的生成方式。
3. 修正中心采样和边界行为，避免任何扇面区域反复夹取同一行像素。
4. 对齐形变幅度、随形变变化的采样范围和顺丝偏移，再修正颜色混合与饱和度行为。
5. 补充确定性测试，覆盖纹理坐标不越界、参数实际生效及关键公式；必要时增加素材通道检查。
6. 使用内置浏览器启动本地应用进行真实笔画视觉验证，并保存可复查截图或其他 artifact。
7. 按 `code-change-verification` Skill 运行最小充分验证，结束后清理开发进程。

## 验收标准与停止条件

- 刷毛遮罩由 Alpha 正确驱动，不再因素材 RGB 同时参与遮罩和着色而脏暗。
- 纹理采样不发生边缘夹取导致的平直或重复刷毛。
- 形变、断裂、翻卷、飞白和轻微顺丝拖拽明显接近研究文档中的 HeavyPaint 参考。
- 颜色变化自然，相关公开参数均真实生效。
- 新增或更新的自动化验证通过；本地真实笔画完成视觉核对并留下 artifact。
- 不扩大到无关输入链路、通用笔刷架构或界面重构。

若无法获得可比的参考笔画或视觉判断仍存在实质歧义，应先报告现有截图与剩余差异，请用户判断，不以仅通过编译作为完成。

## 权威材料与建议技能

- 研究依据：`/Users/apple/CodeProjects/sutu/docs/research/2026-08-12-heavypaint-fan-charcoal-brush-analysis.md`
- UI 规范（如涉及界面）：`/Users/apple/CodeProjects/sutu/docs/ui-guidelines.md`
- 测试策略：`/Users/apple/CodeProjects/sutu/docs/testing-strategy.md`
- 建议技能：`heavypaint-brush-analysis`、`code-change-verification`；本地视觉验证优先使用 Codex 内置浏览器。
