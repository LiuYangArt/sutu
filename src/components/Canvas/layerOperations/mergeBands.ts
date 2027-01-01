import { compress, decompress } from 'lz4js';
import type { Layer } from '@/stores/document';
import { LayerRenderer } from '@/utils/layerRenderer';

type Strip = { rows: number; encoded: boolean; bytes: Uint8Array };
export type BandImage = { width: number; height: number; strips: Strip[] };
function append(image: BandImage, pixels: ImageData) {
  const data = pixels.data;
  if (image.width !== pixels.width || data.length !== pixels.width * pixels.height * 4)
    throw Error('BAD_MERGE_STRIP');
  const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const packed = compress(raw);
  const encoded = packed.length < raw.length;
  image.strips.push({ rows: pixels.height, encoded, bytes: encoded ? packed : raw });
}
export function writeMergeImage(
  renderer: Pick<LayerRenderer, 'setLayerImageData'>,
  id: string,
  image: BandImage | ImageData
) {
  if (!('strips' in image)) {
    renderer.setLayerImageData(id, image);
    return;
  }
  let y = 0;
  for (const strip of image.strips) {
    const bytes = strip.encoded ? decompress(strip.bytes) : strip.bytes;
    if (bytes.length !== image.width * strip.rows * 4 || y + strip.rows > image.height)
      throw Error('BAD_MERGE_HISTORY');
    const pixels = new ImageData(image.width, strip.rows);
    pixels.data.set(bytes);
    renderer.setLayerImageData(id, pixels, 0, y);
    y += strip.rows;
  }
  if (y !== image.height) throw Error('SHORT_MERGE_HISTORY');
}
export function composeBands(
  renderer: Pick<LayerRenderer, 'getLayerImageData'>,
  width: number,
  height: number,
  layers: Layer[]
) {
  const rows = Math.max(1, Math.min(128, Math.floor(1048576 / width)));
  const empty = (): BandImage => ({ width, height, strips: [] });
  const sources = layers.map(empty),
    result = empty();
  let temp: LayerRenderer | undefined;
  for (let y = 0; y < height; y += rows) {
    const count = Math.min(rows, height - y);
    if (!temp || count !== rows) {
      temp = new LayerRenderer(width, count);
      for (const layer of layers)
        temp.createLayer(layer.id, { ...layer, visible: true, isBackground: false });
      temp.setLayerOrder(layers.map((l) => l.id));
    }
    for (const [i, layer] of layers.entries()) {
      const pixels = renderer.getLayerImageData(layer.id, { x: 0, y, width, height: count });
      if (!pixels || pixels.height !== count) throw Error('MISSING_MERGE_SOURCE');
      append(sources[i]!, pixels);
      temp.setLayerImageData(layer.id, pixels);
    }
    const ctx = temp.composite().getContext('2d');
    if (!ctx) throw Error('MERGE_COMPOSITE_FAILED');
    append(result, ctx.getImageData(0, 0, width, count));
  }
  return { sources, result };
}

// Keep the exact pre-resize bytes. Avoid a full uncompressed ImageData per layer.
export function captureResizeBands(
  renderer: Pick<LayerRenderer, 'getLayerImageData'>,
  width: number,
  height: number,
  ids: string[]
) {
  const rows = Math.max(1, Math.min(128, Math.floor(1048576 / width)));
  return ids.map((layerId) => {
    const imageData: BandImage = { width, height, strips: [] };
    for (let y = 0; y < height; y += rows) {
      const count = Math.min(rows, height - y);
      const pixels = renderer.getLayerImageData(layerId, { x: 0, y, width, height: count });
      if (!pixels || pixels.height !== count) throw Error('MISSING_RESIZE_STRIP');
      append(imageData, pixels);
    }
    return { layerId, imageData };
  });
}
