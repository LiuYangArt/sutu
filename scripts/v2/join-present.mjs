import { readFileSync } from 'node:fs';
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
  const data = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  console.log(JSON.stringify(joinPresent(data), null, 2));
}
