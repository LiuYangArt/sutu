interface ArtboardPerfPayload {
  [key: string]: unknown;
}

function shouldLogArtboardPerf(): boolean {
  return typeof window !== 'undefined' && import.meta.env.DEV;
}

export function startArtboardPerf(
  label: string,
  payload?: ArtboardPerfPayload
): (extra?: ArtboardPerfPayload) => number {
  const start = performance.now();
  return (extra?: ArtboardPerfPayload) => {
    const durationMs = performance.now() - start;
    if (shouldLogArtboardPerf()) {
      console.info('[artboard-perf]', {
        label,
        duration_ms: Math.round(durationMs * 100) / 100,
        ...(payload ?? {}),
        ...(extra ?? {}),
      });
    }
    return durationMs;
  };
}
