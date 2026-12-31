// Display-referred sRGB. Red is the fastest varying coordinate (IRIDAS .cube).
export type Edge = 17 | 33 | 65;
export type DisplayTable = { version: 1; space: 'srgb'; edge: Edge; rgba: Uint16Array };
function table(edge: Edge): DisplayTable {
  if (![17, 33, 65].includes(edge)) throw Error('UNSUPPORTED_EDGE');
  return { version: 1, space: 'srgb', edge, rgba: new Uint16Array(edge ** 3 * 4) };
}
// Positive IEEE binary16, limited to the display interval.
function half(v: number) {
  if (!Number.isFinite(v) || v < 0 || v > 1) throw Error('OUT_OF_GAMUT');
  if (v < 2 ** -14) return Math.round(v * 2 ** 24);
  const e = Math.floor(Math.log2(v));
  return (e + 15) * 1024 + Math.round((v / 2 ** e - 1) * 1024);
}
export function luminanceTable(edge: Edge = 33) {
  const result = table(edge);
  const linear = Array.from({ length: edge }, (_, i) => {
    const x = i / (edge - 1);
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  let i = 0;
  for (const b of linear)
    for (const g of linear)
      for (const r of linear) {
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const gray = half(y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055);
        result.rgba[i++] = gray;
        result.rgba[i++] = gray;
        result.rgba[i++] = gray;
        result.rgba[i++] = 15360;
      }
  return result;
}
export function parseDisplayCube(source: string) {
  if (source.length > 16 * 1024 * 1024) throw Error('LIMIT');
  let out: DisplayTable | undefined,
    i = 0;
  const seen = new Set<string>();
  for (const raw of source.split('\n')) {
    const line = raw.split('#', 1)[0]!.trim();
    if (!line) continue;
    if (!i && /^TITLE\s+"[^"]*"$/.test(line)) continue;
    const [tag, ...args] = line.split(/\s+/);
    if (tag === 'LUT_3D_SIZE' && !out && args.length === 1 && /^(17|33|65)$/.test(args[0]!)) {
      out = table(Number(args[0]) as Edge);
      continue;
    }
    if (
      !i &&
      (tag === 'DOMAIN_MIN' || tag === 'DOMAIN_MAX') &&
      !seen.has(tag) &&
      args.length === 3 &&
      args.every((v) => Number(v) === (tag === 'DOMAIN_MIN' ? 0 : 1))
    ) {
      seen.add(tag);
      continue;
    }
    if (!out || i >= out.rgba.length || args.length !== 2) throw Error('INVALID_CUBE');
    for (const token of [tag!, ...args]) {
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(token)) throw Error('INVALID_CUBE');
      out.rgba[i++] = half(Number(token));
    }
    out.rgba[i++] = 15360;
  }
  if (!out || i !== out.rgba.length) throw Error('INVALID_CUBE');
  return out;
}
