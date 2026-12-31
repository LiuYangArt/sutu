import { probeClock } from './clock.mjs';
import { probe } from './host-probe.mjs';

// Diagnostic stream only. Can contain a synthetic up after proximity loss.
export async function arm(runtime, endpoint, synthetic) {
  // Frameless windows may hide the document title. Avoid a per-point UI update.
  const badge = document.createElement('output');
  if (!synthetic) {
    badge.style.cssText =
      'position:fixed;top:8px;left:50%;transform:translateX(-50%);padding:6px 14px;background:#181b20;color:white;font:13px system-ui;pointer-events:none;z-index:2147483647';
    document.body.append(badge);
    new MutationObserver(() => {
      badge.textContent = document.title;
    }).observe(document.head, { subtree: true, childList: true, characterData: true });
  }
  const host = await probe(runtime);
  if (!host.ok) throw Error('Native input unavailable');
  const { useTabletStore } = await import('/src/stores/tablet.ts');
  const { useDocumentStore } = await import('/src/stores/document.ts');
  const { useToolStore } = await import('/src/stores/tool.ts');
  function settings() {
    const { width, height } = useDocumentStore.getState();
    const { dualBrushEnabled, wetEdgeEnabled, brushSize, wetEdge } = useToolStore.getState();
    return { width, height, dualBrushEnabled, wetEdgeEnabled, brushSize, wetEdge };
  }
  let capture,
    stop,
    saving = false;
  window.addEventListener(
    'keydown',
    async (event) => {
      if (!event.shiftKey || event.repeat || !['F7', 'F8', 'F9'].includes(event.code)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (saving) return;
      if (event.code === 'F7') {
        if (capture || window.__v2Run) return;
        saving = true;
        try {
          await (await import('./workload.mjs')).prepare();
          document.title = 'Sutu · Warm up 10 strokes, then Shift+F8';
        } finally {
          saving = false;
        }
        return;
      }
      if (event.code === 'F8') {
        if (capture) return;
        const run = window.__v2Run;
        let count = 0,
          timer;
        const start = performance.now();
        capture = {
          warmup: run?.report.points.filter((p) => p.phase === 'down').length,
          viewport: {
            scale: devicePixelRatio,
            canvas: document
              .querySelector('[data-testid=main-canvas]')
              .getBoundingClientRect()
              .toJSON(),
          },
          startUs: Math.round(start * 1000),
          host,
          initial: settings(),
          timeOrigin: performance.timeOrigin,
          overflow: false,
          rows: [],
        };
        const unsubscribe = useTabletStore.subscribe((state, previous) => {
          const p = state.currentPoint;
          if (!p || state.nativeIngressTick === previous.nativeIngressTick) return;
          if (capture.rows.length >= 150000) {
            capture.overflow = true;
            return;
          }
          if (run && !run.automatic && p.phase === 'up') {
            count++;
            document.title = 'Sutu · ' + count + '/100 · ' + (count % 5 === 0 ? 'Long' : 'Short');
            if (count % 10 === 0 && count <= 100) {
              document.title = 'Sutu · Pause until GO';
              timer = setTimeout(async () => {
                await run.background(count);
                document.title = count === 100 ? 'Sutu · Shift+F9' : 'Sutu · GO';
              }, run.report.spec.idleMs);
            }
          }
          capture.rows.push({
            window: window.sutuDesktop?.identity() ?? null,
            bufferEpoch: state.bufferEpoch,
            seq: p.seq,
            strokeId: p.stroke_id,
            pointerId: p.pointer_id,
            source: p.source,
            phase: p.phase,
            hostUs: p.host_time_us,
            deviceUs: p.device_time_us,
            driverUs: p.driver_time_us ?? null,
            receivedUs: Math.round(performance.now() * 1000),
            x: p.x_px,
            y: p.y_px,
            pressure: p.pressure_0_1,
            tiltX: p.tilt_x_deg,
            tiltY: p.tilt_y_deg,
            rotation: p.rotation_deg,
          });
        });
        stop = () => {
          clearTimeout(timer);
          unsubscribe();
        };
        document.title = 'Sutu · Recording ingress';
      } else if (capture) {
        stop();
        saving = true;
        capture.final ??= settings();
        try {
          capture.workload ??= await window.__v2Run?.finish();
          capture.endClock ??= await probeClock(runtime);
          const result = await fetch(endpoint, { method: 'POST', body: JSON.stringify(capture) });
          if (!result.ok) throw Error('Ingress save failed: ' + result.status);
          document.title =
            'Sutu · Saved ' +
            capture.rows.length +
            ' samples' +
            (capture.overflow ? ' (overflow)' : '');
          capture = undefined;
        } catch (error) {
          document.title = 'Sutu · Save failed, Shift+F9 to retry';
          throw error;
        } finally {
          saving = false;
        }
      }
    },
    true
  );
  document.title = 'Sutu · Capture ready · Shift+F7';
}
