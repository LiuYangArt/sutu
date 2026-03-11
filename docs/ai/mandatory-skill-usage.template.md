# Mandatory Skill Usage Template

1. If code touches source/workflow/scripts, run code-change verification.
2. If issue concerns input trace mismatch, run input trace triage before patching.
3. If request is deploy/cleanup preview, use repository deploy/cleanup skill entrypoints.
4. Keep output contract fields consistent: status, summary, next_action, retry_command.
