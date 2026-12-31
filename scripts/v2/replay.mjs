// A simulation-only engine clock. Raw ingress and platform timestamps remain untouched.
export function replayMeta(meta, index, seed) {
  const timeUs = 1000000 + index * 18000;
  return {
    ...meta,
    timestampMs: timeUs / 1000,
    hostTimeUs: timeUs,
    deviceTimeUs: timeUs,
    randomSeed: (seed + Math.imul(index + 1, 0x9e3779b1)) >>> 0,
  };
}

export function firstPixelDifference(a, b) {
  if (!a || !b || a.truncated || b.truncated) return null;
  if (a.background !== b.background) return { x: 0, y: 0, left: a.background, right: b.background };
  let i = 0,
    j = 0;
  while (i < a.changed.length || j < b.changed.length) {
    const index = Math.min(a.changed[i] ?? Infinity, b.changed[j] ?? Infinity);
    const left = a.changed[i] === index ? a.changed[i + 1] : a.background;
    const right = b.changed[j] === index ? b.changed[j + 1] : b.background;
    if (left !== right) return { x: index % 8192, y: Math.floor(index / 8192), left, right };
    if (a.changed[i] === index) i += 2;
    if (b.changed[j] === index) j += 2;
  }
  return null;
}

export function compareEngineSamples(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right))
    return { sameEngine: false, engineDifference: null };
  const diff = left.findIndex((point, i) => JSON.stringify(point) !== JSON.stringify(right[i]));
  const engineDifference =
    diff < 0 && left.length !== right.length ? Math.min(left.length, right.length) : diff;
  return {
    engineDifference,
    sameEngine: left.length === 1100 && right.length === 1100 && engineDifference === -1,
  };
}
