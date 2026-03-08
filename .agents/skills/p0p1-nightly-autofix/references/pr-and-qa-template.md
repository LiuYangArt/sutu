# PR And QA Template

Use this template for each auto-fix PR.

## PR Body Template

```md
## Root Cause

- Explain the concrete defect source and why it happened.

## Fix Strategy

- Describe the minimal fix and why scope is intentionally limited.

## Automated Checks

- [ ] Command: `<command>`
- Result: `<pass/fail>`
- Notes: `<short notes>`

## Manual Test Steps

1. Setup:
   - `<environment or branch requirement>`
2. Action:
   - `<step-by-step interaction>`
3. Expected:
   - `<expected visible/system behavior>`
4. Regression spot-check:
   - `<one nearby behavior that should still work>`

## Risk and Rollback

- Risk:
  - `<primary risk>`
- Rollback:
  - `git revert <commit>` or close PR if unmerged.
```

## QA Label Rules

- Test passed: add `qa-passed`
- Test failed: add `qa-failed` and keep `needs-manual-test`
- Keep severity label unchanged for traceability

## Reviewer Checklist

1. Reproduction path in issue matches current product behavior.
2. Manual test steps are executable without reading code.
3. Fix scope matches one issue only.
4. Risk section is specific, not generic.
