// Run from the repository root. Default mode does not open a drawing window.
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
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
  !['--help', '--capture', '--review'].includes(mode) ||
  Boolean(dir) !== (mode === '--review')
)
  throw Error('Use --help');
if (mode === '--help') {
  console.log(
    'Use isolated fixtures only. See docs/plans/v2-architecture/audit.md.\n--capture  Tauri then Electron on this platform. Start platform tracing first.\n--review <pair-directory>  requires summary.json, {tauri,electron}-trace.json and {tauri,electron}.trace.zip. No automatic migration approval.'
  );
} else if (mode === '--capture') {
  console.log(
    'Capture ready → Shift+F7 → 10 warmups → Shift+F8 → 100 measured strokes. Observe Pause/GO. Shift+F9 to save. Close after ingress confirmation.'
  );
  run('pair', ['--manual']);
} else {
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
