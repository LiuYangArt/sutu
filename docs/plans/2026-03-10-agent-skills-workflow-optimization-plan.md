# 实施计划 - Agent/Skill 工作流优化（含公共 Skill 策略）

## 0. 结论先行

- 这次优化应当执行，目标是把当前“可用”的 AI 协作流升级为“可复用、可审计、低漂移”的稳定工作流。
- `task-workflow` 的默认自动合并行为保持不变，不做改动；该行为符合当前单人开发流程。
- OpenAI 这篇工程实践值得沉淀成一个公共 Skill，用于批量优化你其他项目；但应以“方法论编排器（playbook）”形态实现，而不是绑定某个仓库命令。

---

## 1. 背景与问题

当前仓库已经具备较好的 AI 工作流基础（repo 内 skills、issue triage、CI 分层、release notes 生成），但仍存在以下可优化点：

1. 触发规则分散在文档与经验里，缺少统一“强制触发/禁止触发”门槛。
2. 某些默认路径存在漂移风险（例如 todo markdown 路径与实际仓库状态可能不一致）。
3. 高价值 skill 的输出格式尚未完全统一，难以被自动化链路稳定消费。
4. CI 侧缺少受控的 Agent workflow 入口（先手动触发、后扩展自动触发）。
5. 公共 skill（尤其 `task-workflow`）虽然可用，但跨仓库复用时仍有“行为不一致、可机读性不足”的问题。

---

## 2. 目标与范围

## 2.1 本期目标

在不打断当前开发节奏的前提下，完成一套可落地的 AI-native 工作流升级：

1. 规则统一：把关键触发条件写入仓库规则入口（AGENTS）。
2. 验证统一：新增 `code-change-verification` skill，封装统一验证栈。
3. 路径收敛：修复任务/triage 默认路径漂移。
4. 契约统一：为高价值 skill 增加统一输出契约。
5. CI 受控入口：新增手动触发的 Agent workflow。
6. 公共化：设计并规划一个“OpenAI 工程实践落地”公共 skill，用于其它项目复制。

## 2.2 明确不做

1. 不改变 `task-wrap-up` 的默认自动合并行为。
2. 不做全量公共 skill 一次性重写，采用“高频优先、分批迭代”。
3. 不引入与当前 repo 无关的重型平台迁移（例如替换整套 CI 平台）。

---

## 3. 设计原则

1. **机械动作脚本化**：脚本负责确定性执行，模型负责上下文判断。
2. **触发后必过**：条件触发的验证一旦命中，必须通过后才允许进入后续步骤。
3. **本地先稳再上 CI**：先保证本地可重复，再接入自动化 workflow。
4. **输出可机读**：关键 skill 输出必须有稳定字段，支持后续自动消费。
5. **兼容单人开发节奏**：默认自动合并保留，避免引入不必要的人为阻塞。

---

## 4. Implementation Plan（分阶段）

## 阶段 A：规则与验证入口收口（P0）

### 目标

先统一“什么时候必须做什么”，避免规则散落导致执行偏差。

### 关键动作

1. 在 `AGENTS.md` 增加 `Mandatory skill usage` 区块（if/then 触发规则 + 例外条件）。
2. 新建 repo 内 `code-change-verification` skill：
   - 输入：变更范围/风险标签
   - 执行：测试、类型检查、构建（可按路径或标签降级）
   - 输出：统一结果对象（`status`, `checks`, `failed_checks`, `next_action`）
3. 将该 skill 与现有 PR 模板验证项对齐，减少“口头通过”。

### 验收标准

1. 新增/修改代码时，能根据触发规则自动选择验证路径。
2. 验证结果可以被人类和脚本一致理解。
3. 不增加日常提交流程的显著等待时间。

---

## 阶段 B：任务流默认路径修复（P0）

### 目标

消除“默认路径失真”导致的任务排序和 triage 不稳定。

### 关键动作

1. 对 `scripts/local-daily-priority.mjs` 与 `scripts/issue-triage.mjs` 的 todo 文件默认路径做一致化处理：
   - 若路径不存在，进入明确 fallback，并输出可见告警；
   - 避免静默回退造成误判。
2. 对 issue-triage workflow 的相关环境变量策略做对齐，避免“脚本希望同步、workflow 强制跳过”的不透明状态。
3. 在文档中明确“主路径 + fallback 路径 + 触发条件”。

### 验收标准

1. 本地与 CI 的任务优先级来源一致。
2. 缺失 markdown 源时会输出明确提示，不再静默退化。
3. 排期结果具备可追溯来源信息。

---

## 阶段 C：高价值 Skill 输出契约统一（P1）

### 目标

让 skill 结果从“文本建议”升级为“可编排结果”。

### 覆盖对象（首批）

1. `p0p1-nightly-autofix`
2. `web-preview-deploy`
3. `web-preview-cleanup`
4. `wintab-trace-triage`

### 关键动作

1. 统一输出字段（建议）：
   - `status`: `success | partial | failed | blocked`
   - `summary`: 一句话结果
   - `artifacts`: URL/文件路径
   - `next_action`: 下一步动作
   - `retry_command`: 可直接重试命令（如适用）
2. 对每个 skill 增加失败分类与最短恢复路径。
3. 保持现有命令入口不变，避免迁移成本。

### 验收标准

1. 同类 skill 结果格式一致。
2. 自动化系统可根据 `status` 分流。
3. 出错时能给出一条可执行的恢复命令。

---

## 阶段 D：CI 受控 Agent Workflow（P1）

### 目标

为 AI 自动化引入“安全、可观察、可回滚”的 CI 入口。

### 关键动作

1. 新增 workflow（先 `workflow_dispatch`）：
   - 限定触发权限；
   - 限定可执行命令范围；
   - 记录产物和日志。
2. 默认只做“建议/报告型”动作，写操作逐步放开。
3. 补充失败回滚与幂等说明（重复触发不产生脏状态）。

### 验收标准

1. workflow 可稳定手动触发并产出结果。
2. 不因公开输入直接执行高风险写操作。
3. 每次运行可追溯输入、执行路径和输出。

---

## 阶段 E：公共 Skill 化（OpenAI Blog Playbook）（P1）

### 目标

将 OpenAI blog 的工程实践抽象成一个可跨项目复用的公共 skill，用于批量提升其它仓库的 AI 工作流质量。

### 结论

值得做，且优先级为 **P1（紧跟本仓落地后）**。

### Skill 定位（建议）

名称建议：`agent-workflow-playbook`

能力边界：

1. 输入：仓库现状（rules/skills/scripts/CI）
2. 输出：
   - 差距评估（成熟度与风险）
   - 分阶段改造清单（P0/P1/P2）
   - 最小变更 patch 建议
   - 验收 checklist
3. 可选模式：
   - `audit-only`（只评估）
   - `scaffold`（生成模板文件）
   - `apply`（在当前仓库落地最小改动）

### 关键动作

1. 新建公共 skill 文档与模板（规则模板、输出契约模板、workflow 模板）。
2. 先在当前项目做一次 dogfooding（自举验证）。
3. 抽离仓库特有命令为变量，保持跨仓通用性。

### 验收标准

1. 可在任意 TS/Rust 或前端仓库上运行 `audit-only` 并得到可执行计划。
2. 至少一个外部项目复用后，无需改动核心 skill 主体。
3. 输出结构稳定，可被后续自动化读取。

---

## 5. Task List（可执行清单）

1. 在 `AGENTS.md` 增加 `Mandatory skill usage` 规则块与示例。
2. 新增 `.agents/skills/code-change-verification/SKILL.md` 与脚本入口。
3. 对齐 `local-daily-priority` 与 `issue-triage` 的 todo 路径策略和告警输出。
4. 为首批高价值 skill 补统一输出契约（status/summary/next_action/retry_command）。
5. 新增受控 `workflow_dispatch` Agent workflow（默认建议模式）。
6. 设计并创建公共 skill：`agent-workflow-playbook`（先 audit-only）。
7. 在本仓完成一次 dogfooding 验证并记录结果。

---

## 6. 风险与应对

1. **风险：规则过严导致开发体验下降**  
   应对：先 P0 必选、P1 建议；逐步收紧，不一次性全开硬门。

2. **风险：公共 skill 过度绑定单仓习惯**  
   应对：命令与路径参数化，仓库特有逻辑放 adapter 层。

3. **风险：CI Agent 权限扩大带来误操作**  
   应对：先 `workflow_dispatch` + 只读建议模式，再逐步开放写操作。

4. **风险：输出契约升级引发已有流程不兼容**  
   应对：保留文本输出，新增结构化字段，过渡期双轨运行。

---

## 7. 里程碑与时间盒（建议）

1. `M1`（0.5 天）：阶段 A 规则与验证入口完成
2. `M2`（0.5 天）：阶段 B 默认路径修复完成
3. `M3`（1 天）：阶段 C 高价值 skill 契约统一完成
4. `M4`（0.5 天）：阶段 D 受控 Agent workflow 上线（手动触发）
5. `M5`（1 天）：阶段 E 公共 skill v0（audit-only）完成并在 1 个外部项目验证

---

## 8. 验收清单（Definition of Done）

1. 规则入口：`AGENTS.md` 存在可执行的 mandatory trigger 规则。
2. 验证入口：`code-change-verification` skill 可独立运行并输出结构化结果。
3. 路径一致：task/triage 在本地与 CI 结果来源一致且可追踪。
4. 契约一致：首批高价值 skill 均输出统一状态字段。
5. CI 入口：受控 Agent workflow 可手动触发并可追溯。
6. 公共复用：`agent-workflow-playbook` 在至少一个其它项目可运行。
7. 约束保持：`task-wrap-up` 默认自动合并行为未被修改。

---

## 9. Thought（关键判断依据）

1. OpenAI 文章的高价值不在“多写 skill”，而在“规则、脚本、CI、评审分层”形成闭环。
2. 你当前仓库已经有较强基础，应该走“补齐短板 + 统一契约”，而不是推倒重建。
3. 单人开发场景下，默认自动合并是效率特性，不应机械照搬团队审查流程。
4. 公共 skill 的价值在于复制方法论，前提是严格参数化，避免被单仓细节绑死。

---

## 10. 参考

- OpenAI Developers Blog: Using skills in the Agents SDK to accelerate OSS maintenance  
  https://developers.openai.com/blog/skills-agents-sdk

---

## 11. 执行进度（2026-03-10）

- [x] 阶段 A：`AGENTS.md` 已新增 Mandatory Skill Usage 规则；`code-change-verification` 已落地。
- [x] 阶段 B：`local-daily-priority` 与 `issue-triage` 已修复默认路径漂移并补告警。
- [x] 阶段 C：高价值 skills 已补统一输出契约；deploy/cleanup 脚本支持 `--json`。
- [x] 阶段 D：已新增受控 workflow `agent-maintenance.yml`（`workflow_dispatch`）。
- [x] 阶段 E：`agent-workflow-playbook` 已升级为 v1，支持 `audit-only + scaffold`，并已同步到公共 skill 目录。
- [x] `task-workflow` 深化优化：保留默认自动合并，同时修复 PR 验证文案真实性并新增 JSON 合同入口。
