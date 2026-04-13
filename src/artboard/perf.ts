interface ArtboardPerfPayload {
  [key: string]: unknown;
}

function shouldLogArtboardPerf(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return (
      (window as Window & { __SUTU_ARTBOARD_PERF__?: boolean }).__SUTU_ARTBOARD_PERF__ === true ||
      window.localStorage.getItem('sutu.artboardPerf') === '1'
    );
  } catch {
    return false;
  }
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
