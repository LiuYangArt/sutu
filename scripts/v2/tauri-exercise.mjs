import { confirmedBatch, projectHash } from './checkpoint-proof.mjs';
// Only imported by the isolated synthetic launcher. No driver timestamps are generated.
import { emit } from '@tauri-apps/api/event';
import {
  digest,
  waitForBatch,
  prepare,
  depth,
  checkpoint,
  committed,
  imageHash,
  mirrorDown,
} from './workload.mjs';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const key = (code) => window.dispatchEvent(new KeyboardEvent('keydown', { code, shiftKey: true }));
export async function exercise(host, firstTile = false, step = false) {
  try {
    if (!host.ok) throw Error('Invalid host');
    const path = await prepare();
    const run = window.__v2Run;
    run.automatic = true;
    const rect = document.querySelector('[data-testid=main-canvas]').getBoundingClientRect();
    const pixels = { before: await imageHash() };
    key('F8');
    if (!document.title.includes('Recording')) throw Error('Missing recorder');
    let seq = 0;
    const changes = [];
    for (const [i, points] of path.entries()) {
      checkpoint();
      async function pen([x, y], phase) {
        const clientX = Math.round(rect.x + x * rect.width),
          clientY = Math.round(rect.y + y * rect.height);
        const time = Date.now() * 1000,
          pressure = phase === 'up' ? 0 : phase === 'down' ? 0.1 : 0.7;
        await emit('tablet-event-v3', {
          Input: {
            source: host.activeBackend,
            phase,
            seq: ++seq,
            stroke_id: i + 1,
            pointer_id: 123,
            device_id: 'synthetic',
            x_px: clientX,
            y_px: clientY,
            pressure_0_1: pressure,
            rotation_deg: 0,
            tilt_x_deg: 0,
            tilt_y_deg: 0,
            host_time_us: time,
            device_time_us: time,
            driver_time_us: null,
          },
        });
        await delay(18);
        if (step && phase !== 'up') await waitForBatch(seq);
        if (i === 0 && phase === 'down') mirrorDown({ x: clientX, y: clientY });
      }
      await pen(points[0], 'down');
      for (const point of points.slice(1)) await pen(point, 'move');
      await pen(points.at(-1), 'up');
      await delay(145);
      for (let n = 0; n < 20 && !committed(); n++) await delay(50);
      changes.push(committed());
      if (!i) {
        await delay(500);
        pixels.after = await imageHash();
        if (firstTile) {
          const { operands, layerSamples } = run.report;
          return {
            synthetic: true,
            firstTile: true,
            precisionProbe: run.report.precisionProbe || 'stock',
            step,
            engineHash: await digest(run.report.engine),
            batches: run.report.batches,
            ok:
              operands.length === 2 &&
              operands.every((s) => s.half) &&
              pixels.before !== pixels.after,
            operands,
            layerSamples,
            pixels,
          };
        }
        for (const action of ['undo', 'redo']) {
          document.querySelector('[data-testid=' + action + '-btn]').click();
          await delay(600);
          pixels[action] = await imageHash();
        }
        if (
          depth() !== 1 ||
          !run.report.points.some((p) => p.phase === 'move') ||
          pixels.before === pixels.after ||
          pixels.before !== pixels.undo ||
          pixels.after !== pixels.redo
        )
          throw Error(
            'Pixels failed ' +
              JSON.stringify({
                pixels,
                changes,
                depth: depth(),
                points: run.report.points.slice(0, 10),
                submits: run.report.submits.length,
              })
          );
      }
      if (i >= 19 && (i + 1) % 10 === 0) {
        await delay(2100);
        await run.background(i - 9);
      }
    }
    const report = await run.finish();
    key('F9');
    for (let n = 0; n < 300 && !document.title.includes('Saved '); n++) await delay(50);
    const { loadDesktopWorkspaceRecovery } =
      await import('/src/stores/desktopWorkspacePersistence.ts');
    const head = await loadDesktopWorkspaceRecovery();
    const last = report.jobs.filter((j) => j.kind === 'autoSave').at(-1);
    const recovered = {
      checkpointId: head?.checkpointId,
      contentHash: head ? await projectHash(head.project) : null,
      width: head?.project.width,
      height: head?.project.height,
      layers: head?.project.layers.length,
    };
    const overlap = report.jobs
      .filter((j) => j.ok && report.points.some((p) => j.start < p.at && p.at < j.end))
      .map((j) => j.kind);
    return {
      ...host,
      synthetic: true,
      recovered,
      ok:
        confirmedBatch(report.jobs, true) &&
        recovered.contentHash === last?.originalHash &&
        !!last?.ok &&
        !!last.checkpointId &&
        last.checkpointId === recovered.checkpointId &&
        recovered.width === 8192 &&
        recovered.height === 8192 &&
        recovered.layers === 1 &&
        changes.every(Boolean) &&
        document.title.includes('Saved 1100 samples') &&
        overlap.includes('export') &&
        overlap.includes('autoSave') &&
        report.submits.length > 0 &&
        report.presetHash === report.endPresetHash &&
        !report.overflow,
      pixels,
      changes: changes.filter(Boolean).length,
      overlap,
      points: report.points.length,
      submits: report.submits.length,
      title: document.title,
    };
  } catch (error) {
    return { ok: false, synthetic: true, error: String(error), stack: error.stack };
  }
}
