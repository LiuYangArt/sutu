// Rebuild outside the checked-in package directories and compare the public bindings.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { format, resolveConfig } from 'prettier';
import assert from 'node:assert/strict';

const bindgen = process.env.WASM_BINDGEN || 'wasm-bindgen';
const version = execFileSync(bindgen, ['--version'], { encoding: 'utf8' }).trim();
assert.equal(version, 'wasm-bindgen 0.2.114');
const root = path.resolve('artifacts/v2');
mkdirSync(root, { recursive: true });
const out = mkdtempSync(root + '/wasm-');
console.log(out);
const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps', '--locked'], {
    encoding: 'utf8',
  })
);
execFileSync(
  'cargo',
  [
    'build',
    '--locked',
    '-p',
    'sutu-abr-wasm',
    '-p',
    'sutu-formats-wasm',
    '--target',
    'wasm32-unknown-unknown',
    '--release',
  ],
  { stdio: 'inherit' }
);
for (const name of ['sutu-abr-wasm', 'sutu-formats-wasm']) {
  const base = name.replaceAll('-', '_');
  const input = path.join(
    metadata.target_directory,
    'wasm32-unknown-unknown',
    'release',
    base + '.wasm'
  );
  execFileSync(bindgen, ['--target', 'web', '--out-dir', out, input]);
  for (const suffix of ['.js', '.d.ts', '_bg.wasm.d.ts', '_bg.wasm']) {
    const file = base + suffix;
    const target = path.join('src/wasm', name, 'pkg', file);
    let bytes = readFileSync(path.join(out, file));
    if (file.endsWith('.ts'))
      bytes = Buffer.from(
        await format(bytes.toString(), { ...(await resolveConfig(target)), filepath: target })
      );
    const digest = (b) => createHash('sha256').update(b).digest('hex');
    console.log(file, bytes.length, digest(bytes));
    assert.equal(
      digest(bytes),
      digest(readFileSync(target)),
      file + ' differs from checked-in bindings'
    );
  }
}
