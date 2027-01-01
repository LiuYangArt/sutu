// Midpoint estimate. Retain every probe for audit and use the narrowest bracket.
export function calibrate(probes) {
  if (probes.length < 8) throw Error('Insufficient clock probes');
  let previous = 0;
  const samples = probes.map(({ startUs, endUs, nativeUs }) => {
    if (
      ![startUs, endUs, nativeUs].every((x) => Number.isSafeInteger(x) && x > 0) ||
      endUs < startUs ||
      nativeUs < previous
    )
      throw Error('Invalid monotonic clock');
    previous = nativeUs;
    return {
      offsetUs: Math.round(nativeUs - (startUs + endUs) / 2),
      errorUs: Math.ceil((endUs - startUs) / 2) + 1000,
    };
  });
  const best = samples.reduce((a, b) => (a.errorUs <= b.errorUs ? a : b));
  return { ...best, probes };
}
export async function probeClock(runtime) {
  const read =
    runtime === 'electron'
      ? () => window.sutuDesktop.clock()
      : async () => (await import('/src/platform/adapter/index.ts')).invoke('v2_monotonic_us');
  const probes = [];
  for (let i = 0; i < 16; i++) {
    const startUs = Math.round(performance.now() * 1000);
    const value = await read();
    const [nativeUs, tickUs, afterUs] = Array.isArray(value) ? value : [value, value, value];
    probes.push({
      startUs,
      nativeUs,
      tickUs,
      afterUs,
      endUs: Math.round(performance.now() * 1000),
    });
  }
  return calibrate(probes);
}

// GetTickCount64 resolution is commonly 10–16 ms. Keep the uncertainty explicit.
export function tickCalibration(probes) {
  const intervals = probes.map(({ nativeUs, tickUs, afterUs }) => {
    if (
      ![nativeUs, tickUs, afterUs].every((x) => Number.isSafeInteger(x) && x > 0) ||
      afterUs < nativeUs
    )
      throw Error('Invalid tick bracket');
    return [nativeUs - tickUs - 16000, afterUs - tickUs + 16000];
  });
  const low = Math.max(...intervals.map((x) => x[0])),
    high = Math.min(...intervals.map((x) => x[1]));
  if (!intervals.length || low > high) throw Error('Incompatible tick clocks');
  return {
    driverOffsetUs: Math.round((low + high) / 2),
    driverErrorUs: Math.ceil((high - low) / 2) + 1000,
  };
}
