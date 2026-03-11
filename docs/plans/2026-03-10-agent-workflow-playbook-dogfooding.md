# Dogfooding 记录 - Agent Workflow Playbook（2026-03-10）

## 1. 目标

验证本次新增的 workflow 能力是否可在当前仓库自举运行，包括：

1. 代码变更验证 skill 可输出结构化结果
2. playbook 审计 skill 可输出可读报告
3. 关键脚本语法无回归

## 2. 执行命令与结果

1. `node --check scripts/local-daily-priority.mjs`  
   结果：通过
2. `node --check scripts/issue-triage.mjs`  
   结果：通过
3. `node --check .agents/skills/code-change-verification/scripts/verify_code_change.mjs`  
   结果：通过
4. `node --check .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs`  
   结果：通过
5. `node --check .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs`  
   结果：通过
6. `node --check .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs`  
   结果：通过
7. `node .agents/skills/code-change-verification/scripts/verify_code_change.mjs --profile quick --paths "docs/plans/2026-03-10-agent-skills-workflow-optimization-plan.md" --json`  
   结果：返回 `status=skipped`（docs-only 预期）
8. `node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode audit-only --format json`  
   结果：返回 `status=success`，无 gap
9. `node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs --dry-run --json --branch feat/demo`  
   结果：返回结构化 JSON，`status=success`
10. `node "E:\Portable Apps\AppData\AGENTS\.agents\skills\task-workflow\scripts\task-contract.mjs" --action list --repo-root "<repo>"`  
   结果：返回结构化 JSON，`status=success`
11. `node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode scaffold --format markdown`  
   结果：成功生成 `docs/ai/*` 模板文件

## 3. 已确认行为

1. `task-wrap-up` 默认自动合并行为保持不变，本轮未改动该默认策略。
2. `issue-triage` 的 todo 同步开关改为变量可控（默认不再硬编码跳过）。
3. `local-daily-priority` 在 todo 文件缺失时会给出可见告警并回退到 open issues。
4. 新增受控 workflow：`.github/workflows/agent-maintenance.yml`（`workflow_dispatch`）。
5. `task-workflow` 已新增结构化合同入口 `task-contract.mjs`，且保留默认自动合并。
6. `agent-workflow-playbook` 已升级到 v1，支持 `audit-only` 与 `scaffold`。

## 4. 遗留与后续

1. `scripts/local-daily-priority.mjs` 在当前无完整 GitHub 上下文的本地环境下，整体验证可能受 `gh` 认证/超时影响；建议在已登录 `gh` 的环境再跑一次端到端。
2. 下一步建议先在一个外部仓库运行公共 skill：  
   `C:/Users/LiuYang/.codex/skills/agent-workflow-playbook`
