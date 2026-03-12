#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import path from "node:path";
import { existsSync } from "node:fs";

let JSON_MODE = false;

function logStep(message) {
  if (JSON_MODE) return;
  console.log(`[web-preview-deploy] ${message}`);
}

function fail(message) {
  if (JSON_MODE) {
    console.log(
      JSON.stringify(
        {
          status: "failed",
          summary: message,
          artifacts: [],
          next_action: "Fix input or environment and rerun.",
          retry_command: "",
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  console.error(`[web-preview-deploy] ERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    projectName: "sutu-web-mvp",
    branch: "",
    repoRoot: "",
    dryRun: false,
    json: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--project-name") {
      options.projectName = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg === "--branch") {
      options.branch = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    if (arg === "--repo-root") {
      options.repoRoot = argv[index + 1] ?? "";
      index += 1;
      continue;
    }
    fail(`Unknown argument: ${arg}`);
  }

  if (!options.projectName.trim()) {
    fail("--project-name cannot be empty.");
  }

  return options;
}

function resolveRepoRoot(inputPath) {
  if (inputPath && inputPath.trim()) {
    return path.resolve(inputPath);
  }

  let candidate = process.cwd();
  for (;;) {
    const devBat = path.join(candidate, "dev", "dev.bat");
    const devSh = path.join(candidate, "dev", "dev.sh");
    if (existsSync(devBat) || existsSync(devSh)) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      break;
    }
    candidate = parent;
  }

  fail("Cannot locate repository root containing dev/dev.bat or dev/dev.sh.");
}

function resolveBranch(explicitBranch, repoRoot) {
  if (explicitBranch && explicitBranch.trim()) {
    return explicitBranch.trim();
  }

  const result = spawnSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    fail("Failed to resolve current git branch.");
  }

  const branch = (result.stdout ?? "").trim();
  if (!branch || branch === "HEAD") {
    fail("Current branch is detached or empty. Pass --branch explicitly.");
  }

  return branch;
}

function buildDeployCommand(repoRoot) {
  if (process.platform === "win32") {
    const devPs1 = path.join(repoRoot, "dev", "dev.ps1");
    if (!existsSync(devPs1)) {
      fail("Missing deploy entrypoint: dev/dev.ps1");
    }
    return {
      command: "powershell",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ".\\dev\\dev.ps1"],
      label: "powershell -NoProfile -ExecutionPolicy Bypass -File .\\dev\\dev.ps1",
    };
  }

  const devSh = path.join(repoRoot, "dev", "dev.sh");
  if (!existsSync(devSh)) {
    fail("Missing deploy entrypoint: dev/dev.sh");
  }

  return {
    command: "bash",
    args: ["-lc"],
    label: "bash -lc ./dev/dev.sh",
  };
}

function shouldDeployProduction(branch) {
  const normalized = (branch ?? "").trim().toLowerCase();
  return normalized === "main" || normalized === "master";
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  JSON_MODE = options.json;
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const resolvedBranch = resolveBranch(options.branch, repoRoot);
  const deployProduction = shouldDeployProduction(resolvedBranch);
  const deploy = buildDeployCommand(repoRoot);
  const deployCommand = deployProduction ? "deploy-web-production" : "deploy-web";

  logStep(`Repo root: ${repoRoot}`);
  logStep(`Project: ${options.projectName}`);
  logStep(`Branch: ${resolvedBranch}`);
  logStep(`Mode: ${deployProduction ? "production" : "preview"}`);
  logStep(`Platform: ${process.platform}`);

  const env = {
    ...process.env,
    CF_PAGES_PROJECT: options.projectName,
  };
  if (!deployProduction) {
    env.CF_PAGES_BRANCH = resolvedBranch;
  }
  const retryCommand = `node .agents/skills/web-preview-deploy/scripts/deploy_web_preview.mjs --project-name ${options.projectName} --branch ${resolvedBranch}`;

  if (options.dryRun) {
    const payload = {
      status: "success",
      summary: `Dry run prepared for ${deployProduction ? "production" : "preview"} deploy.`,
      artifacts: [],
      next_action: "Run the same command without --dry-run.",
      retry_command: `${retryCommand} --dry-run`,
    };
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    logStep("Dry run enabled. Command preview:");
    console.log(`  CF_PAGES_PROJECT=${env.CF_PAGES_PROJECT}`);
    console.log(`  CF_PAGES_BRANCH=${env.CF_PAGES_BRANCH || "<not set>"}`);
    console.log(
      `  ${process.platform === "win32" ? deploy.label + " " + deployCommand : `${deploy.label} ./dev/dev.sh ${deployCommand}`}`,
    );
    return;
  }

  const commandArgs =
    process.platform === "win32"
      ? [...deploy.args, deployCommand]
      : [...deploy.args, `./dev/dev.sh ${deployCommand}`];

  const result = spawnSync(deploy.command, commandArgs, {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    encoding: "utf8",
  });

  if (result.status !== 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            status: "failed",
            summary: "Deployment command failed.",
            artifacts: [],
            next_action:
              "Inspect deploy output. If Cloudflare shows a production deployment stuck in queued state, delete it and rerun the retry command.",
            retry_command: retryCommand,
          },
          null,
          2,
        ),
      );
    }
    process.exit(result.status ?? 1);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          status: "success",
          summary: `Deployment command completed for ${deployProduction ? "production" : "preview"} mode.`,
          artifacts: deployProduction ? [`https://${options.projectName}.pages.dev`] : [],
          next_action: deployProduction
            ? "Open the production URL and confirm it serves the new bundle, not just HTTP 200."
            : "Open the preview URL from deploy output or Cloudflare dashboard and verify the page.",
          retry_command: retryCommand,
        },
        null,
        2,
      ),
    );
    return;
  }

  logStep("Deployment command completed.");
}

main();
