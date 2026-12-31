import { confirmedBatch } from './checkpoint-proof.mjs';
import { firstPixelDifference, compareEngineSamples } from './replay.mjs';
// Sequential isolated host sessions. No dependency installation, driver control or release action.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
const manual = process.argv.includes('--manual');
const audit = process.argv[2] === '--audit';
if (
  audit &&
  (process.argv.length !== 5 ||
    !process.argv.slice(3).every((s) => /^session-[a-zA-Z0-9]+$/.test(s)))
)
  throw Error('Expected two session names');
if (!['win32', 'darwin'].includes(process.platform)) throw Error('Requires a supported host');
const root = path.resolve('artifacts/v2');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(root + '/pair-');
console.log(dir);
const report = { manual, audit, hardwareApproval: false, results: [] };
for (const [runtime, script] of [
  ['tauri', 'scripts/v2/tauri-smoke.mjs'],
  ['electron', 'apps/desktop/launch.mjs'],
]) {
  const output = path.join(root, runtime);
  mkdirSync(output, { recursive: true });
  const previous = new Set(readdirSync(output));
  const result = { runtime };
  report.results.push(result);
  if (!audit)
    try {
      execFileSync(process.execPath, [script, manual ? '--manual' : '--workload'], {
        stdio: 'inherit',
      });
      result.exited = true;
    } catch (error) {
      result.error = String(error);
    }
  const sessions = audit
    ? [process.argv[runtime === 'tauri' ? 3 : 4]]
    : readdirSync(output).filter((x) => x.startsWith('session-') && !previous.has(x));
  if (sessions.length === 1) {
    const session = path.join(output, sessions[0]);
    const files = readdirSync(session).filter((x) =>
      x.startsWith(manual ? 'ingress-' : 'synthetic-ingress-')
    );
    if (files.length === 1) {
      result.file = path.join(session, files[0]);
      const { capture: c, synthetic, head } = JSON.parse(readFileSync(result.file, 'utf8'));
      if (c.host.runtime !== runtime || !c.host.ok || synthetic !== !manual)
        throw Error('Invalid capture mode');
      if (c.workload) {
        const w = c.workload;
        if (!manual) {
          const evidence = JSON.parse(
            readFileSync(
              path.join(session, runtime === 'tauri' ? 'report.json' : 'pixels.json'),
              'utf8'
            )
          );
          result.pixels = evidence.pixels ?? evidence;
          const { before, after, undo, redo } = result.pixels;
          const changes =
            runtime === 'tauri'
              ? evidence.changes
              : JSON.parse(
                  readFileSync(path.join(session, 'workload.json'), 'utf8')
                ).commits.filter(Boolean).length;
          result.historyAndPixels =
            changes === 110 && before !== after && before === undo && after === redo;
          result.recovered = evidence.recovered;
          result.supersededCheckpoints = w.jobs
            .filter((j) => j.superseded && j.persistedAt && !j.current)
            .map((j) => j.checkpointId);
          if (runtime === 'tauri') {
            const saves = w.jobs.filter((j) => j.kind === 'autoSave');
            result.currentBindings = saves.filter((j) => j.current).length;
            result.verifiedRecovery =
              confirmedBatch(w.jobs, true) &&
              evidence.recovered?.contentHash === saves.at(-1).originalHash &&
              evidence.recovered?.checkpointId === saves.at(-1).checkpointId;
            result.persistOverlap = saves.filter((j) =>
              w.points.some((p) => p.at > j.persistStart && p.at < j.persistedAt)
            ).length;
            if (!result.verifiedRecovery || !result.persistOverlap) process.exitCode = 1;
          }
          result.completedJobs = w.jobs.filter((j) => j.ok).length;
        }
        result.viewport = c.viewport;
        result.inputHash = createHash('sha256')
          .update(
            JSON.stringify(
              c.rows.map((p) => [p.phase, p.x, p.y, p.pressure, p.tiltX, p.tiltY, p.rotation])
            )
          )
          .digest('hex');
        Object.assign(result, {
          head,
          rows: c.rows.length,
          exactlyReplayed:
            c.rows.length === 1100 &&
            w.points.length === 1100 &&
            w.points.every(
              (p, i) =>
                p.source === c.host.activeBackend &&
                p.phase === c.rows[i].phase &&
                p.hostUs === c.rows[i].hostUs &&
                p.deviceUs === c.rows[i].deviceUs &&
                p.phase === (i % 10 === 0 ? 'down' : i % 10 === 9 ? 'up' : 'move')
            ),
          points: w.points.length,
          submits: w.submits.length,
          presetHash: w.presetHash,
          loadHash: w.loadHash,
          trajectoryHash: w.trajectoryHash,
          overlap: w.jobs
            .filter((j) => j.ok && w.points.some((p) => p.at > j.start && p.at < j.end))
            .map((j) => [j.stroke, j.kind]),
          phases: w.points.reduce((a, p) => {
            a[p.phase] = (a[p.phase] ?? 0) + 1;
            return a;
          }, {}),
        });
      }
    }
  }
  writeFileSync(dir + '/summary.json', JSON.stringify(report, null, 2));
  if (
    (!manual &&
      (!result.exactlyReplayed ||
        !result.historyAndPixels ||
        result.completedJobs !== 20 ||
        !['autoSave', 'export'].every((k) => result.overlap.some((j) => j[1] === k)))) ||
    (!audit && !result.exited) ||
    !result.points ||
    !result.submits ||
    !result.phases.move
  )
    process.exitCode = 1;
}
const [a, b] = report.results;
if (!manual && a.file && b.file) {
  const [left, right] = [a, b].map(
    (p) => JSON.parse(readFileSync(p.file, 'utf8')).capture.workload
  );
  if (left?.engine && right?.engine) {
    report.mirroredDown = left.mirroredDown === true && right.mirroredDown === true;
    Object.assign(report, compareEngineSamples(left.engine, right.engine));
    report.firstPixelDifference = firstPixelDifference(left.firstImage, right.firstImage);
  }
}
report.samePlan = ['head', 'presetHash', 'loadHash', 'trajectoryHash'].every(
  (k) => a[k] && a[k] === b[k]
);
if (!manual) {
  report.sameInput = Boolean(a.inputHash && a.inputHash === b.inputHash);
  report.sameFirstStrokePixels = Boolean(a.pixels?.after && a.pixels.after === b.pixels?.after);
  if (!report.sameInput || !report.sameEngine || !report.mirroredDown) process.exitCode = 1;
}
if (!report.samePlan) process.exitCode = 1;
writeFileSync(dir + '/summary.json', JSON.stringify(report, null, 2));
console.log(dir + '/summary.json');
