#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const options = {
    mode: 'audit-only',
    format: 'markdown',
    repoRoot: process.cwd(),
    failOnGap: false,
    force: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mode') {
      options.mode = String(argv[index + 1] || '').trim() || options.mode;
      index += 1;
      continue;
    }
    if (arg === '--format') {
      options.format = String(argv[index + 1] || '').trim() || options.format;
      index += 1;
      continue;
    }
    if (arg === '--repo-root') {
      options.repoRoot = path.resolve(String(argv[index + 1] || '').trim() || process.cwd());
      index += 1;
      continue;
    }
    if (arg === '--fail-on-gap') {
      options.failOnGap = true;
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!['audit-only', 'scaffold'].includes(options.mode)) {
    throw new Error(`Unsupported mode: ${options.mode}`);
  }
  if (!['markdown', 'json'].includes(options.format)) {
    throw new Error(`Unsupported format: ${options.format}`);
  }
  return options;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage:',
      '  node .agents/skills/agent-workflow-playbook/scripts/audit_agent_workflow.mjs [options]',
      '',
      'Options:',
      '  --mode audit-only|scaffold',
      '  --format markdown|json',
      '  --repo-root <path>',
      '  --fail-on-gap',
      '  --force',
    ].join('\n'),
  );
}

function exists(repoRoot, relativePath) {
  return fs.existsSync(path.join(repoRoot, relativePath));
}

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
}

function writeFileIfNeeded(filePath, content, force) {
  if (!force && fs.existsSync(filePath)) {
    return { changed: false, reason: 'exists' };
  }
  ensureDir(filePath);
  fs.writeFileSync(filePath, content, 'utf8');
  return { changed: true, reason: force ? 'overwritten' : 'created' };
}

function buildAudit(repoRoot) {
  const gaps = [];
  const strengths = [];

  if (exists(repoRoot, 'AGENTS.md')) {
    strengths.push('Repository collaboration rules exist.');
  } else {
    gaps.push('Missing AGENTS.md collaboration entrypoint.');
  }

  if (exists(repoRoot, '.agents/skills')) {
    strengths.push('Repository-local skills are present.');
  } else {
    gaps.push('Missing repository-local skills directory.');
  }

  if (exists(repoRoot, '.github/workflows/ci.yml')) {
    strengths.push('CI workflow exists.');
  } else {
    gaps.push('Missing CI workflow.');
  }

  if (exists(repoRoot, '.github/workflows/agent-maintenance.yml')) {
    strengths.push('Controlled agent workflow exists.');
  } else {
    gaps.push('Missing controlled agent workflow entrypoint.');
  }

  if (exists(repoRoot, '.agents/skills/code-change-verification/SKILL.md')) {
    strengths.push('Code verification skill exists.');
  } else {
    gaps.push('Missing deterministic code verification skill.');
  }

  return {
    status: gaps.length === 0 ? 'success' : 'failed',
    summary:
      gaps.length === 0
        ? 'Repository already has the core AI workflow guardrails.'
        : `Repository has ${gaps.length} workflow gap(s) to close.`,
    strengths,
    gaps,
    next_action: gaps[0] || 'Maintain the current workflow and extend automation carefully.',
  };
}

function scaffoldTemplates(repoRoot, force) {
  const files = [
    {
      path: 'docs/ai/mandatory-skill-usage.template.md',
      content: [
        '# Mandatory Skill Usage Template',
        '',
        '1. If code touches source/workflow/scripts, run code-change verification.',
        '2. If issue concerns input trace mismatch, run input trace triage before patching.',
        '3. If request is deploy/cleanup preview, use repository deploy/cleanup skill entrypoints.',
        '4. Keep output contract fields consistent: status, summary, next_action, retry_command.',
      ].join('\n'),
    },
    {
      path: 'docs/ai/skill-output-contract.template.json',
      content: JSON.stringify(
        {
          status: 'success',
          summary: 'One-line result',
          artifacts: [],
          next_action: 'What to do next',
          retry_command: 'Exact rerun command',
        },
        null,
        2,
      ),
    },
    {
      path: 'docs/ai/agent-workflow-roadmap.md',
      content: [
        '# Agent Workflow Roadmap',
        '',
        '## P0',
        '- Add mandatory trigger rules in AGENTS.',
        '- Add deterministic code-change verification skill.',
        '',
        '## P1',
        '- Unify high-value skill output contracts.',
        '- Add controlled workflow_dispatch-based agent workflow.',
        '',
        '## P2',
        '- Expand to scheduled/auto workflows with strict permission boundaries.',
      ].join('\n'),
    },
  ];

  const created = [];
  const skipped = [];
  for (const item of files) {
    const fullPath = path.join(repoRoot, item.path);
    const writeResult = writeFileIfNeeded(fullPath, `${item.content}\n`, force);
    if (writeResult.changed) {
      created.push(item.path);
    } else {
      skipped.push(item.path);
    }
  }

  return {
    status: 'success',
    summary: `Scaffold finished: created=${created.length}, skipped=${skipped.length}.`,
    created,
    skipped,
    next_action:
      created.length > 0
        ? 'Review generated templates and adapt them to the repository.'
        : 'Run with --force to overwrite templates, or adapt existing files manually.',
  };
}

function renderMarkdown(result, mode) {
  const lines = [];
  lines.push(`# Agent Workflow ${mode === 'scaffold' ? 'Scaffold' : 'Audit'}`);
  lines.push('');
  lines.push(`- status: ${result.status}`);
  lines.push(`- summary: ${result.summary}`);
  lines.push(`- next_action: ${result.next_action}`);

  if (mode === 'audit-only') {
    lines.push('');
    lines.push('## Strengths');
    for (const item of result.strengths) {
      lines.push(`- ${item}`);
    }
    lines.push('');
    lines.push('## Gaps');
    if (result.gaps.length === 0) {
      lines.push('- none');
    } else {
      for (const item of result.gaps) {
        lines.push(`- ${item}`);
      }
    }
  }

  if (mode === 'scaffold') {
    lines.push('');
    lines.push('## Created');
    if ((result.created || []).length === 0) {
      lines.push('- none');
    } else {
      for (const item of result.created) {
        lines.push(`- ${item}`);
      }
    }
    lines.push('');
    lines.push('## Skipped');
    if ((result.skipped || []).length === 0) {
      lines.push('- none');
    } else {
      for (const item of result.skipped) {
        lines.push(`- ${item}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result =
    options.mode === 'scaffold' ? scaffoldTemplates(options.repoRoot, options.force) : buildAudit(options.repoRoot);

  if (options.format === 'json') {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(renderMarkdown(result, options.mode));
  }

  if (options.mode === 'audit-only' && options.failOnGap && result.gaps.length > 0) {
    process.exit(1);
  }
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[agent-workflow-playbook] fatal: ${message}\n`);
  process.exit(1);
}
