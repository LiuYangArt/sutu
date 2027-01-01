import { getCompactSelectionMaskFromImageData } from '@/stores/compactSelectionMask';

export type ClearRegion = { x: number; y: number; width: number; height: number };

export function clearTiles(region: ClearRegion, size: number) {
  const tiles = [];
  for (let y = Math.floor(region.y / size); y * size < region.y + region.height; y++) {
    for (let x = Math.floor(region.x / size); x * size < region.x + region.width; x++) {
      tiles.push({ x, y });
    }
  }
  return tiles;
}

const limit = 1024;
let scratch: CanvasRenderingContext2D | null = null;

function maskContext(width: number, height: number) {
  if (!scratch) scratch = document.createElement('canvas').getContext('2d');
  if (!scratch) throw new Error('Cannot allocate selection mask context');
  if (scratch.canvas.width !== width) scratch.canvas.width = width;
  if (scratch.canvas.height !== height) scratch.canvas.height = height;
  return scratch;
}

export function prepareClear(mask: ImageData, width: number, height: number) {
  if (mask.width !== width || mask.height !== height || width <= 0 || height <= 0) return null;
  const compact = getCompactSelectionMaskFromImageData(mask);
  if (compact && (compact.docWidth !== width || compact.docHeight !== height)) return null;
  const full = { x: 0, y: 0, width, height };
  const bounds = compact ? compact.bounds : full;
  if (
    !bounds ||
    !Object.values(bounds).every(Number.isSafeInteger) ||
    bounds.width <= 0 ||
    bounds.height <= 0
  )
    return null;
  if (compact?.isFullCanvasSolid) {
    if (
      compact.alpha.length ||
      bounds.x ||
      bounds.y ||
      bounds.width !== width ||
      bounds.height !== height
    )
      return null;
    return {
      region: full,
      full: true,
      binary: true,
      draw: (ctx: CanvasRenderingContext2D) => ctx.clearRect(0, 0, width, height),
    };
  }

  const data = compact ? compact.alpha : mask.data;
  const step = compact ? 1 : 4;
  if (data.BYTES_PER_ELEMENT !== 1 || data.length !== step * bounds.width * bounds.height)
    return null;
  const offset = (x: number, y: number) =>
    ((y - bounds.y) * bounds.width + x - bounds.x) * step + step - 1;
  const x0 = Math.max(0, bounds.x);
  const x1 = Math.min(width, bounds.x + bounds.width);
  const y1 = Math.min(height, bounds.y + bounds.height);
  let left = width,
    top = height,
    right = 0,
    bottom = 0;
  for (let y = Math.max(0, bounds.y); y < y1; y++) {
    let x = x0;
    while (x < x1 && !data[offset(x, y)]) x++;
    if (x >= x1) continue;
    left = Math.min(left, x);
    top = Math.min(top, y);
    bottom = y + 1;
    x = x1;
    while (x > right && !data[offset(x - 1, y)]) x--;
    right = Math.max(right, x);
  }
  if (left >= right || top >= bottom) return null;

  const region = { x: left, y: top, width: right - left, height: bottom - top };
  const w = Math.min(region.width, limit);
  const h = Math.min(region.height, limit);
  // Subpixel sampling can change low alpha bytes when a feathered source is
  // translated or cropped. Preserve the original source geometry for those masks.
  let binary = true;
  for (let i = step - 1; i < data.length; i += step) {
    if (data[i] !== 0 && data[i] !== 255) {
      binary = false;
      break;
    }
  }
  function draw(ctx: CanvasRenderingContext2D) {
    const tmp = maskContext(binary ? w : width, binary ? h : height);
    if (!binary) tmp.clearRect(0, 0, width, height);
    const image = tmp.createImageData(w, h);
    const pixels = image.data;
    ctx.save();
    try {
      ctx.globalCompositeOperation = 'destination-out';
      for (let y = top; y < bottom; y += h) {
        for (let x = left; x < right; x += w) {
          const dw = Math.min(w, right - x);
          const dh = Math.min(h, bottom - y);
          for (let j = 0; j < dh; j++) {
            let src = offset(x, y + j);
            let dest = j * w * 4 + 3;
            for (let i = 0; i < dw; i++, src += step, dest += 4) pixels[dest] = data[src]!;
          }
          if (binary) maskContext(dw, dh);
          tmp.putImageData(image, binary ? 0 : x, binary ? 0 : y, 0, 0, dw, dh);
          if (binary) ctx.drawImage(tmp.canvas, x, y);
        }
      }
      if (!binary) ctx.drawImage(tmp.canvas, 0, 0);
    } finally {
      if (!binary) tmp.canvas.width = 0;
      ctx.restore();
    }
  }
  return {
    region,
    draw,
    binary,
    full: false,
    selected: (x: number, y: number) => data[offset(x, y)] === 255,
  };
}

// Prepare changed binary tiles without touching the authoritative canvas.
// For a solid selection a clear command needs no replacement buffer.
export function stageBinaryTiles(
  before: ImageData,
  region: ClearRegion,
  size: number,
  selected: (x: number, y: number) => boolean
) {
  const tiles: { x: number; y: number; image: ImageData }[] = [];
  for (const coord of clearTiles(region, size)) {
    const x = Math.max(region.x, coord.x * size),
      y = Math.max(region.y, coord.y * size);
    const w = Math.min(region.x + region.width, (coord.x + 1) * size) - x;
    const h = Math.min(region.y + region.height, (coord.y + 1) * size) - y;
    let image: ImageData | undefined;
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        if (!selected(x + i, y + j)) continue;
        if (!image) {
          image = new ImageData(w, h);
          for (let row = 0; row < h; row++) {
            const start = ((y - region.y + row) * region.width + x - region.x) * 4;
            image.data.set(before.data.subarray(start, start + w * 4), row * w * 4);
          }
        }
        const offset = (j * w + i) * 4;
        image.data.fill(0, offset, offset + 4);
      }
    if (image) tiles.push({ x, y, image });
  }
  return tiles;
}
