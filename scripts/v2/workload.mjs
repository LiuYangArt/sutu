import { inspectTile, captureOperands } from './pixel-probe.mjs';
import { durable, projectHash } from './checkpoint-proof.mjs';
import { getRuntimeAdapterKind } from '/src/platform/adapter/index.ts';
import { replayMeta } from './replay.mjs';
import { useDocumentStore as doc } from '/src/stores/document.ts';
import { useHistoryStore as history } from '/src/stores/history.ts';
import { useToolStore as tools } from '/src/stores/tool.ts';
import { useFileStore as files } from '/src/stores/file.ts';
import { useViewportStore as view } from '/src/stores/viewport.ts';
import { useSettingsStore as settings } from '/src/stores/settings.ts';
import { snapshotProfileFromLiveState } from '/src/stores/tool/profile.ts';

const now = () => Math.round(performance.now() * 1000);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) =>
    n.toString(16).padStart(2, '0')
  ).join('');
}
export async function imageHash(pixels = true) {
  const active = window.__v2Run;
  if (
    active?.automatic &&
    pixels &&
    active.report.engine.length === 10 &&
    !active.report.firstImage
  )
    active.probing = true;
  let data;
  try {
    data = await window.__getFlattenedImage();
  } finally {
    if (active) active.probing = false;
  }
  if (!data?.startsWith('data:image/png')) throw Error('Missing PNG export');
  if (!pixels) return digest(data);
  const image = new Image();
  image.src = data;
  await image.decode();
  if (image.naturalWidth !== 8192 || image.naturalHeight !== 8192)
    throw Error('Wrong export dimensions');
  const tile = document.createElement('canvas');
  tile.width = 8192;
  tile.height = 256;
  const ctx = tile.getContext('2d', { willReadFrequently: true });
  const hashes = [];
  const run = window.__v2Run;
  const sample =
    run?.automatic && run.report.engine.length > 0 && !run.report.firstImage
      ? { changed: [], truncated: false }
      : null;
  for (let y = 0; y < 8192; y += 256) {
    ctx.clearRect(0, 0, 8192, 256);
    ctx.drawImage(image, 0, y, 8192, 256, 0, 0, 8192, 256);
    const bytes = ctx.getImageData(0, 0, 8192, 256).data;
    if (sample && !sample.truncated) {
      const pixels = new Uint32Array(bytes.buffer);
      sample.background ??= pixels[0];
      for (let i = 0; i < pixels.length; i++) {
        if (pixels[i] === sample.background) continue;
        if (sample.changed.length >= 800000) {
          sample.truncated = true;
          break;
        }
        sample.changed.push(y * 8192 + i, pixels[i]);
      }
    }
    if (sample && y <= 2540 && y + 256 > 2540) {
      const offset = ((2540 - y) * 8192 + 2914) * 4;
      run.report.pixelStages.decoded = Array.from(bytes.slice(offset, offset + 4));
    }
    hashes.push(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
  }
  if (sample) run.report.firstImage = sample;
  return digest(hashes);
}
export function depth() {
  return history.getState().undoStack.length;
}
export function preset() {
  return snapshotProfileFromLiveState(tools.getState());
}
export async function prepare() {
  if (doc.getState().isDirty || depth() || doc.getState().filePath || window.__v2Run)
    throw Error('Use a fresh isolated launcher');
  const spec = { seed: 17021, warmup: 10, count: 100, interval: 10, idleMs: 2100, size: 8192 };
  const path = Array.from({ length: 110 }, (_, i) =>
    Array.from({ length: 9 }, (_, j) => [
      0.32 + (i % 5) * 0.075 + j * (i % 5 === 0 ? 0.04 : 0.006),
      0.31 + Math.floor(i / 5) * 0.017 + j * 0.001,
    ])
  );
  doc.getState().reset();
  view.getState().resetZoom();
  doc.getState().initDocument({
    width: 8192,
    height: 8192,
    dpi: 72,
    background: { preset: 'white', fillColor: '#ffffff' },
    metadata: { documentKind: 'canvas' },
  });
  view.getState().requestFitOnNextLayoutIfNeeded(8192, 8192);
  settings.setState(({ general }) => ({
    general: {
      ...general,
      enableContinuousWebDraftAutosave: true,
      webDraftAutosaveIntervalSeconds: 1,
    },
  }));
  const t = tools.getState();
  t.setTool('brush');
  t.resetDualBrush();
  t.setBrushSize(80);
  t.setBrushColor('#3646a6');
  t.setBrushOpacity(1);
  t.setBrushSpacing(0.12);
  t.setDualBrushEnabled(true);
  t.setWetEdge(0.8);
  t.setWetEdgeEnabled(true);
  await pause(1000);
  const profile = preset();
  const report = {
    traceId: crypto.randomUUID(),
    spec,
    path,
    profile,
    presetHash: await digest(profile),
    trajectoryHash: await digest(path),
    loadHash: await digest(spec),
    jobs: [],
    points: [],
    engine: [],
    layerSamples: [],
    operands: [],
    batches: [],
    pixelStages: { x: 2914, y: 2540 },
    submits: [],
    overflow: false,
  };
  let seed = spec.seed;
  const pending = new Set();
  function append(list, data) {
    if (list.length >= 150000) report.overflow = true;
    else list.push(data);
  }
  window.__v2Run = {
    report,
    captureOperands: (...args) => captureOperands(...args, report.operands),
    inspectTile: (device, texture, rect) => inspectTile(device, texture, rect, report.layerSamples),
    probe(stage, source) {
      if (!this.probing || !source) return;
      const { x, y } = report.pixelStages;
      const offset = (y * source.width + x) * 4;
      report.pixelStages[stage] = Array.from(
        source instanceof ImageData
          ? source.data.slice(offset, offset + 4)
          : source.getContext('2d').getImageData(x, y, 1, 1).data
      );
    },
    meta: (meta) => replayMeta(meta, report.points.length - 1, spec.seed),
    engine: (raw, randomSeed, dabs) =>
      append(report.engine, {
        ...raw,
        randomSeed,
        dabs: report.engine.length < 10 ? dabs : undefined,
      }),
    random: () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296,
    point: (source, phase, deviceUs, hostUs) =>
      append(report.points, { source, phase, deviceUs, hostUs, at: now() }),
    submit: () => {
      const id = report.submits.length + 1;
      if (report.overflow) return;
      const marker = 'sutu-submit-' + report.traceId + '-' + id;
      append(report.submits, { id, marker, at: now(), points: report.points.length });
      performance.mark(marker);
    },
    finish: async () => {
      await Promise.all([...pending]);
      report.endPresetHash = await digest(preset());
      return report;
    },
    background: async (stroke) => {
      let release;
      const captured = new Promise((resolve) => {
        release = resolve;
      });
      const run = window.__v2Run;

      for (const kind of ['autoSave', 'export']) {
        if (kind === 'export') await captured;
        const job = { stroke, kind, start: now(), ok: false };
        if (kind === 'autoSave')
          run.snapshotReady = () => {
            job.snapshotReady = now();
            release();
          };
        let frozen;
        if (kind === 'autoSave')
          run.checkpointReady = (project) => {
            if (run.automatic) frozen = project;
            job.persistStart = now();
            release();
          };
        report.jobs.push(job);
        const task = (async () => {
          try {
            if (kind === 'autoSave') {
              const audit = {};
              const tickResult = await files
                .getState()
                .runAutoSaveTick('idle', false, undefined, undefined, audit);
              job.end = now();
              if (getRuntimeAdapterKind() === 'tauri') {
                job.current = tickResult;
                job.receipt = audit.receipt;
                job.checkpointId = audit.receipt?.checkpointId;
                job.persistedAt = audit.receipt?.persistedAt;
                job.superseded = audit.receipt?.binding === 'superseded';
                if (durable(job)) {
                  if (run.automatic) {
                    const { loadDesktopWorkspaceCheckpoint } =
                      await import('/src/stores/desktopWorkspacePersistence.ts');
                    const loaded = await loadDesktopWorkspaceCheckpoint(job.checkpointId);
                    if (loaded?.checkpointId !== job.checkpointId) throw Error('Wrong recovery ID');
                    job.originalHash = await projectHash(frozen);
                    job.recoveredHash = await projectHash(loaded.project);
                    if (job.originalHash !== job.recoveredHash)
                      throw Error('Recovered layer mismatch');
                  }
                  job.ok = true;
                }
              } else {
                job.webDraftCommitted = tickResult;
                job.ok = tickResult;
              }
            } else {
              job.hash = await imageHash(false);
              job.ok = true;
            }
          } catch (e) {
            job.error = String(e);
          } finally {
            job.end ??= now();
            if (kind === 'autoSave') {
              frozen = undefined;
              run.snapshotReady = undefined;
              run.checkpointReady = undefined;
              release();
            }
          }
        })();
        pending.add(task);
        task.finally(() => pending.delete(task));
      }
    },
  };
  return path;
}

let previous;
export function checkpoint() {
  previous = history.getState().undoStack.at(-1);
}
export function committed() {
  const top = history.getState().undoStack.at(-1);
  return Boolean(top && top !== previous);
}

// Reproduce a delayed untrusted mirror after the native fallback owns the first stroke.
export function mirrorDown({ x, y }) {
  if (!window.__v2Run?.automatic || window.__v2Run.report.engine[0]?.phase !== 'down')
    throw Error('Native down not observed');
  document.elementFromPoint(x, y).dispatchEvent(
    new PointerEvent('pointerdown', {
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerType: 'pen',
      pointerId: 123,
      pressure: 0.1,
      button: 0,
      buttons: 1,
      isPrimary: true,
    })
  );
  window.__v2Run.report.mirroredDown = true;
}

// Diagnostic barrier only. A submit is not a display event.
export async function waitForBatch(count) {
  for (let i = 0; i < 500; i++) {
    if (window.__v2Run.report.submits.some((s) => s.points === count)) return;
    await pause(4);
  }
  throw Error('Missing isolated batch at point ' + count);
}
