import { probe } from './host-probe.mjs';

// Diagnostic stream only. Can contain a synthetic up after proximity loss.
export async function arm(runtime, endpoint) {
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
      if (!event.shiftKey || event.repeat || !['F8', 'F9'].includes(event.code)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (saving) return;
      if (event.code === 'F8') {
        if (capture) return;
        capture = {
          host,
          initial: settings(),
          timeOrigin: performance.timeOrigin,
          overflow: false,
          rows: [],
        };
        stop = useTabletStore.subscribe((state, previous) => {
          const p = state.currentPoint;
          if (!p || state.nativeIngressTick === previous.nativeIngressTick) return;
          if (capture.rows.length >= 150000) {
            capture.overflow = true;
            return;
          }
          capture.rows.push({
            bufferEpoch: state.bufferEpoch,
            seq: p.seq,
            strokeId: p.stroke_id,
            pointerId: p.pointer_id,
            source: p.source,
            phase: p.phase,
            hostUs: p.host_time_us,
            deviceUs: p.device_time_us,
            receivedUs: Math.round(performance.now() * 1000),
            x: p.x_px,
            y: p.y_px,
            pressure: p.pressure_0_1,
            tiltX: p.tilt_x_deg,
            tiltY: p.tilt_y_deg,
            rotation: p.rotation_deg,
          });
        });
        document.title = 'Sutu · Recording ingress';
      } else if (capture) {
        stop();
        saving = true;
        capture.final ??= settings();
        try {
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
  document.title = 'Sutu · Capture ready';
}
