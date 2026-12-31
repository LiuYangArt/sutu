import { LayerRenderer } from '@/utils/layerRenderer';
import {
  captureResizeBands,
  composeBands,
  writeMergeImage,
} from '@/components/Canvas/layerOperations/mergeBands';
export function run(width, height) {
  const start = performance.now();
  const layers = [
    { id: 'a', opacity: 81, blendMode: 'normal' },
    { id: 'b', opacity: 55, blendMode: 'multiply' },
  ];
  let maxRead = 0,
    maxWrite = 0,
    checked = 0;
  function pixels(id, y, h) {
    const p = new ImageData(width, h),
      words = new Uint32Array(p.data.buffer);
    for (let i = 0; i < h; i++) {
      const row = (y + i) % 257;
      if (row < 9) continue;
      words.fill(id === 'a' ? 0xb41157ff : 0x80ffaa11, i * width + row, (i + 1) * width);
      if (row % 3 === 1) words.fill(0xffeadc44, i * width + 120, i * width + 241);
    }
    return p;
  }
  const { sources, result } = composeBands(
    {
      getLayerImageData(id, r) {
        const p = pixels(id, r.y, r.height);
        maxRead = Math.max(maxRead, p.data.length);
        return p;
      },
    },
    width,
    height,
    layers
  );
  // One full reference for the odd shape. At 8K the pattern repeats every 257 lines.
  const period = width === 8192 ? 257 : height;
  const reference = new LayerRenderer(width, period);
  for (const layer of layers) {
    reference.createLayer(layer.id, { ...layer, visible: true, isBackground: false });
    reference.setLayerImageData(layer.id, pixels(layer.id, 0, period));
  }
  reference.setLayerOrder(['a', 'b']);
  const expected = reference.composite().getContext('2d').getImageData(0, 0, width, period).data;
  function verify(id, image) {
    let next = 0;
    writeMergeImage(
      {
        setLayerImageData(_, p, x, y) {
          if (x || y !== next) throw Error('out of order');
          next += p.height;
          maxWrite = Math.max(maxWrite, p.data.length);
          const ref = id === 'merged' ? expected : pixels(id, y, p.height).data;
          for (let row = 0; row < p.height; row++) {
            const offset = (id === 'merged' ? (row + y) % period : row) * width * 4;
            for (let i = 0; i < width * 4; i++)
              if (p.data[row * width * 4 + i] !== ref[offset + i])
                throw Error(
                  [id, y + row, i, p.data[row * width * 4 + i], ref[offset + i]].join('/')
                );
          }
          checked += p.data.length;
        },
      },
      id,
      image
    );
    if (next !== height) throw Error('short write');
  }
  verify('merged', result);
  verify('a', sources[0]);
  verify('b', sources[1]);
  verify('merged', result);
  const resize = captureResizeBands(
    {
      getLayerImageData(id, r) {
        const p = pixels(id, r.y, r.height);
        maxRead = Math.max(maxRead, p.data.length);
        return p;
      },
    },
    width,
    height,
    ['a']
  );
  verify('a', resize[0].imageData);
  if (Math.max(maxWrite, maxRead) > 4194304) throw Error('oversized');
  return {
    width,
    height,
    maxRead,
    maxWrite,
    checked,
    strips: result.strips.length,
    resizePayload: resize[0].imageData.strips.reduce((n, s) => n + s.bytes.length, 0),
    historyPayload: [...sources, result]
      .flatMap((s) => s.strips)
      .reduce((sum, s) => sum + s.bytes.length, 0),
    elapsedMs: performance.now() - start,
  };
}
