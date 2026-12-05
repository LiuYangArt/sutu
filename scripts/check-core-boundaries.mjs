import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const CORE_DIR = 'src-tauri/src/core';
const FORBIDDEN_PATTERN = /\btauri::|^\s*use\s+tauri\b/m;

function walkRustFiles(dirPath, output = []) {
  if (!existsSync(dirPath)) return output;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkRustFiles(fullPath, output);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.rs')) {
      output.push(fullPath.replaceAll('\\', '/'));
    }
  }
  return output;
}

const files = walkRustFiles(CORE_DIR);
const violations = [];

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  if (FORBIDDEN_PATTERN.test(source)) {
    violations.push(file);
  }
}

if (violations.length > 0) {
  console.error(
    `[check-core-boundaries] Shared core modules under ${CORE_DIR} must not depend on Tauri APIs:\n${violations.join('\n')}`
  );
  process.exitCode = 1;
} else {
  console.log('[check-core-boundaries] OK: shared core modules are free of Tauri dependencies.');
}
