interface StartupTracePayload {
  [key: string]: unknown;
}

function shouldLogStartupTrace(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  try {
    return (
      (window as Window & { __SUTU_STARTUP_TRACE__?: boolean }).__SUTU_STARTUP_TRACE__ === true ||
      window.localStorage.getItem('sutu.startupTrace') === '1'
    );
  } catch {
    return false;
  }
}

function buildStartupTracePayload(payload?: StartupTracePayload): StartupTracePayload {
  return {
    t_ms: Math.round(performance.now() * 100) / 100,
    ...(payload ?? {}),
  };
}

export function logStartupTrace(label: string, payload?: StartupTracePayload): void {
  if (!shouldLogStartupTrace()) {
    return;
  }
  console.info('[startup-trace]', {
    label,
    ...buildStartupTracePayload(payload),
  });
}

export function startStartupTrace(
  label: string,
  payload?: StartupTracePayload
): (extra?: StartupTracePayload) => number {
  const start = performance.now();
  logStartupTrace(`${label}:start`, payload);
  return (extra?: StartupTracePayload) => {
    const durationMs = performance.now() - start;
    logStartupTrace(`${label}:end`, {
      duration_ms: Math.round(durationMs * 100) / 100,
      ...(payload ?? {}),
      ...(extra ?? {}),
    });
    return durationMs;
  };
}
