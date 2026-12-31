import {
  getCompactSelectionMaskFromImageData as compactOf,
  sampleCompactSelectionAlpha,
} from '@/stores/compactSelectionMask';
const TRANSFORM_CELL_EPSILON = 1e-3;

type TransformQuadTuple = readonly [number, number, number, number, number, number, number, number];

function orient2d(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
  return (px - ax) * (by - ay) - (py - ay) * (bx - ax);
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number
): boolean {
  const e0 = orient2d(ax, ay, bx, by, px, py);
  const e1 = orient2d(bx, by, cx, cy, px, py);
  const e2 = orient2d(cx, cy, ax, ay, px, py);
  const hasNeg =
    e0 < -TRANSFORM_CELL_EPSILON || e1 < -TRANSFORM_CELL_EPSILON || e2 < -TRANSFORM_CELL_EPSILON;
  const hasPos =
    e0 > TRANSFORM_CELL_EPSILON || e1 > TRANSFORM_CELL_EPSILON || e2 > TRANSFORM_CELL_EPSILON;
  return !(hasNeg && hasPos);
}

function pointInQuad(px: number, py: number, quad: TransformQuadTuple): boolean {
  const x0 = quad[0] ?? 0;
  const y0 = quad[1] ?? 0;
  const x1 = quad[2] ?? 0;
  const y1 = quad[3] ?? 0;
  const x2 = quad[4] ?? 0;
  const y2 = quad[5] ?? 0;
  const x3 = quad[6] ?? 0;
  const y3 = quad[7] ?? 0;
  return (
    pointInTriangle(px, py, x0, y0, x1, y1, x3, y3) ||
    pointInTriangle(px, py, x1, y1, x2, y2, x3, y3)
  );
}

function projectPointByHomography(
  matrix: readonly [number, number, number, number, number, number, number, number, number],
  x: number,
  y: number
): { x: number; y: number } | null {
  const wx = (matrix[0] ?? 1) * x + (matrix[1] ?? 0) * y + (matrix[2] ?? 0);
  const wy = (matrix[3] ?? 0) * x + (matrix[4] ?? 1) * y + (matrix[5] ?? 0);
  const wz = (matrix[6] ?? 0) * x + (matrix[7] ?? 0) * y + (matrix[8] ?? 1);
  if (Math.abs(wz) <= 1e-6) return null;
  return { x: wx / wz, y: wy / wz };
}

function sampleBilinearMaskAlpha(mask: ImageData, x: number, y: number): number {
  const width = mask.width;
  const height = mask.height;
  if (width <= 0 || height <= 0) return 0;

  const maxX = Math.max(0, width - 1);
  const maxY = Math.max(0, height - 1);
  const sampleX = Math.max(0, Math.min(maxX, x));
  const sampleY = Math.max(0, Math.min(maxY, y));
  const x0 = Math.floor(sampleX);
  const y0 = Math.floor(sampleY);
  const x1 = Math.min(maxX, x0 + 1);
  const y1 = Math.min(maxY, y0 + 1);
  const tx = sampleX - x0;
  const ty = sampleY - y0;
  const compact = compactOf(mask);
  const read = (xx: number, yy: number) =>
    compact
      ? sampleCompactSelectionAlpha(compact, xx, yy)
      : (mask.data[(yy * width + xx) * 4 + 3] ?? 0);

  const a00 = read(x0, y0);
  const a10 = read(x1, y0);
  const a01 = read(x0, y1);
  const a11 = read(x1, y1);
  const a0 = a00 + (a10 - a00) * tx;
  const a1 = a01 + (a11 - a01) * tx;
  return a0 + (a1 - a0) * ty;
}

function createSolidMaskTexture1x1(device: GPUDevice, label: string, value: number): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Uint8Array([value]), { bytesPerRow: 1 }, [1, 1]);
  return texture;
}

function createSolidTextureUnorm(
  device: GPUDevice,
  label: string,
  size: number,
  rgba: [number, number, number, number],
  extraUsage: GPUTextureUsageFlags = 0
): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [size, size],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | extraUsage,
  });

  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      {
        view: texture.createView(),
        clearValue: {
          r: rgba[0] / 255,
          g: rgba[1] / 255,
          b: rgba[2] / 255,
          a: rgba[3] / 255,
        },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  pass.end();
  device.queue.submit([encoder.finish()]);
  return texture;
}

function createSolidTexture1x1Float(
  device: GPUDevice,
  label: string,
  rgba: [number, number, number, number]
): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Float32Array(rgba), { bytesPerRow: 16 }, [1, 1]);
  return texture;
}

export {
  TRANSFORM_CELL_EPSILON,
  createSolidMaskTexture1x1,
  createSolidTexture1x1Float,
  createSolidTextureUnorm,
  pointInQuad,
  projectPointByHomography,
  sampleBilinearMaskAlpha,
};
