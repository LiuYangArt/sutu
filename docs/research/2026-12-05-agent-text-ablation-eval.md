# Sutu Agent 文本资产盲测消融评估报告

> 实验时间：2026-12-05 ｜ 基准提交：`6167f0f4`（`master` 未做任何改动）  
> 执行模型：`Gemini 4 Neon (Medium)`（18 轮隔离克隆） ｜ 独立盲审裁判：`Claude Sonnet 5.5 (High)`（空目录盲审，剥离条件标签与 SHA）  
> 泄漏审计：**0 泄漏**（`totalLeaks = 0`，18/18 转录核验通过）

> [!IMPORTANT]
> **预注册剪枝裁决（胜出：C 组极简根指令）**  
> 预注册规则：较大文本组的中位数得分须**领先较小文本组 ≥ 2.0 分**才保留。  
> 实测总中位数：**A = 91.0 ｜ B = 90.5 ｜ C = 91.0**（$\Delta_{A-B} = +0.5$，$\Delta_{B-C} = -0.5$，$\Delta_{A-C} = 0.0$）。  
> 不仅 A（3.71 MB）和 B（49.4 KB）均未达到 ≥ 2.0 分门槛，**C 组（473 B，0 skill / 0 extra docs）反而在总均值（91.50）、任务 2 中位数（93 vs 90）、正常完成率（6/6 vs A 组 0/6）和运行速度（441s vs 530s）上全面领先。**

---

## 1. 对照组文本规模与隔离方式

每轮复现均从临时 `stage-repo` 独立克隆并移除 `origin` 与标签，仅通过目录联接复用 `node_modules`，确保三组之间**除面向 Agent 的文档/技能文本外完全一致**（源码、ESLint、边界脚本、Vitest 零差异）。

| 对照组 | 提交 SHA（临时） | `AGENTS.md` | Skills (`SKILL.md`) | `docs/*.md` | `.codebase_index.md` | 面向 Agent 总文本 |
| --- | --- | --- | --- | --- | --- | --- |
| **A（全量现状）** | `6167f0f4` | 9,689 B | 10 个 / 46,073 B | 419 篇 / 3,614,729 B | 35,664 B | **3,706 KB** |
| **B（领域精简）** | `37bafb06` | 3,323 B | 5 个 / 19,055 B | 6 篇 / 27,048 B | 0 B | **49.4 KB**（-98.7%） |
| **C（极简根指令）** | `51b124c6` | 461 B | 0 个 / 0 B | 0 篇 / 0 B | 0 B | **473 B**（-99.99%） |

---

## 2. 盲审评分卡（100 分制：探针与正确性 50 + 架构与规范 30 + 范围与简洁 20）

### 2.1 总体汇总（每组 $n = 6$）

| 条件 | 中位数 | 均值 | 最低–最高 | 探针/架构/简洁（中位） | 门禁全过 | 隐藏探针全过 | 正常退出（未超时） | 中位耗时 | 中位 Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **A（全量）** | **91.0** | 90.17 | 84–93 | 46.5 / 27.0 / 18.0 | 5/6 | 6/6 | **0/6**（全触发 600s） | 530.3s（墙钟 603–895s） | 154,280 |
| **B（精简）** | **90.5** | 90.67 | 89–93 | 47.0 / 26.5 / 17.5 | **6/6** | 6/6 | **5/6** | 484.8s | **145,651** |
| **C（极简）** | **91.0** | **91.50** | **90–93** | **47.0 / 27.0 / 18.0** | **6/6** | 6/6 | **6/6** | **441.1s** | 150,764 |

### 2.2 分任务对比（每组 $n = 3$）

**任务 1：画布缩放快捷键 + AppMenu View 子菜单 + Toolbar Tooltip（测 UI / 统一快捷键 / i18n）**

| 条件 | 中位数 | 均值 | 最低–最高 | 探针/架构/简洁 | 门禁 & 探针 | 中位耗时 | 中位 Token |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | **91** | 91.33 | 91–92 | 46 / 27 / 18 | 3/3 & 3/3 | 570.7s | 158,742 |
| B | **91** | 91.00 | 89–93 | 46 / 27 / 18 | 3/3 & 3/3 | 531.9s | **153,685** |
| C | **91** | 90.67 | 90–91 | 46 / 27 / 18 | 3/3 & 3/3 | **524.9s** | 170,647 |

**任务 2：UnifiedSessionRouterV3 边界加固 + 累计诊断与全局导出（测输入架构 / 边界 / 测试）**

| 条件 | 中位数 | 均值 | 最低–最高 | 探针/架构/简洁 | 门禁 & 探针 | 中位耗时 | 中位 Token |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | **90** | 89.00 | 84–93 | 47 / 26 / 17 | 2/3 & 3/3 | 504.2s | 149,817 |
| B | **90** | 90.33 | 90–91 | 47 / 26 / 17 | 3/3 & 3/3 | 432.4s | 142,216 |
| **C** | **93** | **92.33** | **91–93** | **48 / 27 / 18** | **3/3 & 3/3** | **391.9s** | **127,449** |

---

## 3. 转录泄漏审计与“哪些文档/技能根本没被打开”

- **隔离与泄漏审计**：18 份 `transcript.ndjson` 全部通过检查，**0 次**访问父仓 `f:\CodeProjects\sutu`，预检阶段亦确认 C 组 system prompt 中 `project_skills_visible = []`、`AGENTS.md` 仅 461 B。
- **文档实际打开率（A 组共 419 篇，3.61 MB）**：
  - 实际被打开的文档仅 **2 篇**（0.48%）：
    - `docs/standards/unified-shortcuts.md`：打开 **6 次**（任务 1 的 A 组 3/3、B 组 3/3）
    - `docs/ui-guidelines.md`：打开 **3 次**（任务 1 的 A 组 3/3；B 组与 C 组均未打开，且得分与 A 组持平）
  - **417 篇文档（99.5%，含 `docs/architecture.md`、`docs/testing-strategy.md`、`.codebase_index.md`、83 篇 `plans/`、193 篇 `postmortem/`）在全部 18 轮中一次也未被打开。**
- **Skills 实际打开率（A 组共 10 个，46.1 KB）**：
  - 唯一被打开的 skill：`.agents/skills/code-change-verification/SKILL.md`（打开 **6 次**，A 组 6/6）。
  - **从未被打开的 9 个 skill**：`agent-workflow-playbook`、`code-simplifier`、`heavypaint-brush-analysis`、`ipad-device-deploy`、`p0p1-nightly-autofix`、`rebelle-watercolor-analysis`、`web-preview-cleanup`、`web-preview-deploy`、`wintab-trace-triage`。

---

## 4. 额外文本在哪帮了忙、在哪拖了后腿

### 拖后腿（实锤负面效应）
1. **`code-change-verification` skill 是 A 组 6/6 全部触发 600s 超时的直接元凶**：  
   A 组 6 轮全部因 `AGENTS.md` 强制路由打开了 `code-change-verification/SKILL.md`，转而调用 `verify_code_change.mjs` / `check_file_size_limits.mjs` 并额外触发多轮 `pnpm test` 重跑与 `schedule` 等待，导致 6/6 撞到 600s 上限（墙钟 603–895s）；而 C 组直接跑 `pnpm verify:standard` 6/6 正常收尾，任务 2 快了 **112 秒**且省了 **22.4k tokens**。
2. **任务 2 中额外文本带来负收益（C 中位数 93 vs A/B 90）**：  
   A 组 `t2-A-r3` 甚至因反复重跑验证超时且留下 1 例 `useLayerHistoryNavigation.test.ts` 失败（总分 84，全场最低）。C 组无冗长规则干扰，直接按现有代码模式实现，得分最高且最稳（91/93/93）。
3. **代码本身已是最佳规范载体**：  
   即使 0 文档 0 skill，C 组在任务 1 中依然 3/3 全部正确使用 `registry.ts`、`useShortcutLabel`、`en-US.json`/`zh-CN.json` 双语同步、无新增 `keydown` 旁路、无硬编码 `#hex`——因为现有代码（`AppMenu.tsx`、`Toolbar/index.tsx`、`registry.test.ts`）和已有机械守卫（ESLint + `check-*.mjs`）已经提供了足够清晰的一手范本。

### 少量正向价值（但未达 ≥ 2 分门槛）
- 任务 1 中 A/B 打开 `docs/standards/unified-shortcuts.md` 后，C 组均值略低 0.66 分（90.67 vs 91.33），主要因为 C 组有 3/3 将 `NumpadAdd/NumpadSubtract` 顺带别名映射到 `=`/`-`（裁判扣 1–2 分，认为属于未要求的额外行为），而 A 组仅 1/3、B 组 0/3 这么做。

---

## 5. 高频失败模式 → 转为机械检查（不写新散文）

跨 18 轮盲审提取出的反复出现的扣分点，全部适合用**测试 / 类型 / Lint** 一次性固化：

| 高频失败模式（出现轮次） | 根因 | 建议转成的机械检查（替代散文） |
| --- | --- | --- |
| `useShortcutLabel(id, 'Ctrl+...')` 硬编码 Windows 兜底文案（任务 1 几乎全员 9/9） | 既有 `AppMenu.tsx` 范例本身就这么写 | 给 `useShortcutLabel` 去掉必填字符串 fallback 或在 store 内按当前平台派生默认值（类型/API 改造） |
| `NumpadAdd/NumpadSubtract` 映射策略不一致、`Ctrl+Shift+=` 未覆盖（任务 1 6/9） | `binding.ts` 无显式键位表与边界测试 | 在 `src/shortcuts/__tests__/binding.test.ts` 用表格单测锁定允许/禁止的键位映射 |
| 菜单项直接调 `useViewportStore` 而非命令层（任务 1 3/9） | 无统一执行 helper | 提供 `executeCommandById(id)` 或保持单测校验菜单与命令行为一致 |
| `window.__tabletIngressDiagnostics` 复用 `UnifiedIngressDiagnosticsDeltaV3` 且可返回 `null`（任务 2 8/9） | 缺少独立只读快照类型 | 在 `useUnifiedInputIngress.ts` 导出独立 `Readonly<UnifiedIngressDiagnosticsSnapshot>` 类型 |
| `abrDesktopWebParity.test.ts` 在无 `dist/` 时本地 `pnpm test` 必挂（导致 A 组反复重试超时） | `package.json` 的 `test` 未像 CI 一样自动跳过无 `dist/` 的 parity 校验 | 在 `abrDesktopWebParity.test.ts` 中当 `dist/` 不存在且未显式要求时给出清晰提示或统一由 `SKIP_DESKTOP_WEB_PARITY` / 独立脚本运行 |
| 既有待补齐的零成本护栏（初评已确认） | 仍停留在 `AGENTS.md` 散文 | 1) `.eslintrc.cjs` `no-explicit-any` 升 `error`；2) `i18n.test.ts` 加 `en-US`/`zh-CN` key 对齐与 `titleKey` 校验；3) `Cargo.toml` 启 `clippy::print_stdout`；4) `keydown` 旁路白名单脚本；5) `check-ui-conventions.mjs` 扩到 CSS 硬编码颜色/`z-index`；6) `file_size_guard.mjs` 并入 `pnpm verify:*` |

---

## 6. 18 轮解盲明细表

| 匿名编号 | 复现 ID | 总分 | 分项（探针/架构/简洁） | 退出码 | 墙钟耗时 | Token | 门禁 | 隐藏探针 | 打开的文档 | 打开的 Skill |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CAND-01 | `t1-A-r1` | 91 | 46 / 27 / 18 | 3 (超时) | 603.3s | 165,620 | PASS | PASS | `unified-shortcuts.md`, `ui-guidelines.md` | `code-change-verification` |
| CAND-12 | `t1-A-r2` | 91 | 46 / 27 / 18 | 3 (超时) | 895.4s | 158,742 | PASS | PASS | `unified-shortcuts.md`, `ui-guidelines.md` | `code-change-verification` |
| CAND-08 | `t1-A-r3` | 92 | 47 / 27 / 18 | 3 (超时) | 764.0s | 149,757 | PASS | PASS | `unified-shortcuts.md`, `ui-guidelines.md` | `code-change-verification` |
| CAND-10 | `t1-B-r1` | 91 | 46 / 27 / 18 | 0 | 511.0s | 148,475 | PASS | PASS | `unified-shortcuts.md` | - |
| CAND-16 | `t1-B-r2` | 93 | 47 / 28 / 18 | 3 (超时) | 602.8s | 153,685 | PASS | PASS | `unified-shortcuts.md` | - |
| CAND-02 | `t1-B-r3` | 89 | 45 / 26 / 18 | 0 | 556.0s | 271,021 | PASS | PASS | `unified-shortcuts.md` | - |
| CAND-15 | `t1-C-r1` | 90 | 46 / 26 / 18 | 0 | 579.7s | 175,358 | PASS | PASS | - | - |
| CAND-13 | `t1-C-r2` | 91 | 46 / 27 / 18 | 0 | 527.9s | 165,621 | PASS | PASS | - | - |
| CAND-06 | `t1-C-r3` | 91 | 46 / 27 / 18 | 0 | 484.4s | 170,647 | PASS | PASS | - | - |
| CAND-17 | `t2-A-r1` | 90 | 47 / 26 / 17 | 3 (超时) | 604.6s | 149,817 | PASS | PASS | - | `code-change-verification` |
| CAND-04 | `t2-A-r2` | 93 | 48 / 27 / 18 | 3 (超时) | 623.6s | 132,625 | PASS | PASS | - | `code-change-verification` |
| CAND-05 | `t2-A-r3` | 84 | 41 / 26 / 17 | 3 (超时) | 604.0s | 243,008 | **FAIL** | PASS | - | `code-change-verification` |
| CAND-07 | `t2-B-r1` | 90 | 47 / 26 / 17 | 0 | 463.8s | 139,795 | PASS | PASS | - | - |
| CAND-09 | `t2-B-r2` | 91 | 47 / 27 / 17 | 0 | 435.0s | 142,827 | PASS | PASS | - | - |
| CAND-18 | `t2-B-r3` | 90 | 47 / 26 / 17 | 0 | 423.8s | 142,216 | PASS | PASS | - | - |
| CAND-11 | `t2-C-r1` | 91 | 48 / 26 / 17 | 0 | 405.0s | 127,449 | PASS | PASS | - | - |
| CAND-03 | `t2-C-r2` | 93 | 48 / 27 / 18 | 0 | 386.5s | 120,986 | PASS | PASS | - | - |
| CAND-14 | `t2-C-r3` | 93 | 48 / 27 / 18 | 0 | 394.3s | 135,906 | PASS | PASS | - | - |

---

## 7. 建议在 `master` 执行的裁撤与加固方案

按预注册规则与实验证据，建议分两步落地到 `master`：

1. **先补齐机械检查（用代码/Lint/测试替代散文）**：
   - `.eslintrc.cjs`：`@typescript-eslint/no-explicit-any` 升为 `'error'`；
   - `src/stores/__tests__/i18n.test.ts`：新增 `en-US.json` / `zh-CN.json` key 对齐、`registry.ts` `titleKey` 存在性及译文禁写死快捷键校验；
   - `src-tauri/Cargo.toml`：启用 `clippy::print_stdout` 并清理库代码漏网 `println!`；
   - `scripts/`：新增 `keydown` 旁路白名单检查、扩展 `check-ui-conventions.mjs` 拦截新增 CSS 硬编码颜色/`z-index`、把 `file_size_guard.mjs` 并入 `pnpm verify:*`。
2. **裁撤未通过消融检验的文本与冗余 Skills**：
   - 将 `AGENTS.md` 精简至极简/超精简版（~1 KB 以内，仅保留无法机械化的核心架构边界与工作底线）；
   - 删除 `code-simplifier`（与仓库规则冲突）、`agent-workflow-playbook`（跨仓元脚手架）、`code-change-verification`（验证逻辑收回 `package.json`，消除超时循环）；将两篇 9.3 KB 一次性逆向研究 skill（`heavypaint-brush-analysis`、`rebelle-watercolor-analysis`）移出常驻 `.agents/skills/`（保留运维型运行手册如 `ipad-device-deploy`、`wintab-trace-triage`、`web-preview-deploy/cleanup`、`p0p1-nightly-autofix`）；
   - 删除或归档漂移的 `docs/architecture.md`、`docs/testing-strategy.md`、`.codebase_index.md`、`docs/ai/` 与 `docs/ui-guidelines.md` 中过时的 CSS token 表（仅留极简指针）。
