#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import path from "node:path";
import { existsSync } from "node:fs";

function logStep(message) {
  console.log(`[web-preview-deploy] ${message}`);
}

function fail(message) {
  console.error(`[web-preview-deploy] ERROR: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    projectName: "sutu-web-mvp",
    branch: "",
    repoRoot: "",
    dryRun: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      options.dryRun = true;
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
    return {
      command: "cmd",
      args: ["/c", "dev\\dev.bat deploy-web"],
      label: "cmd /c dev\\dev.bat deploy-web",
    };
  }

  const devSh = path.join(repoRoot, "dev", "dev.sh");
  if (!existsSync(devSh)) {
    fail("Missing deploy entrypoint: dev/dev.sh");
  }

  return {
    command: "bash",
    args: ["-lc", "./dev/dev.sh deploy-web"],
    label: "bash -lc ./dev/dev.sh deploy-web",
  };
}

function shouldDeployProduction(branch) {
  const normalized = (branch ?? "").trim().toLowerCase();
  return normalized === "main" || normalized === "master";
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const resolvedBranch = resolveBranch(options.branch, repoRoot);
  const deployProduction = shouldDeployProduction(resolvedBranch);
  const branch = deployProduction ? "" : resolvedBranch;
  const deploy = buildDeployCommand(repoRoot);

  logStep(`Repo root: ${repoRoot}`);
  logStep(`Project: ${options.projectName}`);
  logStep(`Branch: ${resolvedBranch}`);
  logStep(`Mode: ${deployProduction ? "production" : "preview"}`);
  logStep(`Platform: ${process.platform}`);

  const env = {
    ...process.env,
    CF_PAGES_PROJECT: options.projectName,
    CF_PAGES_BRANCH: branch,
  };

  if (options.dryRun) {
    logStep("Dry run enabled. Command preview:");
    console.log(`  CF_PAGES_PROJECT=${env.CF_PAGES_PROJECT}`);
    console.log(`  CF_PAGES_BRANCH=${env.CF_PAGES_BRANCH || "<empty -> production>"}`);
    console.log(`  ${deploy.label}`);
    return;
  }

  const result = spawnSync(deploy.command, deploy.args, {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    encoding: "utf8",
  });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  logStep("Deployment command completed.");
}

main();
