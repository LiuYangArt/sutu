import { assemble, requirePhysical } from './evidence.mjs';
import { readFileSync } from 'node:fs';
import { archiveHash, verifyLedger } from './platform-present.mjs';
import { pathToFileURL } from 'node:url';
import { summarize } from './pen-baseline.mjs';

function key(row) {
  const ids = [row.windowId, row.generation, row.strokeId, row.seq];
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0)) throw Error('Invalid input identity');
  return ids.join('/');
}

// Both times must already be calibrated to the same monotonic microsecond clock.
// Platform frame evidence must identify the first displayed frame containing each point.
export function joinPresent({ environment, counters, calibration, inputs, frames }) {
  if (
    !['tauri', 'electron'].includes(environment.runtime) ||
    !calibration?.traceId ||
    !Number.isFinite(calibration.maxErrorUs) ||
    calibration.maxErrorUs < 0 ||
    !calibration.method?.trim()
  )
    throw Error('Missing clock calibration');
  const matched = new Map();
  for (const frame of frames) {
    const id = key(frame);
    if (
      frame.event !== 'present' ||
      !frame.frameId ||
      frame.traceId !== calibration.traceId ||
      !frame.basis?.trim() ||
      matched.has(id)
    )
      throw Error('Invalid or duplicate Present mapping: ' + id);
    matched.set(id, frame);
  }
  const samples = inputs.map((row) => {
    const id = key(row);
    const frame = matched.get(id);
    if (!frame || row.traceId !== calibration.traceId || row.event !== 'driver')
      throw Error('Unmatched driver input: ' + id);
    matched.delete(id);
    return {
      ...row,
      strokeId: [row.windowId, row.generation, row.strokeId].join('/'),
      presentUs: frame.presentUs,
      frameId: frame.frameId,
    };
  });
  if (matched.size) throw Error('Orphan Present records');
  const run = { environment, counters, calibration, samples };
  summarize(run, environment.runtime);
  return run;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const trace = read(process.argv[3]);
  verifyLedger(trace);
  const data = assemble(read(process.argv[2]), trace);
  if (!process.argv[4]) throw Error('Supply the original platform trace file');
  if ((await archiveHash(process.argv[4])) !== data.calibration.osTraceSha256)
    throw Error('Platform trace fingerprint mismatch');
  const result = { ...joinPresent(data), synthetic: false };
  requirePhysical(result);
  console.log(JSON.stringify(result, null, 2));
}
