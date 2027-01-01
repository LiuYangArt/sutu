import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const run = (program, args) =>
  execFileSync(program, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const meta = JSON.parse(run('cargo', ['metadata', '--offline', '--locked', '--no-deps', '--format-version', '1']));
const relative = (p) => path.relative(root, p).split(path.sep).join('/');
if (relative(meta.target_directory) !== 'target') {
  throw new Error('Native workspace must use the shared root target directory.');
}

const names = new Set(meta.packages.map((p) => p.name));
const required = ['sutu-input', 'sutu-core-formats', 'sutu-core-color', 'sutu-native-engine', 'sutu-native-storage', 'sutu-native-host', 'sutu-native-protocol', 'sutu-native-gpu'];
for (const name of required) {
  if (!names.has(name)) throw new Error('Missing native workspace member: ' + name);
}
for (const p of meta.packages) {
  const dir = path.dirname(p.manifest_path);
  if (existsSync(path.join(dir, 'Cargo.lock'))) throw new Error('Duplicate native lock: ' + relative(dir));
  if (existsSync(path.join(dir, 'target'))) {
    console.warn('Existing standalone target retained (not used by native workspace): ' + relative(dir));
  }
}

const depTree = run('cargo', ['tree', '--offline', '--locked', '--workspace', '--edges', 'normal', '--prefix', 'none']);
if (/^\s*(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry|sutu-abr-wasm|sutu-formats-wasm) v/m.test(depTree)) {
  throw new Error('Native dependency graph contains the legacy host or WASM runtime.');
}

if (/^\s*wgpu(?:-[\w-]+)? v/m.test(depTree)) {
  throw new Error('Default native workspace unexpectedly compiles the GPU runtime.');
}
if (/^\s*(rusqlite|libsqlite3-sys) v/m.test(depTree)) {
  throw new Error('Default native workspace unexpectedly compiles the recovery database.');
}
const recoveryInfo = {};
if (process.argv.includes('--recovery')) {
  const graph = run('cargo', ['tree', '--offline', '--locked', '-p', 'sutu-native-storage', '--features', 'recovery', '-e', 'features']);
  const features = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (features.join(',') !== 'bundled,modern_sqlite' || !graph.includes('rusqlite v0.31.0')) {
    throw new Error('Unreviewed recovery dependency/features: ' + features.join(','));
  }
  recoveryInfo.recoveryFeatures = features;
  recoveryInfo.defaultRecovery = false;
}

const gpuInfo = {};
if (process.argv.includes('--gpu')) {
  if (process.platform !== 'win32') throw new Error('Native GPU runtime is currently Windows only.');
  const graph = run('cargo', ['tree', '--offline', '--locked', '-p', 'sutu-native-host', '--features','gpu-runtime','-e','features']);
  const features = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (features.join(',') !== 'dx12,std,wgsl') throw new Error('Unreviewed wgpu features: ' + features.join(','));
  const oldWindows = run('cargo', ['tree', '--offline','--locked','-p','sutu-native-host','--features','gpu-runtime','-i','windows@0.56.0']);
  if (oldWindows.includes('gpu-allocator')) throw new Error('GPU allocator must use the same Windows crate as wgpu-hal.');
  gpuInfo.gpuFeatures = features;
  gpuInfo.defaultGpuRuntime = false;
  if (graph.includes('rusqlite v') || graph.includes('libsqlite3-sys v')) throw new Error('GPU-only runtime unexpectedly compiles SQLite');
}
if (process.argv.includes('--gpu-recovery')) {
  if (process.platform !== 'win32') throw new Error('GPU recovery currently Windows only.');
  const graph = run('cargo', ['tree', '--offline', '--locked', '-p', 'sutu-native-host', '--features','gpu-recovery','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const db = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,modern_sqlite') throw new Error('Unreviewed GPU recovery feature graph');
  if (graph.includes('sutu-core-formats v')) throw new Error('GPU recovery-only runtime unexpectedly pulls the ORA/format adapter');
  gpuInfo.gpuRecoveryFeatures = {gpu,db};
  gpuInfo.defaultGpuRecovery = false;
}

if (process.argv.includes('--gpu-psd-copy')) {
  if (process.platform !== 'win32') throw new Error('GPU PSD copy is currently Windows only.');
  const graph = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-psd-copy','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const db = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,modern_sqlite' || !graph.includes('sutu-core-formats v')) {
    throw new Error('Unreviewed GPU PSD copy feature graph.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('GPU PSD copy acquired legacy host.');
  gpuInfo.gpuPsdCopyFeatures = {gpu, db, sharedFormats: true};
}

if (process.argv.includes('--gpu-brush-assets')) {
  if (process.platform !== 'win32') throw new Error('GPU brush assets currently Windows only.');
  const graph = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-brush-assets','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const db = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const resolved = (features) => run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features',features,'-e','normal','--prefix','none','-f','{p} features={f}']);
  const formatFeatures = (tree) => tree.split(/\r?\n/).filter(line => line.startsWith('sutu-core-formats v')).map(line => line.split(' features=')[1]);
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,modern_sqlite' || formatFeatures(resolved('gpu-brush-assets')).join(',') !== 'brush-assets' || formatFeatures(resolved('gpu-psd-copy')).some(Boolean)) {
    throw new Error('Unreviewed GPU brush assets feature graph.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('GPU brush assets acquired legacy host.');
  gpuInfo.gpuBrushAssetsFeatures = {gpu, db, sharedFormats: true, coldBrushAssets: true, parallelImport: false};
}

if (process.argv.includes('--legacy-sutu')) {
  const tree = (features) => run('cargo', ['tree','--offline','--locked','-p','sutu-native-storage','--no-default-features','--features',features,'-e','normal','--prefix','none','-f','{p} features={f}']);
  const graph = tree('legacy-sutu');
  const required = ['zstd v0.13.3','zstd-safe v7.2.4','zstd-sys v2.0.16+zstd.1.5.7','image v0.25.9','rusqlite v0.31.0'];
  if (required.some(value => !graph.includes(value)) || ['psd','ora','recovery'].some(feature => tree(feature).includes('zstd v'))) {
    throw new Error('Unreviewed legacy Sutu decoder dependencies or leakage into another storage feature.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('Legacy Sutu decoder acquired legacy host.');
  gpuInfo.legacySutuFeatures = {zstd:'0.13.3',nativeCodec:'1.5.7',coldOnly:true};
}

if (process.argv.includes('--gpu-legacy-sutu')) {
  if (process.platform !== 'win32') throw new Error('GPU legacy Sutu import currently Windows only.');
  const graph = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-legacy-sutu','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const resolved = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-legacy-sutu','-e','normal','--prefix','none','-f','{p} features={f}']);
  const db = (resolved.split(/\r?\n/).find(line => line.startsWith('rusqlite v'))?.split(' features=')[1] ?? '').split(',').filter(Boolean).sort();
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,limits,modern_sqlite' || !graph.includes('zstd v0.13.3') || graph.includes('sutu-core-formats v')) {
    throw new Error('Unreviewed GPU legacy import feature graph.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('GPU legacy import acquired legacy host.');
  gpuInfo.gpuLegacySutuFeatures = {gpu,db,coldOnly:true};
}

if (process.argv.includes('--gpu-ora-import')) {
  if (process.platform !== 'win32') throw new Error('GPU ORA import currently Windows only.');
  const graph = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-ora-import','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const db = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,modern_sqlite' || !graph.includes('sutu-core-formats v') || graph.includes('zstd v') || graph.includes('sutu-core-formats feature "brush-assets"')) {
    throw new Error('Unreviewed GPU ORA import feature graph.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('GPU ORA import acquired legacy host.');
  gpuInfo.gpuOraImportFeatures = {gpu,db,coldOnly:true,sharedFormats:true};
}

if (process.argv.includes('--gpu-ora-copy')) {
  if (process.platform !== 'win32') throw new Error('GPU live ORA copy currently Windows only.');
  const graph = run('cargo', ['tree','--offline','--locked','-p','sutu-native-host','--features','gpu-ora-copy','-e','features']);
  const gpu = [...new Set([...graph.matchAll(/\bwgpu feature "([^"]+)"/g)].map(m => m[1]))].sort();
  const db = [...new Set([...graph.matchAll(/\brusqlite feature "([^"]+)"/g)].map(m => m[1]))].sort();
  if (gpu.join(',') !== 'dx12,std,wgsl' || db.join(',') !== 'bundled,modern_sqlite' || !graph.includes('sutu-core-formats v') || graph.includes('zstd v')) {
    throw new Error('Unreviewed GPU ORA copy feature graph.');
  }
  if (/\b(tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(graph)) throw new Error('GPU ORA copy acquired legacy host.');
  gpuInfo.gpuOraCopyFeatures = {gpu,db,pinnedCaptureWorker:true};
}

const tracked = run('git', ['ls-files', '-z']).split('\0');
if (tracked.some((p) => /^(target\/|crates\/sutu-(?:input|native-[^/]+)\/target\/)/.test(p))) {
  throw new Error('Native build output is tracked by Git.');
}

function walk(dir, onFile) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, onFile);
    else if (entry.isFile()) onFile(p);
  }
}
function size(dir) {
  let bytes = 0;
  walk(dir, (p) => { bytes += statSync(p).size; });
  return bytes;
}

const sourceExceptions = new Map([
  // Imported verbatim from a194beb0; don't grow this legacy adapter.
  ['crates/sutu-input/src/wintab_backend.rs', 854],
]);
const longFiles = [];
for (const pkg of meta.packages.filter((p) => p.name === 'sutu-input' || p.name === 'sutu-core-color' || p.name.startsWith('sutu-native-'))) {
  walk(path.join(path.dirname(pkg.manifest_path), 'src'), (p) => {
    if (!p.endsWith('.rs')) return;
    const lines = readFileSync(p, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
    const rel = relative(p);
    const limit = sourceExceptions.get(rel) ?? 800;
    if (lines > limit) throw new Error(rel + ' exceeds source limit ' + limit);
    if (lines > 500) longFiles.push({ path: rel, lines, limit });
  });
}

const panelInfo = {};
if (process.argv.includes('--panel')) {
  const panelRoot = path.join(root, 'ui/slint-panel');
  const panelMeta = JSON.parse(execFileSync('cargo', ['metadata','--offline','--locked','--no-deps','--format-version','1'], { cwd: panelRoot, encoding: 'utf8' }));
  if (relative(panelMeta.target_directory) !== 'target') throw new Error('Slint must use the shared target directory.');
  for (const features of [[], ['--features','native-window']]) {
    const uiTree = run('cargo', ['tree','--offline','--locked','--manifest-path','ui/slint-panel/Cargo.toml','--edges','normal','--prefix','none', ...features]);
    if (/^\s*(sutu-native-(?:engine|host|storage)|sutu-input|sutu-core-formats|tauri(?:-[\w-]+)?|webview2(?:-[\w-]+)?|wry) v/m.test(uiTree)) {
      throw new Error('Slint UI has acquired a document engine or legacy runtime dependency.');
    }
  }
  panelInfo.panelLockPackageCount = (readFileSync(path.join(panelRoot,'Cargo.lock'),'utf8').match(/^\[\[package\]\]/gm) ?? []).length;
  panelInfo.panelHasEngineDependency = false;
  panelInfo.nativeWindowPanelHasEngineDependency = false;
  panelInfo.panelTarget = relative(panelMeta.target_directory);
  walk(path.join(panelRoot,'src'), p => {
    if (p.endsWith('.rs') && readFileSync(p,'utf8').split(/\r?\n/).length > 800) throw new Error('Oversize panel file: ' + relative(p));
  });
}

const target = meta.target_directory;
const targetBytes = size(target);
const budget = Number(process.env.SUTU_NATIVE_TARGET_WARN_MIB ?? '2048') * 1024 * 1024;
if (targetBytes > budget) console.warn('Native target exceeds the current review threshold; inspect before adding dependencies.');
const lock = readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
console.log(JSON.stringify({
  ...panelInfo,
  ...gpuInfo, ...recoveryInfo,
  workspace: required,
  lockPackageCount: (lock.match(/^\[\[package\]\]/gm) ?? []).length,
  targetMiB: Math.round(targetBytes / 1024 / 1024 * 10) / 10,
  debugMiB: Math.round(size(path.join(target, 'debug')) / 1024 / 1024 * 10) / 10,
  releaseMiB: Math.round(size(path.join(target, 'release')) / 1024 / 1024 * 10) / 10,
  longFiles,
  softBudgetMiB: budget / 1024 / 1024,
  nativeContainsLegacyHost: false,
}, null, 2));
