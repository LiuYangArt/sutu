# 最近一次知识库自动化运行

## 运行摘要

- 运行时间：2026-03-18 03:24 CST（本地自动化运行）
- 运行类型：增量巡检（基于上次成功运行后的提交）
- 上次成功运行时间（调度器）：2026-03-16T19:22:08.353Z
- 结论：识别到 1 项用户可感知能力增强（套索样条编辑）；已增量更新对应功能文档

## 本次取证范围与结果

1. Git 提交与变更文件（`git log --since='2026-03-16T19:22:08Z'`）
- 命中功能提交：`bee82a0 feat(#224): preserve polygonal anchors when converting lasso to spline (#226)`
- 代码差异覆盖：
  - 选区样条会话运行时：`useCanvasLassoSplineSession.tsx`
  - 样条浮层与锚点菜单：`StrokeSplineOverlay.tsx`、`LassoSplineAnchorContextMenu.tsx`
  - 语义转换：`lassoSplineAnchorSemantics.ts`
  - i18n：`src/locales/en-US.json`、`src/locales/zh-CN.json`
  - 回归测试：`useCanvasLassoSplineSession.test.tsx` 等

2. UI 入口 / 文案 / 状态管理核对
- 新增可见文案 key：
  - `splineStroke.action.polygon`
  - `splineStroke.action.toStrokeSpline`
  - `splineStroke.anchorMenu.toCorner`
  - `splineStroke.anchorMenu.toSmooth`
- 套索样条浮层新增 artist 可操作入口：
  - `多边形`（点击转换、拖动调边数）
  - `转为笔划样条`
  - 锚点右键菜单：角点/平滑点切换
- 状态语义变化：`Alt` 多边形输入点进入样条会话后，角点语义会被保留（直边更稳定）

3. 测试与 README 线索
- 测试明确覆盖：
  - polygon 拖拽调边数
  - corner/smooth 右键切换
  - polygonal 轮廓提交保持直边（不被导出为弧线）
- 本轮时间窗内 `README.md` 未提供额外新增功能入口

## 本次文档变更

- 更新 [`docs/knowledge/features/selection-tool.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/features/selection-tool.md)
- 更新 [`docs/knowledge/_automation/last-run.md`](/Users/apple/CodeProjects/sutu/docs/knowledge/_automation/last-run.md)
- 未改动 `docs/knowledge/index.md`
- 未改动其余 `docs/knowledge/features/*.md`

## 未改写项（原因）

- `last-stroke-spline-edit`：本轮提交主要是“套索选区样条会话”增强，未发现“最近一笔样条编辑”入口语义发生同等级用户可见变化
- 其余功能文档：证据不足以支持新增/下线/行为变更

## 验证

- 变更范围：`docs/knowledge/**`
- 本轮未改动 `src/**`、`src-tauri/**`、`scripts/**`、`.github/workflows/**`
- 按仓库规则可跳过重型代码验证；已执行文档内容与引用路径人工复核

## Needs Human Review

- `gh` 当前环境无法连接 `api.github.com`，未能独立拉取 merged PR/closed issue 列表；本轮“PR #226 / issue #224”信息来自提交标题线索，建议在可联网环境补跑 `gh pr list --search` 与 `gh issue list --search` 做最终对账。
