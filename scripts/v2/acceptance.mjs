// Run from the repository root. Default mode does not open a drawing window.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [mode = '--help', dir, ...extra] = process.argv.slice(2);
const run = (script, args, stdio = 'inherit') =>
  execFileSync(process.execPath, ['scripts/v2/' + script + '.mjs', ...args], {
    stdio,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
if (
  extra.length ||
  !['--help', '--functional', '--capture', '--review'].includes(mode) ||
  Boolean(dir) !== (mode === '--review')
)
  throw Error('Use --help');
if (mode === '--help') {
  console.log(
    'Use isolated fixtures only. See docs/plans/v2-architecture/audit.md.\n--functional  Build and exercise Tauri with generated data. Electron gate remains closed.\n--capture  Tauri then Electron on this platform. Start platform tracing first.\n--review <pair-directory>  requires summary.json, {tauri,electron}-trace.json and {tauri,electron}.trace.zip. No automatic migration approval.'
  );
} else if (mode === '--functional') {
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
    electronReplacement: 'blocked',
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
} else if (mode === '--capture') {
  console.log(
    'Capture ready → Shift+F7 → 10 warmups → Shift+F8 → 100 measured strokes. Observe Pause/GO. Shift+F9 to save. Close after ingress confirmation.'
  );
  run('pair', ['--manual']);
} else {
  console.log(
    'Physical pair evidence review only. Tauri functional suite is separate. No host replacement approval.'
  );
  const report = JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  if (
    report.manual !== true ||
    report.audit !== false ||
    !report.samePlan ||
    report.results?.length !== 2
  )
    throw Error('Missing comparable manual pair');
  const output = mkdtempSync(path.join(dir, 'review-'));
  console.log(output);
  const inputs = [];
  for (const [i, host] of ['tauri', 'electron'].entries()) {
    const record = report.results[i];
    if (record.runtime !== host || record.exited !== true || !record.file)
      throw Error('Missing session ' + host);
    const joined = run(
      'join-present',
      [record.file, path.join(dir, host + '-trace.json'), path.join(dir, host + '.trace.zip')],
      ['ignore', 'pipe', 'inherit']
    );
    const result = JSON.parse(joined);
    if (result.environment.runtime !== host || result.environment.build !== record.head)
      throw Error('Session mismatch');
    const file = path.join(output, host + '.json');
    writeFileSync(file, joined, { flag: 'wx' });
    inputs.push(file);
  }
  try {
    const result = run('pen-baseline', inputs, ['ignore', 'pipe', 'inherit']);
    writeFileSync(path.join(output, 'comparison.json'), result);
    console.log(result);
  } catch (error) {
    if (error.stdout) writeFileSync(path.join(output, 'rejected.json'), error.stdout);
    throw error;
  }
}
