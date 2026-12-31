// Strict, offline review of complete synthetic pairs. Never issue hardware approval.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { confirmedBatch } from './checkpoint-proof.mjs';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const check = (ok, reason) => {
  if (!ok) throw Error(reason);
};
export function imageDiff(a, b) {
  check(
    a && b && !a.truncated && !b.truncated && a.background === b.background,
    'Cannot compare sparse images'
  );
  for (const image of [a, b]) {
    check(image.changed.length % 2 === 0, 'Invalid sparse image');
    let prev = -1;
    for (let i = 0; i < image.changed.length; i += 2) {
      const n = image.changed[i];
      check(Number.isSafeInteger(n) && n > prev && n < 8192 ** 2, 'Invalid pixel order');
      prev = n;
    }
  }
  let count = 0,
    maxChannelDelta = 0,
    i = 0,
    j = 0;
  const first = [];
  while (i < a.changed.length || j < b.changed.length) {
    const index = Math.min(a.changed[i] ?? Infinity, b.changed[j] ?? Infinity);
    const left = a.changed[i] === index ? a.changed[i + 1] : a.background;
    const right = b.changed[j] === index ? b.changed[j + 1] : b.background;
    if (a.changed[i] === index) i += 2;
    if (b.changed[j] === index) j += 2;
    if (left === right) continue;
    const delta = [0, 8, 16, 24].map((n) => ((left >>> n) & 255) - ((right >>> n) & 255));
    maxChannelDelta = Math.max(maxChannelDelta, ...delta.map(Math.abs));
    count++;
    if (first.length < 16) first.push({ x: index % 8192, y: Math.floor(index / 8192), delta });
  }
  return { count, maxChannelDelta, first };
}
function review(dir) {
  const pair = read(join(dir, 'summary.json'));
  check(
    pair.manual === false &&
      pair.audit === false &&
      pair.results.length === 2 &&
      pair.samePlan &&
      pair.sameInput &&
      pair.sameEngine &&
      pair.mirroredDown,
    'Incomplete replay'
  );
  const images = [];
  const hosts = pair.results.map((entry, i) => {
    const raw = read(entry.file);
    const w = raw.capture.workload;
    check(
      raw.synthetic === true &&
        raw.head === entry.head &&
        entry.runtime === ['tauri', 'electron'][i] &&
        entry.exited &&
        entry.historyAndPixels &&
        entry.exactlyReplayed &&
        !w.overflow,
      'Incomplete host'
    );
    check(
      w.jobs.length === 20 && w.jobs.every((j) => j.ok === true && !j.error),
      'Incomplete jobs'
    );
    const saves = w.jobs.filter((j) => j.kind === 'autoSave');
    const exports = w.jobs.filter((j) => j.kind === 'export');
    check(
      saves.length === 10 &&
        exports.length === 10 &&
        exports.every((j) => /^[a-f0-9]{64}$/.test(j.hash)),
      'Missing jobs'
    );
    const overlap = (a, b) => w.points.some((p) => p.at > a && p.at < b);
    const savedDuringInput = saves.filter((j) =>
      overlap(i ? j.snapshotReady : j.persistStart, i ? j.end : j.receipt?.persistedAt)
    ).length;
    const exportedDuringInput = exports.filter((j) => overlap(j.start, j.end)).length;
    check(savedDuringInput && exportedDuringInput, 'No actual overlap');
    images.push(w.firstImage);
    const result = {
      runtime: entry.runtime,
      savedDuringInput,
      exportedDuringInput,
      layerSamples: w.layerSamples,
    };
    if (i === 0) {
      check(
        confirmedBatch(w.jobs, true) &&
          entry.recovered?.checkpointId === saves.at(-1).checkpointId &&
          entry.recovered.contentHash === saves.at(-1).originalHash,
        'Recovery mismatch'
      );
      result.receipts = saves.map((j) => ({
        stroke: j.stroke,
        id: j.receipt.checkpointId,
        version: j.receipt.target.contentVersion,
        binding: j.receipt.binding,
        hash: j.recoveredHash,
      }));
    }
    return result;
  });
  const pixels = imageDiff(...images);
  const exact = pixels.count === 0 && pair.results[0].pixels.after === pair.results[1].pixels.after;
  console.log(JSON.stringify({ dir, hosts, pixels, exact, hardwareApproval: false }, null, 2));
  if (!exact) process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length < 3) throw Error('Supply a pair directory');
  for (const dir of process.argv.slice(2)) review(dir);
}
