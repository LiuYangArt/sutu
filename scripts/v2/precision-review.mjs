// Four synthetic, isolated Electron captures. Never part of a hardware review.
import { readFileSync } from 'node:fs';
import { imageDiff } from './compare-snapshots.mjs';
import { inspect } from './tile-numeric.mjs';
const files = process.argv.slice(2);
if (files.length !== 4)
  throw Error('Supply stock step, stock burst, candidate step, candidate burst');
const rows = files.map((file) => JSON.parse(readFileSync(file, 'utf8')));
const candidate = rows[2].precisionProbe;
if (!['primary', 'secondary', 'both'].includes(candidate)) throw Error('Unknown probe');
const inputs = rows.map((r, i) => {
  if (!r.ok && r.ok !== undefined) throw Error('Probe failed');
  if (
    r.step !== (i % 2 === 0) ||
    r.burst !== (i % 2 === 1) ||
    r.precisionProbe !== (i < 2 ? 'stock' : candidate) ||
    !r.engineHash ||
    r.engineHash !== rows[0].engineHash ||
    !r.pixels.before ||
    !r.pixels.after ||
    r.pixels.before !== rows[0].pixels.before ||
    !r.batches.length ||
    !inspect(r).every((p) => p.referenceMatches)
  )
    throw Error('Unmatched input or tile');
  return {
    file: files[i],
    alpha: r.operands.map((o) => o.half[3]),
    sha256: r.pixels.after,
    firstBatch: r.batches[0],
  };
});
const batches = (i) => JSON.stringify(rows[i].batches);
if (batches(0) === batches(1) || batches(0) !== batches(2) || batches(1) !== batches(3))
  throw Error('Unmatched flush groups');
function diff(i, j) {
  const delta = imageDiff(rows[i].firstImage, rows[j].firstImage);
  if ((delta.count === 0) !== (rows[i].pixels.after === rows[j].pixels.after))
    throw Error('Sparse and full image disagreement');
  return delta;
}
const stock = diff(0, 1),
  probe = diff(2, 3),
  step = diff(0, 2),
  burst = diff(1, 3);
const unchanged = !probe.count && !step.count && !burst.count;
console.log(
  JSON.stringify(
    { candidate, inputs, stock, probe, step, burst, unchanged, hardwareApproval: false },
    null,
    2
  )
);
if (!unchanged) process.exitCode = 1;
