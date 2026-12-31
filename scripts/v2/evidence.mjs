import { confirmedBatch } from './checkpoint-proof.mjs';
import { calibrate, tickCalibration } from './clock.mjs';
import { createHash } from 'node:crypto';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (condition, message) => {
  if (!condition) throw Error(message);
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const sources = { windows: 'ETW-Displayed', macos: 'Metal-presentedTime' };
export function requirePhysical(run) {
  const { environment: e, calibration: c } = run;
  check(
    run.synthetic === false &&
      e?.presentSource &&
      e.synthetic !== true &&
      /^[a-f0-9]{64}$/.test(e.resourceHash) &&
      run.samples?.length === 300 &&
      run.samples.every((p, i) => p.phase === ['down', 'move', 'up'][i % 3]) &&
      sources[e.platform] === e.presentSource &&
      /^[a-f0-9]{40}$/.test(e.build) &&
      c?.traceId &&
      c.method === 'bracketed-monotonic' &&
      Number.isFinite(c.maxErrorUs) &&
      c.maxErrorUs >= 1000 &&
      [c.platformHash, c.ingressHash, c.osTraceSha256].every((x) => /^[a-f0-9]{64}$/.test(x)),
    'Missing physical evidence or synthetic run'
  );
  check(
    run.samples.every(
      (p) =>
        p.synthetic === false &&
        p.traceId === c.traceId &&
        positive(p.frameId) &&
        positive(p.submitId) &&
        positive(p.pointerId) &&
        positive(p.driverUs)
    ),
    'Unverified frame'
  );
}
export function displayedUs(frame, platform) {
  check(
    frame.synthetic === false && frame.event === 'present' && positive(frame.frameId),
    'Invalid Present event'
  );
  if (platform === 'windows') {
    check(
      positive(frame.displayedQpc) && positive(frame.frequency) && frame.finalState === 'Presented',
      'Missing ETW Displayed event'
    );
    return Number((BigInt(frame.displayedQpc) * 1000000n) / BigInt(frame.frequency));
  }
  check(
    platform === 'macos' && Number.isFinite(frame.presentedTime) && frame.presentedTime > 0,
    'Missing Metal presentedTime'
  );
  return Math.round(frame.presentedTime * 1e6);
}
export function resources(profile) {
  return {
    primary: profile.texture ?? null,
    secondary: profile.dualBrush?.texture ?? null,
    settings: profile.textureSettings ?? null,
  };
}
export function workloadProof(w, strokes) {
  check(
    w &&
      !w.overflow &&
      w.spec?.seed === 17021 &&
      w.spec.warmup === 10 &&
      w.spec.count === 100 &&
      w.spec.size === 8192 &&
      w.spec.interval === 10 &&
      w.spec.idleMs === 2100 &&
      w.path.length === 110 &&
      w.profile.dualBrushEnabled &&
      w.profile.wetEdgeEnabled &&
      w.presetHash === w.endPresetHash,
    'Invalid workload'
  );
  for (const [field, data] of [
    ['presetHash', w.profile],
    ['trajectoryHash', w.path],
    ['loadHash', w.spec],
  ])
    check(w[field] === hash(data), 'Hash mismatch ' + field);
  for (const kind of ['autoSave', 'export']) {
    const tasks = w.jobs.filter((j) => j.kind === kind);
    check(
      tasks.length === 10 &&
        tasks.every(
          (j, i) =>
            j.stroke === (i + 1) * 10 &&
            j.ok === true &&
            positive(j.start) &&
            positive(j.end) &&
            j.end > j.start &&
            (kind !== 'export' || /^[a-f0-9]{64}$/.test(j.hash))
        ),
      'Invalid background schedule'
    );
    check(
      w.jobs.some(
        (j) =>
          j.kind === kind &&
          j.ok === true &&
          positive(j.start) &&
          positive(j.end) &&
          j.start < j.end &&
          (kind !== 'export' || /^[a-f0-9]{64}$/.test(j.hash)) &&
          strokes.some(([a, b]) => a < j.end && b > j.start)
      ),
      'No measured overlap ' + kind
    );
  }
}
export function assemble(raw, trace) {
  check(
    raw?.synthetic === false &&
      trace?.synthetic === false &&
      trace.environment &&
      raw.capture?.host,
    'Synthetic or unbound capture'
  );
  const { capture: r } = raw;
  const { environment: e, traceId } = trace;
  const { driverOffsetUs, driverErrorUs } =
    e.platform === 'windows'
      ? tickCalibration([...r.host.clock.probes, ...r.endClock.probes])
      : { driverOffsetUs: 0, driverErrorUs: 0 };
  check(
    raw.synthetic === false &&
      raw.endpoint === 'renderer-ingress' &&
      trace.synthetic === false &&
      trace.physicalTablet === true &&
      traceId &&
      traceId === r.workload?.traceId &&
      /^[a-f0-9]{64}$/.test(trace.osTraceSha256) &&
      e.presentSource === sources[e.platform] &&
      raw.head === e.build &&
      trace.ingressHash === hash(raw),
    'Synthetic or unbound capture'
  );
  check(
    r.host.ok &&
      r.host.runtime === e.runtime &&
      r.host.activeBackend === e.activeBackend &&
      r.host.requestedBackend === e.requestedBackend &&
      !r.overflow &&
      r.warmup === 10,
    'Host or warmup mismatch'
  );
  for (const s of [r.initial, r.final])
    check(
      s.width === 8192 && s.height === 8192 && s.dualBrushEnabled && s.wetEdgeEnabled,
      'Invalid canvas'
    );
  const start = calibrate(r.host.clock.probes),
    end = calibrate(r.endClock.probes);
  check(
    Number.isSafeInteger(driverOffsetUs) &&
      Number.isSafeInteger(driverErrorUs) &&
      driverErrorUs >= 0 &&
      (e.platform === 'macos' ? driverOffsetUs === 0 : driverErrorUs >= 1000) &&
      Math.abs(start.offsetUs - end.offsetUs) <= start.errorUs + end.errorUs,
    'Uncalibrated driver or clock drift'
  );
  const maxErrorUs =
    Math.max(start.errorUs, end.errorUs) + driverErrorUs + Math.abs(start.offsetUs - end.offsetUs);
  const strokes = [],
    selected = [],
    active = [];
  let last = 0;
  for (const row of r.rows) {
    if (row.phase === 'hover') {
      check(!active.length, 'Hover inside contact');
      continue;
    }
    check(
      row.source === e.activeBackend &&
        row.synthetic !== true &&
        [row.x, row.y, row.pressure].every(Number.isFinite) &&
        row.pressure >= 0 &&
        row.pressure <= 1 &&
        positive(row.driverUs) &&
        positive(row.pointerId) &&
        row.seq > last &&
        row.receivedUs >= r.startUs,
      'Invalid driver sample'
    );
    last = row.seq;
    check(
      active.length
        ? ['move', 'up'].includes(row.phase) &&
            row.strokeId === active[0].strokeId &&
            row.pointerId === active[0].pointerId &&
            row.bufferEpoch === active[0].bufferEpoch
        : row.phase === 'down',
      'Broken stroke'
    );
    active.push(row);
    if (row.phase === 'up') {
      check(active.length >= 3, 'Missing move');
      strokes.push([active[0].receivedUs, row.receivedUs]);
      selected.push(active[0], active[Math.floor((active.length - 1) / 2)], row);
      active.length = 0;
    }
  }
  check(!active.length && strokes.length === 100, 'Incomplete strokes');
  const w = r.workload;
  workloadProof(w, strokes);
  if (e.runtime === 'tauri')
    check(
      confirmedBatch(w.jobs, false) &&
        w.jobs.some(
          (j) =>
            j.kind === 'autoSave' &&
            strokes.some(([a, b]) => a < j.receipt.persistedAt && b > j.persistStart)
        ),
      'Unconfirmed checkpoint or no persistence overlap'
    );
  check(hash(resources(w.profile)) === e.resourceHash, 'Unbound resource set');
  check(
    w.points.filter((p) => p.at >= r.startUs).every((p) => p.source === e.activeBackend),
    'Mixed drawing sources'
  );
  for (const field of ['presetHash', 'trajectoryHash', 'loadHash'])
    check(w[field] === e[field], 'Unbound scenario');
  const surfaces = new Map();
  const frames = new Map(),
    used = new Set();
  for (const f of trace.displays) {
    check(!frames.has(f.frameId), 'Duplicate frame');
    check(
      typeof f.surfaceId === 'string' &&
        f.surfaceId.trim() &&
        typeof f.compositorToken === 'string' &&
        f.compositorToken.trim() &&
        positive(f.windowId) &&
        positive(f.generation),
      'Missing compositor identity'
    );
    surfaces.set(f.frameId, f);
    frames.set(f.frameId, displayedUs(f, e.platform));
  }
  check(trace.links.length === selected.length, 'Missing or extra mappings');
  let previousPoint = -1,
    previousSubmit = 0;
  const inputs = [],
    mapped = [];
  for (const [i, row] of selected.entries()) {
    const link = trace.links[i];
    const { windowId, generation, submitId, frameId, pointIndex } = link;
    const submit = w.submits[submitId - 1];
    const point = w.points[pointIndex];
    const display = surfaces.get(frameId);
    check(
      display &&
        display.windowId === windowId &&
        display.generation === generation &&
        display.surfaceId === link.surfaceId &&
        display.compositorToken === link.compositorToken &&
        link.marker === submit?.marker &&
        link.marker === 'sutu-submit-' + traceId + '-' + submitId,
      'No exact compositor mapping'
    );
    check(
      link.synthetic === false &&
        link.basis === 'first-visible-content' &&
        link.seq === row.seq &&
        link.strokeId === row.strokeId &&
        link.pointerId === row.pointerId &&
        link.bufferEpoch === row.bufferEpoch &&
        link.driverRawUs === row.driverUs &&
        (!row.window
          ? e.runtime === 'tauri'
          : windowId === row.window.windowId && generation === row.window.generation),
      'Unmatched native identity'
    );
    check(
      positive(submitId) &&
        submitId >= previousSubmit &&
        submit?.id === submitId &&
        submit.at >= row.receivedUs &&
        frames.has(frameId) &&
        frames.get(frameId) + maxErrorUs >= submit.at + start.offsetUs &&
        row.driverUs + driverOffsetUs <= row.receivedUs + start.offsetUs + maxErrorUs,
      'Invalid submission timeline'
    );
    previousSubmit = submitId;
    if (row.phase !== 'up') {
      check(
        point &&
          Number.isSafeInteger(pointIndex) &&
          pointIndex > previousPoint &&
          point.phase === row.phase &&
          point.source === row.source &&
          point.deviceUs === row.deviceUs &&
          point.hostUs === row.hostUs &&
          pointIndex < submit.points &&
          point.at >= row.receivedUs &&
          point.at <= submit.at,
        'Missing consumed point'
      );
      previousPoint = pointIndex;
    }
    const id = { windowId, generation, strokeId: row.strokeId, seq: row.seq, traceId };
    inputs.push({
      ...id,
      event: 'driver',
      phase: row.phase,
      source: row.source,
      driverUs: row.driverUs + driverOffsetUs,
      pointerId: row.pointerId,
      submitId,
      synthetic: false,
    });
    mapped.push({
      ...id,
      frameId,
      event: 'present',
      basis: link.basis,
      presentUs: frames.get(frameId),
    });
    used.add(frameId);
  }
  check(used.size === frames.size, 'Orphan frame');
  return {
    synthetic: false,
    environment: e,
    counters: trace.counters,
    calibration: {
      traceId,
      method: 'bracketed-monotonic',
      maxErrorUs,
      driverOffsetUs,
      driverErrorUs,
      ingressHash: hash(raw),
      platformHash: hash(trace),
      osTraceSha256: trace.osTraceSha256,
    },
    inputs,
    frames: mapped,
  };
}
