---
name: agent-workflow-playbook
description: Audit and scaffold AI-native engineering workflow based on the OpenAI skills engineering pattern. Use for cross-repo workflow upgrades.
---

# Agent Workflow Playbook

## Overview

This skill turns the OpenAI skills engineering practice into a reusable playbook:

1. Audit current repository maturity
2. Detect workflow drift and missing guardrails
3. Produce an actionable phased plan

Default mode is `audit-only`. v1 also supports `scaffold`.

## When To Use

Use this skill when:

- You want to optimize AI collaboration workflow in a repository
- You need to standardize AGENTS rules + skills + scripts + CI
- You are onboarding a new project to AI-native maintenance

## Entry Point

```bash
node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode audit-only --format markdown
```

Optional:

```bash
node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode audit-only --format json --fail-on-gap
node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode scaffold --format markdown
node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs --mode scaffold --force --format json
```

## Output

- `status`: `success | failed`
- `summary`: one-line maturity result
- `gaps`: list of missing guardrails
- `next_action`: most important next step

For `scaffold` mode:

- `created`: generated template files
- `skipped`: files already existing (or untouched without `--force`)

## Notes

- This skill is repository-agnostic by design.
- Keep repo-specific commands in adapters or environment variables.
- Prefer phased rollout: `audit-only -> scaffold -> apply`.
