# 最近一次知识库自动化运行

## 运行摘要

- 运行时间：2026-03-09 04:22 CST
- 运行类型：首次基线建立
- 扫描范围：当前 UI、当前状态管理、当前行为代码、相关测试、README、现有知识库
- 结果：新增 3 篇，修订 5 篇目录结构，保留 6 篇原内容不大改

## 新增文档

- `docs/knowledge/features/quick-export.md`：基于顶部菜单入口、快捷键、导出面板和测试补建
- `docs/knowledge/features/curves-adjustment.md`：基于图层右键入口、曲线面板和历史条目补建
- `docs/knowledge/features/history-panel.md`：基于面板入口、快捷键、跳转行为和测试补建

## 更新文档

- `docs/knowledge/index.md`：目录从 8 项扩到 11 项，并更新当前基线状态
- `docs/knowledge/features/brush-tool.md`：统一章节标题为“怎么操作”
- `docs/knowledge/features/canvas-basics.md`：统一章节标题为“怎么操作”，保留尺寸与缩放两个子段
- `docs/knowledge/features/free-transform.md`：统一章节标题为“怎么操作”
- `docs/knowledge/features/gradient-tool.md`：统一章节标题为“怎么操作”
- `docs/knowledge/features/layers.md`：统一章节标题为“怎么操作”

## 本次取证重点

- 工具栏与左侧工具栏：确认画笔、渐变、缩放、AI、快速导出等真实入口
- 图层面板与右键菜单：确认自由变换、曲线调整、批量重命名、合并等入口
- 设置页与 i18n：确认 Blender Bridge、快速导出、历史记录、曲线等可见文案
- 状态管理：确认默认值与实际限制，例如 AI 并发上限、平铺预览限制、JPG 不支持透明
- 测试：确认 Smart Ratio、快速导出、Bridge 配置、历史跳转、渐变透明等行为

## 无需更新

- `blender-bridge`、`nano-banana-ai`、`tiling-painting`、`free-transform` 现有主流程描述与当前代码基本一致
- 本次没有发现仅靠旧计划文档才能成立的结论

## Needs Human Review

- `brush-tool` 中“尺子模式”的中文用户名称与手感描述只能从图标与代码行为侧确认，若产品想统一对外文案，建议人工定稿
- `history-panel` 当前文档按已接入的历史条目类型描述，但未逐项覆盖所有未来可能新增的条目名
