import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const read = (file) => readFileSync(file, 'utf8');
const excluded = new Set([
  'target',
  'dist',
  'node_modules',
  '__tests__',
  'test',
  'coverage',
  '.git',
]);
function* files(root) {
  if (!existsSync(root)) return;
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const file = root + '/' + item.name;
    if (item.isDirectory() && !excluded.has(item.name)) yield* files(file);
    if (item.isFile() && (file.startsWith('e2e/') || !/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(file)))
      yield file;
  }
}

export function inspectFile(file, source) {
  const hits = {};
  const add = (key) => (hits[key] = (hits[key] ?? 0) + 1);
  if (file.endsWith('.rs') || file.endsWith('/Cargo.toml')) {
    if (
      /^crates\/sutu-core-formats\//.test(file) &&
      /(?:\b(?:tauri|napi|wgpu)\b\s*(?:::|=)|^\s*use\s+(?:tauri|napi|wgpu)\b|src-tauri\/)/m.test(
        source
      )
    ) {
      add('desktop or GPU dependency in shared formats');
    }
    for (const match of source.matchAll(/#\s*\[\s*path\s*=\s*"([^"]*src-tauri\/[^"]+)"/g)) {
      add('source link ' + match[1]);
    }
    return hits;
  }
  if (/^(plugins|packages\/ui-core)\//.test(file) && file.endsWith('.css'))
    add('CSS outside ui-kit');
  if (!/\.[cm]?[jt]sx?$/.test(file)) return hits;
  if (!file.startsWith('src/platform/')) {
    for (const m of source.matchAll(
      /\b(?:isTauriRuntime|getRuntimeKind)\s*\(|__TAURI_INTERNALS__/g
    ))
      add('runtime probe');
  }
  for (const m of source.matchAll(/\b__canvas\w+/g)) add(m[0]);
  if (/^src\/(gpu|engine)\//.test(file)) {
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const dep = fileName.startsWith('.')
        ? path.posix.join(path.posix.dirname(file), fileName)
        : fileName;
      if (
        /^(?:plugins|src\/components|@\/components|(?:packages|@sutu)\/(?:plugin-sdk|ui-kit|ui-core))(?:\/|$)/.test(
          dep
        )
      )
        add('reverse UI dependency ' + dep);
    }
  }
  if (!/^(packages|plugins)\//.test(file)) return hits;
  const core = /^packages\/(engine|contracts)\//.test(file);
  const cli = file.startsWith('packages/mcp-cli/');
  const plugin = file.startsWith('plugins/');
  if (
    (plugin || file.startsWith('packages/ui-core/')) &&
    /<input\b[^>]*\btype\s*=\s*['"]range['"]/.test(source)
  )
    add('use ui-kit ScrubSlider');
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
    const dep = fileName.startsWith('.')
      ? path.posix.join(path.posix.dirname(file), fileName)
      : fileName;
    if (
      file.startsWith('packages/ui-kit/') &&
      /^(?:@\/|src\/|plugins\/|(?:packages|@sutu)\/(?:engine|ui-core|plugin-sdk)(?:\/|$))/.test(dep)
    )
      add('ui-kit depends on host ' + dep);
    if (plugin && /^(?:packages|@sutu)\/ui-kit\//.test(dep)) add('use public ui-kit entry ' + dep);
    if (cli && /^(?:node:|electron(?:\/|$))/.test(dep)) continue;
    if (
      /^(?:@tauri-apps\/|electron(?:\/|$)|node:|apps\/desktop\/|src\/platform\/|@\/platform\/)/.test(
        dep
      )
    ) {
      add('desktop dependency ' + dep);
    } else if (
      core &&
      /^(?:react(?:-dom)?(?:\/|$)|@\/|src\/|plugins\/|(?:@sutu|packages)\/(?:ui-core|ui-kit|plugin-sdk)(?:\/|$))/.test(
        dep
      )
    ) {
      add('UI dependency ' + dep);
    } else if (
      plugin &&
      /^(?:@\/|src\/|(?:@sutu|packages)\/(?:engine|ui-core)(?:\/|$))/.test(dep)
    ) {
      add('bypasses plugin SDK ' + dep);
    }
  }
  return hits;
}

export function inventory() {
  const result = {};
  for (const root of ['src', 'scripts', 'e2e', 'crates', 'packages', 'plugins']) {
    for (const file of files(root)) {
      if (
        file.startsWith('scripts/v2/') ||
        !/(\.[cm]?[jt]sx?|\.rs|\.css|\/Cargo\.toml)$/.test(file)
      )
        continue;
      const hits = inspectFile(file, read(file));
      if (Object.keys(hits).length) result[file] = hits;
    }
  }
  return result;
}

export function increases(current, baseline) {
  return Object.entries(current).flatMap(([file, counts]) =>
    Object.entries(counts)
      .filter(([key, n]) => n > (baseline[file]?.[key] ?? 0))
      .map(([key, n]) => file + ': ' + key + ' (' + n + ')')
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseline = JSON.parse(read(new URL('./legacy-uses.json', import.meta.url)));
  const errors = increases(inventory(), baseline);
  if (errors.length) {
    console.error(
      errors.join('\n'),
      '\nUse platform capabilities, typed actions or the test driver. See docs/plans/v2-architecture/phase-0.md.'
    );
    process.exitCode = 1;
  } else console.log('V2 boundaries: no new violations.');
}
