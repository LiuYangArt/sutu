// Diagnostic capture only. A process ID alone cannot identify web content.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const [mode, pid, seconds = '240', ...rest] = process.argv.slice(2);
const mac = process.platform === 'darwin';
if (
  !['win32', 'darwin'].includes(process.platform) ||
  !['--check', '--record'].includes(mode) ||
  rest.length ||
  (mode === '--record'
    ? !/^[1-9]\d{0,8}$/.test(pid) || !/^\d+$/.test(seconds) || +seconds < 1 || +seconds > 900
    : process.argv.length !== 3)
)
  throw Error('Use --check or --record <isolated host PID> [1..900 seconds]');
const root = path.resolve('artifacts/v2');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(path.join(root, 'platform-'));
console.log(dir);
const save = (name, data) => writeFileSync(path.join(dir, name), data, { flag: 'wx' });
const meta = {
  platform: process.platform,
  mode,
  pid,
  seconds,
  hardwareApproval: false,
  contentLink: 'unverified',
  head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
};
save('manifest.json', JSON.stringify(meta, null, 2));
const run = (name, command, args, timeout = 90000) => {
  try {
    const out = execFileSync(command, args, { encoding: 'utf8', timeout, stdio: 'pipe' });
    save(name, out);
    return out;
  } catch (e) {
    save(name + '.error', String(e) + '\n' + (e.stdout ?? '') + '\n' + (e.stderr ?? ''));
    throw e;
  }
};
if (mac) {
  const templates = run('templates.txt', 'xcrun', ['xctrace', 'list', 'templates']);
  if (!templates.includes('Metal System Trace')) throw Error('Metal template unavailable');
  if (mode === '--check') {
    const bin = path.join(dir, 'probe');
    run('build.log', 'xcrun', ['swiftc', 'scripts/v2/metal-probe.swift', '-o', bin]);
    const probe = JSON.parse(run('drawable.jsonl', bin, [], 15000).trim().split('\n').at(-1));
    if (!probe.valid || !probe.sameDrawable || probe.scope !== 'native-probe')
      throw Error('Missing native drawable');
    console.log(probe);
  } else {
    const trace = path.join(dir, 'metal.trace');
    run(
      'record.log',
      'xcrun',
      [
        'xctrace',
        'record',
        '--template',
        'Metal System Trace',
        '--attach',
        pid,
        '--time-limit',
        seconds + 's',
        '--output',
        trace,
      ],
      (+seconds + 90) * 1000
    );
    run('toc.xml', 'xcrun', ['xctrace', 'export', '--input', trace, '--toc']);
    run('archive.log', 'ditto', ['-c', '-k', '--keepParent', trace, trace + '.zip']);
  }
} else {
  const tool = 'PresentMon.exe';
  const help = run('presentmon.txt', tool, ['--help']);
  for (const arg of [
    '--process_id',
    '--timed',
    '--terminate_after_timed',
    '--output_file',
    '--qpc_time',
  ])
    if (!help.includes(arg)) throw Error('Unsupported PresentMon version: ' + arg);
  if (mode === '--record') {
    const csv = path.join(dir, 'present.csv');
    run(
      'record.log',
      tool,
      [
        '--process_id',
        pid,
        '--timed',
        seconds,
        '--terminate_after_timed',
        '--qpc_time',
        '--output_file',
        csv,
      ],
      (+seconds + 60) * 1000
    );
    const lines = readFileSync(csv, 'utf8').trim().split(/\r?\n/);
    if (lines.length < 2 || !lines[0].includes('SwapChainAddress'))
      throw Error('No swap chain in selected process');
  }
}
console.log('Diagnostic only. No application content mapping or approval.');
