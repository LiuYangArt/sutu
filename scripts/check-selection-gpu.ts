import { GpuCanvasRenderer } from '../src/gpu/layers/GpuCanvasRenderer';
import { GpuStrokeHistoryStore } from '../src/gpu/layers/GpuStrokeHistoryStore';
import * as masks from '../src/stores/compactSelectionMask';
import {
  clearTiles,
  prepareClear,
} from '../src/components/Canvas/layerOperations/clearSelectionCpu';

function canvas(w: number, h: number) {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  return el.getContext('2d', { willReadFrequently: true })!;
}

function compare(a: ImageData, b: ImageData, label: string) {
  let max = 0,
    first = -1;
  for (let i = 0; i < a.data.length; i++) {
    const d = Math.abs(a.data[i]! - b.data[i]!);
    if (d) {
      if (first < 0) first = i;
      max = Math.max(max, d);
    }
  }
  if (first >= 0)
    throw Error(
      JSON.stringify({
        label,
        x: (first >> 2) % a.width,
        y: Math.floor((first >> 2) / a.width),
        channel: first % 4,
        expected: a.data[first],
        actual: b.data[first],
        max,
      })
    );
}

export async function run(mode: string) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter || adapter.info.isFallbackAdapter) throw Error('No hardware adapter');
  console.log(
    JSON.stringify([
      adapter.info.vendor,
      adapter.info.architecture,
      adapter.limits.maxTextureDimension2D,
    ])
  );
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.onuncapturederror = (e) => {
    errors.push(e.error.message);
    console.error(e.error.message);
  };
  const w = 1511,
    h = 1513;
  const opts = { tileSize: 512, layerFormat: 'rgba8unorm' as const, width: w, height: h };
  const gpu = new GpuCanvasRenderer(device, document.createElement('canvas'), opts);
  const history = new GpuStrokeHistoryStore({ ...opts, device, budgetBytes: 256 * 1024 ** 2 });
  const ref = canvas(w, h),
    out = canvas(w, h),
    stencil = canvas(w, h);
  const src = ref.createImageData(w, h),
    alpha = [0, 1, 2, 127, 128, 254, 255];
  for (let i = 0; i < w * h; i++)
    src.data.set([197, 143, 54, alpha[Math.floor(i / 7) % 7]!], 4 * i);
  ref.putImageData(src, 0, 0);
  out.putImageData(src, 0, 0);
  const plane = new Uint8Array(1500 ** 2);
  for (let i = 0; i < plane.length; i++)
    plane[i] = mode === 'partial' ? alpha[i % 7]! : i % 3 ? 255 : 0;
  const compact =
    mode === 'full'
      ? masks.createFullCanvasCompactSelectionMask(w, h)
      : masks.createCompactSelectionMask(w, h, { x: 11, y: 13, width: 1500, height: 1500 }, plane);
  const mask = masks.createLazySelectionImageData(compact);
  stencil.putImageData(masks.toNativeImageData(masks.createLazySelectionImageData(compact)), 0, 0);
  const layerId = 'probe';
  gpu.syncLayerFromCanvas(layerId, out.canvas, 1);
  const plan = prepareClear(mask, w, h)!;
  const coords = clearTiles(plan.region, 512);
  const pending = new Set<string>();
  const track = (tiles: typeof coords) => tiles.forEach((t) => pending.add(t.x + ',' + t.y));
  const snap = () => ref.getImageData(0, 0, w, h);
  const states = [snap()];
  const verify = async (i: number, label: string) => {
    const expected = states[i]!;
    const image = await gpu.readbackLayerExport({ layerId });
    if (errors.length) throw Error(errors[0]);
    compare(expected, image, label + ' export');
    await gpu.readbackTilesToLayer({ layerId, tiles: coords, targetCtx: out });
    pending.clear();
    compare(expected, out.getImageData(0, 0, w, h), label + ' sync');
    for (const color of ['#fff', '#000']) {
      const a = canvas(w, h),
        b = canvas(w, h);
      for (const c of [a, b]) {
        c.fillStyle = color;
        c.fillRect(0, 0, w, h);
      }
      a.drawImage(ref.canvas, 0, 0);
      b.drawImage(out.canvas, 0, 0);
      compare(a.getImageData(0, 0, w, h), b.getImageData(0, 0, w, h), label + color);
      a.canvas.width = b.canvas.width = 0;
    }
  };
  await verify(0, 'baseline');
  for (let i = 1; i <= 3; i++) {
    const result = gpu.commitSelectionClear({
      layerId,
      entryId: String(i),
      history,
      mask,
      revision: 1,
      region: plan.region,
      coords,
      pending,
      valid: () => true,
      track,
      publish: () => {},
      published: () => true,
    });
    if (typeof result === 'string') throw Error(result);
    console.log(
      JSON.stringify([i, result.coords.length, result.expectedBytes, result.uploadBytes])
    );
    ref.globalCompositeOperation = 'destination-out';
    ref.drawImage(stencil.canvas, 0, 0);
    states.push(snap());
    await verify(i, 'clear ' + i);
  }
  for (const direction of ['undo', 'redo'] as const)
    for (let j = 1; j <= 3; j++) {
      const i = direction === 'undo' ? 4 - j : j;
      const index = direction === 'undo' ? i - 1 : i;
      const tiles = gpu.applyHistoryTiles(history.apply(String(i), direction)!);
      track(tiles);
      ref.putImageData(states[index]!, 0, 0);
      await verify(index, direction + i);
    }
  history.clear();
  if (errors.length || history.getUsedBytes() || masks.hasMaterializedSelectionImageData(mask))
    throw Error('GPU validation or resource leak');
  console.log('PASS ' + mode);
  device.destroy();
}
