// Run from the repository root. Default mode does not open a drawing window.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [mode = '--help', ...extra] = process.argv.slice(2);
if (extra.length || !['--help', '--functional'].includes(mode)) throw Error('Use --help');
if (mode === '--help') {
  console.log('--functional  Build and exercise Tauri with isolated generated data.');
} else {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  mkdirSync('artifacts/v2/tauri', { recursive: true });
  const out = mkdtempSync('artifacts/v2/functional-');
  console.log(out);
  const report = {
    head,
    dirty: !!git('status', '--porcelain'),
    platform: process.platform,
    tauri: 'pending',
    physicalPen: 'untested',
    actualPresent: 'untested',
    steps: {},
  };
  const save = () => writeFileSync(path.join(out, 'summary.json'), JSON.stringify(report, null, 2));
  save();
  for (const name of [
    'build-patch',
    'color-layer-test',
    'patch-ui-test',
    'patch-layer-test',
    'proof-test',
    'rebuild-test',
  ]) {
    const r = spawnSync(process.execPath, ['scripts/v2/' + name + '.mjs'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    writeFileSync(path.join(out, name + '.log'), [r.stdout, r.stderr, r.error].join('\n'));
    report.steps[name] = r.status === 0 ? 'passed' : 'failed';
    save();
    if (r.status !== 0 && name === 'build-patch') break;
  }
  report.tauri =
    Object.values(report.steps).every((v) => v === 'passed') && head === git('rev-parse', 'HEAD')
      ? 'passed'
      : 'failed';
  save();
  console.log(report);
  if (report.tauri !== 'passed') process.exitCode = 1;
}
