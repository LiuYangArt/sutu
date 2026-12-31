// Normalize independent content, compositor and OS event exports. No temporal joins.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { assemble, displayedUs } from './evidence.mjs';

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const valid = (s) => typeof s === 'string' && !!s.trim();
function requireField(ok, message) {
  if (!ok) throw Error(message);
}
const key = (row, field) => {
  requireField(
    positive(row.pid) &&
      valid(row.surfaceId) &&
      valid(row[field]) &&
      positive(row.windowId) &&
      positive(row.generation),
    'Missing process/surface identity'
  );
  return JSON.stringify([row.pid, row.windowId, row.generation, row.surfaceId, row[field]]);
};
function index(rows, field) {
  const entries = new Map();
  for (const row of rows) {
    const id = key(row, field);
    requireField(!entries.has(id), 'Duplicate ' + field);
    entries.set(id, row);
  }
  return entries;
}

export function resolvePlatform(ledger, platform) {
  const windows = platform === 'windows';
  requireField(
    (windows || platform === 'macos') &&
      ledger.version === 1 &&
      ledger.scope === 'webview-content' &&
      ledger.synthetic === false &&
      ledger.lostEvents === 0 &&
      valid(ledger.traceId),
    'Missing lossless WebView trace'
  );
  const { content, composites, events } = ledger;
  requireField(
    content.length === 300 &&
      events.length > 0 &&
      events.length <= 300 &&
      composites.length === events.length,
    'Incomplete ledger'
  );
  for (const record of [...content, ...composites, ...events]) {
    requireField(
      record.traceId === ledger.traceId && record.synthetic === false && valid(record.recordId),
      'Unbound platform record'
    );
  }
  const ids = [...content, ...composites, ...events].map((r) => r.recordId);
  requireField(new Set(ids).size === ids.length, 'Reused platform record');
  const byToken = index(composites, 'compositorToken'),
    byPresent = index(events, 'nativePresentId');
  const markerOwners = new Map();
  const draws = new Set();
  for (const composite of composites) {
    requireField(Array.isArray(composite.markers) && composite.markers.length > 0, 'No markers');
    for (const marker of composite.markers) {
      requireField(valid(marker) && !markerOwners.has(marker), 'Ambiguous first marker');
      markerOwners.set(marker, composite);
    }
    if (!windows) {
      // A drawable ID starts at zero and is unique only within its CAMetalLayer.
      const draw = key(composite, 'layerInstanceId') + ':' + composite.drawableId;
      requireField(
        Number.isSafeInteger(composite.drawableId) && composite.drawableId >= 0 && !draws.has(draw),
        'Missing or reused drawable'
      );
      draws.add(draw);
    }
  }
  const used = new Set();
  const displays = [];
  const links = content.map((row) => {
    requireField(
      row.event === 'first-visible-content' &&
        valid(row.marker) &&
        positive(row.submitId) &&
        row.marker === 'sutu-submit-' + ledger.traceId + '-' + row.submitId,
      'Missing exact content witness'
    );
    const composite = byToken.get(key(row, 'compositorToken'));
    requireField(
      composite?.event === 'composite' && markerOwners.get(row.marker) === composite,
      'No compositor submission'
    );
    const event = byPresent.get(key(composite, 'nativePresentId'));
    requireField(
      event &&
        event.event === (windows ? 'ETW-Displayed' : 'MTLDrawable.presentedTime') &&
        event.clock === (windows ? 'QPC' : 'CACurrentMediaTime'),
      'Missing OS display event'
    );
    if (!windows)
      requireField(
        event.source === 'MTLDrawable.addPresentedHandler' &&
          event.layerInstanceId === composite.layerInstanceId &&
          event.drawableId === composite.drawableId &&
          event.estimated === false &&
          Number.isFinite(event.observedTime) &&
          event.observedTime >= event.presentedTime &&
          Number.isFinite(composite.submittedTime) &&
          composite.submittedTime > 0 &&
          event.presentedTime >= composite.submittedTime,
        'Missing actual drawable callback'
      );
    if (windows)
      requireField(
        event.frequency === ledger.qpcFrequency &&
          positive(event.frequency) &&
          event.finalState === 'Presented',
        'Invalid QPC domain'
      );
    const { windowId, generation, surfaceId, compositorToken } = row;
    const identity = { windowId, generation, surfaceId, compositorToken, frameId: event.frameId };
    if (!used.has(composite)) {
      requireField(!used.has(event), 'Reused display identity');
      used.add(composite);
      used.add(event);
      const display = { ...event, ...identity, event: 'present' };
      displayedUs(display, platform);
      displays.push(display);
    }
    return { ...row, ...identity, basis: row.event };
  });
  requireField(used.size === events.length * 2, 'Orphan OS or compositor event');
  return { links, displays };
}
export function verifyLedger(trace) {
  requireField(
    trace.ledger?.traceId === trace.traceId && trace.ledger?.osTraceSha256 === trace.osTraceSha256,
    'Ledger provenance mismatch'
  );
  const { links, displays } = resolvePlatform(trace.ledger, trace.environment.platform);
  requireField(
    isDeepStrictEqual(links, trace.links) && isDeepStrictEqual(displays, trace.displays),
    'Derived mapping changed'
  );
}
export async function archiveHash(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    if (!bytes) requireField(chunk.readUInt32LE(0) === 0x04034b50, 'Expected original trace ZIP');
    bytes += chunk.length;
    hash.update(chunk);
  }
  requireField(bytes > 32, 'Empty trace');
  return hash.digest('hex');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, metadata, archive, output] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
  const raw = read(input),
    meta = read(metadata);
  requireField(
    raw.synthetic === false && meta.synthetic === false && meta.physicalTablet === true,
    'Physical inputs required'
  );
  const trace = {
    ...meta,
    ...resolvePlatform(meta.ledger, meta.environment.platform),
    osTraceSha256: await archiveHash(archive),
  };
  verifyLedger(trace);
  const result = assemble(raw, trace);
  writeFileSync(output, JSON.stringify(trace, null, 2), { flag: 'wx' });
  console.log(
    JSON.stringify({
      hardwareApproval: false,
      calibration: result.calibration,
      records: result.inputs.length,
    })
  );
}
