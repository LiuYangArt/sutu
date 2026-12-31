// Independent arithmetic reference for the fixed paint fixture, never used for rendering.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function half(bits) {
  if (!Number.isInteger(bits) || bits < 0 || bits > 65535) throw Error('Expected binary16 bits');
  const e = (bits >>> 10) & 31,
    m = bits & 1023;
  if (e === 31) throw Error('Nonfinite binary16');
  return (bits & 32768 ? -1 : 1) * (e ? 1 + m / 1024 : m / 1024) * 2 ** ((e || 1) - 15);
}

export function paintReference(row) {
  const { x, y, dst } = row;
  if (
    row.scratch !== 'rgba16float' ||
    row.compositeMode !== 'paint' ||
    row.mask !== 0 ||
    row.opacity !== 1 ||
    row.half?.length !== 4 ||
    dst?.length !== 4 ||
    dst[3] !== 255 ||
    !row.applyDither ||
    row.ditherStrength !== 1
  )
    throw Error('Unsupported tile fixture');
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  const dither = bayer[(y % 4) * 4 + (x % 4)] / 16 - 0.5;
  const src = row.half.map(half);
  const alpha = src[3];
  if (!(alpha > 0.0001 && alpha <= 1)) throw Error('Unexpected alpha');
  const beforeQuantization = src
    .slice(0, 3)
    .map((v, i) => v * alpha * 255 + dst[i] * (1 - alpha) + dither);
  return {
    x,
    y,
    src,
    dst,
    dither,
    beforeQuantization,
    nearest: beforeQuantization.map((v) => Math.round(Math.max(0, Math.min(v, 255)))),
  };
}
export function inspect(data) {
  if (!data.firstTile || !data.synthetic || data.operands?.length !== 2)
    throw Error('Missing diagnostic');
  return data.operands.map((row) => {
    const sample = data.layerSamples.find((s) => s.x === row.x && s.y === row.y);
    const reference = paintReference(row);
    return {
      ...reference,
      raw: sample.raw,
      referenceMatches: reference.nearest.every((v, i) => v === sample.raw[i]),
    };
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2)) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const results = inspect(data);
    console.log(
      JSON.stringify(
        { file, engineHash: data.engineHash, batches: data.batches, pixels: data.pixels, results },
        null,
        2
      )
    );
    if (!results.every((r) => r.referenceMatches)) process.exitCode = 1;
  }
}
