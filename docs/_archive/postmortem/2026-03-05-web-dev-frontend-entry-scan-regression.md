# 2026-03-05 Web Dev Frontend Entry Scan Regression

## 背景

- 时间：2026-03-05
- 场景：在 worktree 中执行 `pnpm dev:frontend`，Vite 启动阶段失败。
- 现象：
  - 控制台显示 `Failed to scan for dependencies from entries`，并列出多个 html 入口（`tests/visual/*`、`ui-reference/*`、`playwright-report/*`）。
  - 关键报错为 `No matching export in "src/utils/strokeBuffer.ts" for import "BrushStamper"`。

## 影响

- Web 开发服务器无法启动，阻塞 #175 的联调与验收。
- 问题表象容易被误判为“worktree 环境异常”或“本次业务改动引入回归”。

## 根因拆解

1. Vite 预扫描入口范围过宽（主因）

- `optimizeDeps` 未显式限定 `entries` 时，会扫描仓库内多个 html 文件。
- 仓库中存在历史可视化页面 `tests/visual/gpu-cpu-comparison.html`，其模块导入会被一并解析。

2. 历史调试页面仍依赖已删除符号

- `tests/visual/gpu-cpu-comparison.html` 仍在 import `BrushStamper`。
- `src/utils/strokeBuffer.ts` 运行时代码中 `BrushStamper` 已被移除（此前架构收敛后的历史清理），导致解析期直接报错。

3. 与本次 #175 功能改动无直接因果

- 错误发生在 Vite 入口扫描与历史页面依赖层，不是 PNG 导出与设置持久化逻辑本身。

## 修复动作

1. 收敛 Vite 预扫描入口

- 在 `vite.config.ts` 中为 `optimizeDeps` 增加：
  - `entries: ['index.html']`
- 目的：开发时仅扫描主应用入口，避免历史调试页面影响主流程。

2. 保留测试页面但做兼容修复（不删除资产）

- `tests/visual/gpu-cpu-comparison.html`：
  - 移除 `BrushStamper` import；
  - 将 dab 生成逻辑替换为“等间距采样”实现，保持该页面仍可用于可视化比对；
  - 更新对应说明文案。

3. 回归验证

- `pnpm typecheck` 通过；
- 受影响测试通过（Web adapter + QuickExport 测试集合）。

## 为什么不直接删测试页面

- 直接删除确实能消除当前错误，但会丢失一块已有可视化排障工具，后续 GPU/CPU 对比定位成本上升。
- 本次采用“保留资产 + 去除过时依赖”的方式，风险更低且不牺牲调试能力。

## 经验沉淀

1. dev server 配置要和仓库资产规模匹配

- 当仓库包含实验页、报告页、视觉测试页时，必须显式限制预扫描入口，避免非主链路依赖污染主开发流程。

2. 历史调试资产需要跟随架构演进

- 主链路删除/重命名核心符号后，应同步检查 `tests/visual`、`ui-reference` 等非主运行目录，防止“历史页面拖垮启动”。

3. 先判定根因层级，再决定是否删文件

- 入口扫描问题优先通过配置隔离；
- 文件删除只作为最后手段，避免误伤长期调试资产。

## 后续 guardrail

- 在 `dev` 相关配置变更 checklist 增加一项：确认 `optimizeDeps.entries` 与主入口一致。
- 对 `tests/visual` 建议增加轻量 smoke（至少确保 import 符号仍存在），避免未来再次引用已下线 API。
- 发生“dev 启动失败”时，先检查入口扫描与历史页面依赖，再排查业务逻辑，减少误判。

