#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let JSON_MODE = false;

function logStep(message) {
  if (JSON_MODE) return;
  console.log(`[web-preview-cleanup] ${message}`);
}

function warnStep(message) {
  if (JSON_MODE) return;
  console.warn(`[web-preview-cleanup] WARN: ${message}`);
}

function fail(message) {
  if (JSON_MODE) {
    console.log(
      JSON.stringify(
        {
          status: "failed",
          summary: message,
          artifacts: [],
          next_action: "Fix credentials or command arguments and retry.",
          retry_command: "",
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  console.error(`[web-preview-cleanup] ERROR: ${message}`);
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
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage:",
          "  node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs [options]",
          "",
          "Options:",
          "  --project-name <name>   Cloudflare Pages project name (default: sutu-web-mvp)",
          "  --branch <name>         Branch to clean (default: current git branch)",
          "  --repo-root <path>      Repo root path (default: auto-detect)",
          "  --dry-run               Print planned deletions only",
          "  --json                  Print machine-readable output",
        ].join("\n")
      );
      process.exit(0);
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
    const hasDevBat = fs.existsSync(path.join(candidate, "dev", "dev.bat"));
    const hasDevSh = fs.existsSync(path.join(candidate, "dev", "dev.sh"));
    if (hasDevBat || hasDevSh) {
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

function runCommand(command, args, options = {}) {
  let result;
  if (process.platform === "win32") {
    const commandLine = [command, ...args].map(quoteCmdArg).join(" ");
    result = spawnSync("cmd.exe", ["/d", "/s", "/c", commandLine], {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
    });
  } else {
    result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
    });
  }

  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";

  if (result.error) {
    return {
      ok: false,
      code: result.status ?? 1,
      stdout,
      stderr: `${stderr}${stderr ? "\n" : ""}${String(result.error.message)}`,
    };
  }

  return {
    ok: result.status === 0,
    code: result.status ?? 1,
    stdout,
    stderr,
  };
}

function quoteCmdArg(value) {
  if (value.length === 0) return "\"\"";
  if (!/[\s"&|<>^]/.test(value)) return value;
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function runGit(args, repoRoot) {
  const result = runCommand("git", args, { cwd: repoRoot });
  if (!result.ok) {
    fail(`Git command failed: git ${args.join(" ")}\n${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function resolveBranch(explicitBranch, repoRoot) {
  if (explicitBranch && explicitBranch.trim()) {
    return explicitBranch.trim();
  }

  const branch = runGit(["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
  if (!branch || branch === "HEAD") {
    fail("Current branch is detached or empty. Pass --branch explicitly.");
  }
  return branch;
}

function runWrangler(args, options = {}) {
  const result = runCommand("wrangler", args, options);
  if (!result.ok && !options.allowFailure) {
    fail(`Wrangler command failed: wrangler ${args.join(" ")}\n${result.stderr || result.stdout}`);
  }
  return result;
}

function safeJsonParse(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    fail(`Failed to parse ${label} JSON output.`);
  }
}

function normalizeDeployment(item) {
  return {
    id: item.id ?? item.Id ?? "",
    branch: item.branch ?? item.Branch ?? "",
    url: item.url ?? item.Deployment ?? item.deployment_url ?? "",
  };
}

function listPreviewDeployments(projectName, repoRoot) {
  const result = runWrangler(
    ["pages", "deployment", "list", "--project-name", projectName, "--environment", "preview", "--json"],
    { cwd: repoRoot }
  );
  const raw = safeJsonParse(result.stdout, "deployment list");
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return items.map(normalizeDeployment);
}

function isAliasedDeleteError(commandResult) {
  const output = `${commandResult.stdout}\n${commandResult.stderr}`;
  return /aliased deployment/i.test(output) || /8000035/.test(output);
}

function resolveWranglerOAuthToken(repoRoot) {
  const envToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (envToken) return envToken;

  const authTokenResult = runWrangler(["auth", "token", "--json"], {
    cwd: repoRoot,
    allowFailure: true,
  });
  if (authTokenResult.ok && authTokenResult.stdout.trim()) {
    try {
      const authToken = JSON.parse(authTokenResult.stdout)?.token;
      if (typeof authToken === "string" && authToken.trim()) {
        return authToken.trim();
      }
    } catch {
      // Ignore parse errors and continue with file-based fallbacks.
    }
  }

  const candidates = [];
  if (process.platform === "win32") {
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, "xdg.config", ".wrangler", "config", "default.toml"));
    }
    if (process.env.USERPROFILE) {
      candidates.push(path.join(process.env.USERPROFILE, ".wrangler", "config", "default.toml"));
    }
  }

  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  candidates.push(path.join(xdgConfigHome, ".wrangler", "config", "default.toml"));
  candidates.push(path.join(os.homedir(), ".wrangler", "config", "default.toml"));
  candidates.push(path.join(os.homedir(), "Library", "Preferences", ".wrangler", "config", "default.toml"));

  for (const configPath of candidates) {
    if (!configPath || !fs.existsSync(configPath)) continue;
    const content = fs.readFileSync(configPath, "utf8");
    const tokenMatch = content.match(/^oauth_token\s*=\s*"([^"]+)"/m);
    if (tokenMatch?.[1]) return tokenMatch[1];
  }

  return "";
}

async function deleteAliasedDeploymentViaApi(params) {
  const endpoint = new URL(
    `https://api.cloudflare.com/client/v4/accounts/${params.accountId}/pages/projects/${params.projectName}/deployments/${params.deploymentId}/`
  );
  endpoint.searchParams.set("force", "true");

  const response = await fetch(endpoint.toString(), {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${params.apiToken}`,
      "Content-Type": "application/json",
    },
  });

  const responseText = await response.text();
  const payload = responseText ? safeJsonParse(responseText, "Cloudflare delete response") : null;

  if (!response.ok || !payload?.success) {
    const errors = Array.isArray(payload?.errors) ? payload.errors : [];
    const notFound = errors.some((errorItem) => Number(errorItem?.code) === 8000009);
    if (notFound) {
      return { ok: true, alreadyMissing: true };
    }

    const message = errors.length > 0 ? JSON.stringify(errors) : response.statusText;
    return { ok: false, message };
  }

  return { ok: true, alreadyMissing: false };
}

function getWhoAmI(repoRoot) {
  const result = runWrangler(["whoami", "--json"], { cwd: repoRoot });
  const payload = safeJsonParse(result.stdout, "wrangler whoami");
  const accountId = payload?.accounts?.[0]?.id ?? "";
  if (!accountId) {
    fail("Failed to resolve Cloudflare account id from wrangler whoami.");
  }
  return {
    accountId,
    authType: payload?.authType ?? "unknown",
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  JSON_MODE = options.json;
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const branch = resolveBranch(options.branch, repoRoot);
  const whoami = getWhoAmI(repoRoot);
  const retryCommand = `node .agents/skills/web-preview-cleanup/scripts/cleanup_web_preview.mjs --project-name ${options.projectName} --branch ${branch}`;

  logStep(`Repo root: ${repoRoot}`);
  logStep(`Project: ${options.projectName}`);
  logStep(`Branch: ${branch}`);
  logStep(`Auth: ${whoami.authType}`);

  const allPreviewDeployments = listPreviewDeployments(options.projectName, repoRoot);
  const targets = allPreviewDeployments.filter((item) => item.branch === branch && item.id);

  if (targets.length === 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            status: "success",
            summary: `No preview deployments found for branch '${branch}'.`,
            artifacts: [],
            next_action: "No cleanup action required.",
            retry_command: retryCommand,
          },
          null,
          2,
        ),
      );
      return;
    }
    logStep(`No preview deployments found for branch '${branch}'.`);
    return;
  }

  logStep(`Found ${targets.length} preview deployment(s) to clean.`);
  for (const target of targets) {
    logStep(`  - ${target.id} (${target.url || "no-url"})`);
  }

  if (options.dryRun) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            status: "success",
            summary: `Dry run completed for ${targets.length} deployment(s).`,
            artifacts: targets.map((item) => item.id),
            next_action: "Run the same command without --dry-run to execute deletion.",
            retry_command: `${retryCommand} --dry-run`,
          },
          null,
          2,
        ),
      );
      return;
    }
    logStep("Dry run enabled. No deployment was deleted.");
    return;
  }

  let apiToken = "";
  let failureCount = 0;

  for (const target of targets) {
    const deleteResult = runWrangler(
      ["pages", "deployment", "delete", target.id, "--project-name", options.projectName, "--force"],
      { cwd: repoRoot, allowFailure: true }
    );

    if (deleteResult.ok) {
      logStep(`Deleted via wrangler: ${target.id}`);
      continue;
    }

    if (!isAliasedDeleteError(deleteResult)) {
      failureCount += 1;
      warnStep(`Failed to delete ${target.id} via wrangler.`);
      warnStep(deleteResult.stderr || deleteResult.stdout);
      continue;
    }

    if (!apiToken) {
      apiToken = resolveWranglerOAuthToken(repoRoot);
      if (!apiToken) {
        failureCount += 1;
        warnStep(`Aliased deployment detected for ${target.id}, but API token is unavailable.`);
        warnStep("Set CLOUDFLARE_API_TOKEN or run wrangler login again.");
        continue;
      }
    }

    const apiResult = await deleteAliasedDeploymentViaApi({
      accountId: whoami.accountId,
      projectName: options.projectName,
      deploymentId: target.id,
      apiToken,
    });

    if (apiResult.ok) {
      if (apiResult.alreadyMissing) {
        logStep(`Already missing (treated as deleted): ${target.id}`);
      } else {
        logStep(`Deleted via API force=true: ${target.id}`);
      }
      continue;
    }

    failureCount += 1;
    warnStep(`Failed API force delete for ${target.id}: ${apiResult.message}`);
  }

  const remaining = listPreviewDeployments(options.projectName, repoRoot).filter(
    (item) => item.branch === branch && item.id
  );
  if (remaining.length > 0) {
    warnStep(`Remaining preview deployment(s) for '${branch}':`);
    for (const item of remaining) {
      warnStep(`  - ${item.id} (${item.url || "no-url"})`);
    }
  } else {
    logStep(`Branch '${branch}' preview deployments cleaned.`);
  }

  if (failureCount > 0 || remaining.length > 0) {
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            status: "partial",
            summary: `Cleanup completed with failures=${failureCount}, remaining=${remaining.length}.`,
            artifacts: remaining.map((item) => ({ id: item.id, url: item.url })),
            next_action: "Inspect warnings, verify token/auth, then rerun cleanup.",
            retry_command: retryCommand,
          },
          null,
          2,
        ),
      );
    }
    process.exit(1);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          status: "success",
          summary: `Branch '${branch}' preview deployments cleaned.`,
          artifacts: targets.map((item) => item.id),
          next_action: "Optional: verify Cloudflare Pages dashboard has no stale preview links.",
          retry_command: retryCommand,
        },
        null,
        2,
      ),
    );
  }
}

await main();
