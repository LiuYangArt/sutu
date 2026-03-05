import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();
const srcDir = path.join(rootDir, 'src');

const ALLOWED_PREFIXES = ['src/platform/adapter/tauri/'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);
const TEST_FILE_PATTERN = /\.(test|spec)\.(ts|tsx)$/;
const TEST_SEGMENTS = new Set(['__tests__', 'test']);
const TAURI_IMPORT_MARKER = '@tauri-apps/';

function normalizePath(value) {
  return value.split(path.sep).join('/');
}

function isAllowedPath(relativePath) {
  const normalized = normalizePath(relativePath);
  return ALLOWED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isTestPath(relativePath) {
  const normalized = normalizePath(relativePath);
  if (TEST_FILE_PATTERN.test(normalized)) return true;
  return normalized
    .split('/')
    .some((segment) => TEST_SEGMENTS.has(segment));
}

function shouldScanFile(relativePath) {
  const ext = path.extname(relativePath);
  if (!SOURCE_EXTENSIONS.has(ext)) return false;
  if (isAllowedPath(relativePath)) return false;
  if (isTestPath(relativePath)) return false;
  return true;
}

function walk(dirPath, output) {
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, output);
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = path.relative(rootDir, fullPath);
    if (!shouldScanFile(relativePath)) continue;
    output.push(relativePath);
  }
}

function collectViolations(files) {
  const violations = [];
  for (const relativePath of files) {
    const absolutePath = path.join(rootDir, relativePath);
    const content = readFileSync(absolutePath, 'utf8');
    if (!content.includes(TAURI_IMPORT_MARKER)) continue;
    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!line.includes(TAURI_IMPORT_MARKER)) return;
      violations.push({
        file: normalizePath(relativePath),
        line: index + 1,
        text: line.trim(),
      });
    });
  }
  return violations;
}

function main() {
  if (!statSync(srcDir).isDirectory()) {
    console.error('[check-tauri-imports] Missing src directory.');
    process.exit(1);
  }

  const files = [];
  walk(srcDir, files);
  const violations = collectViolations(files);

  if (violations.length === 0) {
    console.log('[check-tauri-imports] OK: no forbidden @tauri-apps imports found.');
    process.exit(0);
  }

  console.error('[check-tauri-imports] Found forbidden @tauri-apps imports:');
  for (const violation of violations) {
    console.error(`- ${violation.file}:${violation.line} ${violation.text}`);
  }
  process.exit(1);
}

main();

