import {
  prepareClear,
  clearTiles,
} from '../src/components/Canvas/layerOperations/clearSelectionCpu';
import * as masks from '../src/stores/compactSelectionMask';
import { useHistoryStore, createHistoryEntryId } from '../src/stores/history';

function canvas(w: number, h: number) {
  const surface = document.createElement('canvas');
  surface.width = w;
  surface.height = h;
  return surface.getContext('2d')!;
}

export function run(mode = 'baseline', size = '6000') {
  const n = Number(size);
  const layers = Array.from({ length: 3 }, () => canvas(n, n));
  const ctx = layers[1];
  for (const layer of layers) layer.fillRect(0, 0, n, n);
  const history = useHistoryStore.getState();
  for (const [x, y] of [
    [512, 512],
    [500, 512],
    [500, 500],
  ]) {
    const samples: number[][] = [];
    for (let i = -5; i < 30; i++) {
      useHistoryStore.setState({ undoStack: [], redoStack: [] });
      ctx.fillStyle = '#8642bb80';
      ctx.clearRect(x, y, 1000, 1000);
      ctx.fillRect(x, y, 1000, 1000);
      const mask = masks.createLazySelectionImageData(
        masks.createCompactSelectionMask(
          n,
          n,
          { x, y, width: 1000, height: 1000 },
          new Uint8Array(1000000).fill(255)
        )
      );
      const start = performance.now();
      const operation = mode === 'local' ? prepareClear(mask, n, n) : null;
      const plan = operation?.region;
      if (mode === 'local' && !plan) throw Error('Missing local operation');
      const region = plan ?? { x: 0, y: 0, width: n, height: n };
      const beforeImage = ctx.getImageData(region.x, region.y, region.width, region.height);
      const read = performance.now();
      const tmp = operation ? null : canvas(n, n);
      tmp?.putImageData(masks.toNativeImageData(mask), 0, 0);
      const prepared = performance.now();
      if (operation) operation.draw(ctx);
      else if (tmp) {
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.drawImage(tmp.canvas, 0, 0);
        ctx.restore();
      }
      const draw = performance.now();
      history.pushStroke({
        layerId: 'target',
        entryId: createHistoryEntryId('clear-selection'),
        snapshotMode: 'cpu',
        beforeImage,
        snapshotRegion: plan,
        transferBeforeImage: !!plan,
      });
      const end = performance.now();
      if (
        ctx.getImageData(x, y, 1, 1).data[3] ||
        !ctx.getImageData(x - 1, y, 1, 1).data[3] ||
        useHistoryStore.getState().undoStack.length !== 1 ||
        masks.hasMaterializedSelectionImageData(mask) !== !plan
      )
        throw Error('D1 mismatch');
      if (tmp) tmp.canvas.width = 0;
      if (
        plan &&
        (beforeImage.data.length !== 4000000 ||
          clearTiles(plan, 512).length !== (x === 512 ? 4 : y === 512 ? 6 : 9))
      )
        throw Error('region');
      if (i >= 0)
        samples.push([read - start, prepared - read, draw - prepared, end - draw, end - start]);
    }
    const stats = samples[0].map((_, j) => {
      const sorted = samples.map((row) => row[j]).sort((a, b) => a - b);
      return [sorted[14], sorted[28]].map((v) => v.toFixed(1));
    });
    console.log(JSON.stringify({ mode, n, x, y, stats }));
  }
}
