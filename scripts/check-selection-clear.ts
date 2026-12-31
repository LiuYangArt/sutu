import { useDocumentStore } from '../src/stores/document';
import { useHistoryStore } from '../src/stores/history';
import { useSelectionStore } from '../src/stores/selection';
import { LayerRenderer } from '../src/utils/layerRenderer';
import * as masks from '../src/stores/compactSelectionMask';
import {
  requestClear,
  replayClear,
} from '../src/components/Canvas/layerOperations/clearSelectionRuntime';
import { prepareClear } from '../src/components/Canvas/layerOperations/clearSelectionCpu';
import {
  trackSelectionCommit,
  waitForCanvasEdits,
} from '../src/components/Canvas/layerOperations/canvasEditOrder';

function check(ok: unknown, label: string) {
  if (!ok) throw Error(label);
}

export async function run(mode = 'partial') {
  const width = 1511,
    height = 1513;
  const renderer = new LayerRenderer(width, height);
  const layer = renderer.createLayer('target');
  const ctx = layer.ctx;
  const reference = renderer.createLayer('reference').ctx;
  const alpha = [0, 1, 2, 127, 128, 254, 255];
  const initial = ctx.createImageData(width, height);
  const plane = new Uint8Array(1500 * 1500);
  for (let i = 0; i < width * height; i++) {
    const j = i * 4;
    initial.data[j] = 197;
    initial.data[j + 1] = 143;
    initial.data[j + 2] = 54;
    initial.data[j + 3] = alpha[Math.floor(i / 7) % 7]!;
  }
  for (let i = 0; i < plane.length; i++)
    plane[i] = mode === 'binary' ? (i % 2 ? 255 : 0) : alpha[i % 7]!;
  const bounds = { x: 11, y: 13, width: 1500, height: 1500 };
  const compact = masks.createCompactSelectionMask(width, height, bounds, plane);
  const mask = masks.createLazySelectionImageData(compact);
  const native = masks.toNativeImageData(masks.createLazySelectionImageData(compact));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const original = canvas.getContext('2d')!;
  original.putImageData(native, 0, 0);
  ctx.putImageData(initial, 0, 0);
  reference.putImageData(initial, 0, 0);
  useDocumentStore.setState({
    width,
    height,
    activeLayerId: 'target',
    layers: [
      {
        id: 'target',
        name: 'target',
        type: 'raster',
        opacity: 100,
        visible: true,
        locked: false,
        blendMode: 'normal',
      },
    ],
  });
  useHistoryStore.setState({ undoStack: [], redoStack: [] });
  useSelectionStore.setState({
    hasSelection: true,
    selectionMask: mask,
    selectionMaskPending: false,
  });
  const history = useHistoryStore.getState();
  const read = (c: CanvasRenderingContext2D) => c.getImageData(0, 0, width, height);
  const snapshots = [read(ctx)];
  function compare(step: number) {
    const a = read(ctx).data,
      b = snapshots[step]!.data;
    for (let i = 0; i < a.length; i++)
      if (a[i] !== b[i])
        throw Error(
          JSON.stringify({
            step,
            x: Math.floor(i / 4) % width,
            y: Math.floor(i / 4 / width),
            channel: i % 4,
            a: a[i],
            b: b[i],
          })
        );
  }
  for (let i = 1; i <= 3; i++) {
    reference.save();
    reference.globalCompositeOperation = 'destination-out';
    reference.drawImage(original.canvas, 0, 0);
    reference.restore();
    snapshots.push(read(reference));
  }
  let step = 0,
    pending = false,
    uploaded = 0;
  const runtime = {
    layerRendererRef: { current: renderer },
    markLayerDirty: () => {
      throw Error('full upload');
    },
    clearRuntime: {
      busy: () => false,
      finish: async () => {},
      upload: (_id: string, tiles: unknown[]) => {
        check(tiles.length === 9, 'tiles');
        uploaded++;
        return true;
      },
    },
    hasPendingGpuCpuSyncTiles: () => pending,
    syncGpuLayerForHistory: async () => false,
    compositeAndRender: () => compare(step),
    updateThumbnail: () => {},
  };
  const operations = [1, 2, 3].map((i) =>
    requestClear({ ...runtime, compositeAndRender: () => compare(i) })
  );
  await waitForCanvasEdits(runtime.layerRendererRef);
  check((await Promise.all(operations)).every(Boolean), 'queued deletes');
  check(!masks.hasMaterializedSelectionImageData(mask), 'lazy');
  check(useHistoryStore.getState().undoStack.length === 3, 'history');
  pending = true;
  check((await replayClear(runtime, 'undo', history.undo)) === false, 'pending');
  check(useHistoryStore.getState().undoStack.length === 3, 'preserve');
  pending = false;
  for (step = 2; step >= 0; step--) check(await replayClear(runtime, 'undo', history.undo), 'undo');
  for (step = 1; step <= 3; step++) check(await replayClear(runtime, 'redo', history.redo), 'redo');
  check(uploaded === 9, 'uploads');
  ctx.putImageData(initial, 0, 0);
  prepareClear(native, width, height)!.draw(ctx);
  compare(1);
  const all = masks.createLazySelectionImageData(
    masks.createFullCanvasCompactSelectionMask(width, height)
  );
  prepareClear(all, width, height)!.draw(ctx);
  check(
    !read(ctx).data.some(Boolean) && !masks.hasMaterializedSelectionImageData(all),
    'select all'
  );
  check(!prepareClear(mask, width - 1, height), 'invalid dimensions');
  useSelectionStore.setState({ selectionMaskBuildId: 100, selectionMaskPending: true });
  const failed = requestClear(runtime);
  useSelectionStore.setState({ selectionMaskPending: false });
  check(!(await failed), 'failed build');
  let complete!: () => void;
  useSelectionStore.setState({
    hasSelection: false,
    selectionMaskBuildId: 101,
    selectionMaskPending: true,
  });
  trackSelectionCommit(
    101,
    new Promise<void>((resolve) => {
      complete = resolve;
    })
  );
  const next = requestClear({ ...runtime, compositeAndRender: () => {} });
  useSelectionStore.setState({
    hasSelection: true,
    completedMaskBuildId: 101,
    selectionMaskPending: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  check(useHistoryStore.getState().undoStack.length === 3, 'wait for commit');
  complete();
  check(await next, 'completed selection');
  ctx.putImageData(initial, 0, 0);
  const push = useHistoryStore.getState().pushStroke;
  const depth = useHistoryStore.getState().undoStack.length;
  useHistoryStore.setState({
    pushStroke: () => {
      throw Error('injected history failure');
    },
  });
  let failedPush = false;
  try {
    await requestClear({ ...runtime, markLayerDirty: () => {}, compositeAndRender: () => {} });
  } catch (error) {
    failedPush = error instanceof Error && error.message === 'injected history failure';
  } finally {
    useHistoryStore.setState({ pushStroke: push });
  }
  check(failedPush && useHistoryStore.getState().undoStack.length === depth, 'rollback');
  compare(0);
  check(await requestClear({ ...runtime, compositeAndRender: () => compare(1) }), 'recover');
  useSelectionStore.setState({ selectionMask: all });
  const cpuOnly = {
    ...runtime,
    clearRuntime: undefined,
    markLayerDirty: () => {},
    compositeAndRender: () => {},
  };
  for (const kind of ['background', 'empty', 'allocated', 'outside']) {
    history.clear();
    const background = kind === 'background';
    const target = renderer.createLayer(
      'target',
      background ? { isBackground: true, fillColor: '#204060' } : {}
    );
    if (background) check(!target.hasAllocatedCanvas?.() && target.getPendingFillColor?.(), kind);
    if (kind === 'allocated') target.ctx.clearRect(0, 0, width, height);
    if (kind === 'outside') {
      useSelectionStore.setState({ selectionMask: mask });
      target.ctx.fillRect(0, 0, 1, 1);
    }
    check(await requestClear(cpuOnly), kind + ' clear');
    if (kind === 'empty') check(!target.hasAllocatedCanvas?.(), 'empty allocation');
    const sample = () => Array.from(target.ctx.getImageData(0, 0, 1, 1).data).join();
    const after = kind === 'outside' ? '0,0,0,255' : '0,0,0,0';
    check(sample() === after, kind + ' transparent');
    check(await replayClear(cpuOnly, 'undo', history.undo), kind + ' undo');
    check(sample() === (background ? '32,64,96,255' : after), kind + ' restore');
    check(await replayClear(cpuOnly, 'redo', history.redo), kind + ' redo');
    check(
      sample() === after && !masks.hasMaterializedSelectionImageData(all),
      kind + ' redo pixels'
    );
  }
  console.log('PASS D4/D5 pending background, empty, allocated transparent, outside');
  console.log('PASS: compact and RGBA, 3 clears + 3 undo + 3 redo, full, pending, build gates');
}
