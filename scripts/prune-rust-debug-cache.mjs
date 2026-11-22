#!/usr/bin/env node

// Caps the size of src-tauri/target/debug.
// Stale artifacts pile up in deps/ (old dependency versions) and incremental/ (old
// sessions), and cargo never removes them. When the directory grows past the limit we
// remove it entirely; with sccache configured, dependency crates come back from its
// cache, so the next build costs far less than a true cold build.

import { readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_LIMIT_GB = 8;
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cachePath = join(projectRoot, 'src-tauri', 'target', 'debug');
const force = process.argv.includes('--force');
const configuredLimit = Number.parseFloat(
  process.env.SUTU_RUST_DEBUG_CACHE_LIMIT_GB ?? String(DEFAULT_LIMIT_GB)
);

if (!Number.isFinite(configuredLimit) || configuredLimit <= 0) {
  throw new Error('SUTU_RUST_DEBUG_CACHE_LIMIT_GB must be a positive number.');
}

async function directorySize(path) {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }

  let total = 0;
  for (const entry of entries) {
    const entryPath = join(path, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(entryPath);
    } else if (entry.isFile()) {
      total += (await stat(entryPath)).size;
    }
  }
  return total;
}

const bytes = await directorySize(cachePath);
const sizeGb = bytes / 1024 ** 3;
const shouldClean = force || sizeGb > configuredLimit;

if (!shouldClean) {
  console.log(
    `[rust-cache] target/debug is ${sizeGb.toFixed(1)} GB; limit is ${configuredLimit} GB.`
  );
  process.exit(0);
}

try {
  await rm(cachePath, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 250,
  });
} catch (error) {
  throw new Error(
    `Failed to remove ${cachePath}; close any running Sutu dev build that locks it.`,
    { cause: error }
  );
}

console.log(`[rust-cache] Removed ${sizeGb.toFixed(1)} GB from src-tauri/target/debug.`);
