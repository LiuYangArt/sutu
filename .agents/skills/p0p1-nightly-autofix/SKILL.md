---
name: p0p1-nightly-autofix
description: Handles nightly P0/P1 bug-fix automation in GitHub repos. Use when you need to fetch open severe bug issues, produce one codex/ fix PR per issue, and hand off QA-ready testing steps without auto-merging.
---

# P0P1 Nightly Autofix

## Overview

This skill implements a stable nightly workflow for high-severity bug handling:
select issue -> reproduce -> minimal fix -> targeted verification -> one issue per PR -> QA handoff.
It is optimized for scheduled automations where merge must remain manual.

## When To Use

Use this skill when the request includes any of:

- Nightly/daily auto-fix workflow for GitHub issues
- Focus on high-severity bugs labeled by either `severity:P0/P1` or `priority:p0/p1`
- Requirement of one issue per PR for easier QA
- Requirement to avoid auto-merge and wait for manual testing

Do not use this skill for:

- Feature requests, refactors, or broad cleanup tasks
- Tasks that require bundling many issues into one PR
- Workflows that must auto-merge immediately after CI

## Preconditions

Before running the workflow, verify:

1. Repository has labels: `bug`, `needs-manual-test`, and at least one supported high-priority label scheme:
   - `severity:P0`, `severity:P1`, or
   - `priority:p0`, `priority:p1`.
2. You can run GitHub CLI with repository write permissions.
3. Default branch can be resolved at runtime via `gh repo view`.
4. Automation run has a bounded issue cap (recommended: `max 3`).

If any precondition fails, stop and report blockers in the summary.

## Robustness Guardrails

Run this skill with reliability-first behavior:

1. Idempotency:
   - Never create duplicate PRs for one issue in the same open state.
   - Before creating a branch, check existing open PRs by issue number and branch prefix.
2. Failure isolation:
   - One issue failure must not abort the whole run.
   - Continue with the next candidate and record exact blocker.
3. Bounded execution:
   - Respect per-run cap strictly (default max 3).
   - Prefer stable order: severity then issue age.
4. Non-destructive operations:
   - Do not auto-merge.
   - Do not close issues automatically.
5. Controlled communication:
   - Keep comments concise and only when action is needed.
   - Avoid duplicate comments with identical blocker content in one run.

## Workflow

### Step 1: Select Candidate Issues

1. Query open issues with label `bug` and high-priority labels:
   - `severity:P0` or `severity:P1`, or
   - `priority:p0` or `priority:p1`.
2. Exclude issues that already have open PRs linked to the same issue id or `codex/bug-<issue>` branch family.
3. Prioritize:
   - P0 before P1
   - Older issues first
4. Limit count to automation cap (recommended: 3 per run).

If no candidates remain, produce a short "no-op" inbox summary and exit.

### Step 2: Handle One Issue At A Time

Process issues serially; do not mix fixes in one branch.

1. Create branch `codex/bug-<issue-number>-<short-topic>`.
2. Resolve PR base branch from repository default branch (do not hardcode `main`/`master`).
3. Reproduce the issue first.
4. If reproduction fails:
   - Do not guess-fix.
   - Comment on the issue with missing context needed.
   - Mark it as `blocked` in summary.
5. Implement the minimal viable fix.
6. Run targeted checks (smallest set that proves fix safety):
   - file-level or module-level tests first
   - relevant typecheck/lint for changed scope
7. Commit with issue reference in message.
8. Push and create exactly one PR for this issue.
9. For transient GitHub failures (`gh pr create`, `gh label create`, `gh pr edit`), retry up to 3 times with short backoff before marking `failed`.

### Step 3: Build QA-Ready PR Body

Use the PR structure from [references/pr-and-qa-template.md](references/pr-and-qa-template.md).
Every PR must include:

1. `Root Cause`
2. `Fix Strategy`
3. `Automated Checks`
4. `Manual Test Steps`
5. `Risk and Rollback`

Also add labels:

- `needs-manual-test`
- original high-priority label (`severity:P0/P1` or `priority:p0/p1`)

Never auto-merge in this skill.

### Step 4: Final Run Summary

Return a concise table for inbox/reporting:

- Issue #
- Severity
- Status (`fixed`, `skipped`, `blocked`, `failed`)
- PR URL (if created)
- Next action for reviewer

## Command Guidance

Prefer GitHub CLI + local git commands:

- issue discovery: `gh issue list`, `gh issue view`
- PR operations: `gh pr create`, `gh pr edit`, `gh pr comment`
- git operations: `git checkout -b`, `git add`, `git commit`, `git push`

Keep commands non-destructive. Avoid history rewrite and force push unless explicitly requested.

## Failure Handling

1. If CI or checks fail after PR creation:
   - Leave PR open.
   - Add a short comment with failing check summary.
   - Record status `failed` in run summary.
2. If branch push or PR creation fails:
   - Capture error output.
   - Record status `failed` with blocker reason.
3. If API/rate-limit issues occur:
   - Retry once with backoff.
   - If still failing, stop run and report.

## Output Contract

For each run, output:

1. Candidate count and processed count.
2. Per-issue result row with status and link.
3. Blockers requiring human input.
4. Suggested first test order for next morning (P0 -> P1).

Recommended machine-readable fields:

- `status`: `success | partial | failed | no-op`
- `summary`: one-line run outcome
- `artifacts`: created PR URLs
- `next_action`: reviewer/tester next step
- `retry_command`: command to rerun the same scope
