import { invoke } from '@/platform/adapter';

export async function displayP3Png(ctx: CanvasRenderingContext2D) {
  const { width, height } = ctx.canvas;
  if (width * height > 4096 ** 2 || width > 16384 || height > 16384)
    throw Error('Display P3: maximum 16 Mi pixels, 16384 px/axis');
  const image = ctx.getImageData(0, 0, width, height, { colorSpace: 'srgb' });
  if (image.colorSpace !== 'srgb' || !(image.data instanceof Uint8ClampedArray))
    throw Error('Expected sRGB RGBA8');
  const frame = new Uint8Array(12 + image.data.length);
  frame.set([83, 82, 48, 56]);
  const view = new DataView(frame.buffer);
  view.setUint32(4, width, true);
  view.setUint32(8, height, true);
  frame.set(image.data, 12);
  const output = await invoke<ArrayBuffer>('encode_display_p3', frame);
  if (!(output instanceof ArrayBuffer) || output.byteLength < 64) throw Error('Missing ICC PNG');
  return new Uint8Array(output);
}
