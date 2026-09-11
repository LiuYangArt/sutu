#!/usr/bin/env node

import { readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_LIMIT_GB = 20;
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cachePath = join(projectRoot, 'src-tauri', 'target', 'debug', 'incremental');
const force = process.argv.includes('--force');
const configuredLimit = Number.parseFloat(
  process.env.SUTU_RUST_INCREMENTAL_CACHE_LIMIT_GB ?? String(DEFAULT_LIMIT_GB)
);

if (!Number.isFinite(configuredLimit) || configuredLimit <= 0) {
  throw new Error('SUTU_RUST_INCREMENTAL_CACHE_LIMIT_GB must be a positive number.');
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
    `[rust-cache] Incremental cache is ${sizeGb.toFixed(1)} GB; limit is ${configuredLimit} GB.`
  );
  process.exit(0);
}

await rm(cachePath, {
  recursive: true,
  force: true,
  maxRetries: 3,
  retryDelay: 250,
});

console.log(
  `[rust-cache] Removed ${sizeGb.toFixed(1)} GB from src-tauri/target/debug/incremental.`
);
