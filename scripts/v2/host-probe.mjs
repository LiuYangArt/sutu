import { probeClock } from './clock.mjs';
// Loaded only by the local smoke launchers.
export async function probe(runtime) {
  try {
    const { useTabletStore } = await import('/src/stores/tablet.ts');
    const { getRuntimeKind } = await import('/src/platform/runtime.ts');
    const backend = navigator.platform.startsWith('Mac') ? 'macnative' : 'wintab';
    let state;
    for (let i = 0; i < 250; i++) {
      const { requestedBackend, activeBackend, isStreaming, status } = useTabletStore.getState();
      const canvas = document.querySelector('[data-testid="main-canvas"]');
      state = {
        runtime: getRuntimeKind(),
        requestedBackend,
        activeBackend,
        isStreaming,
        status,
        width: canvas?.width,
        height: canvas?.height,
        node: typeof window.require,
      };
      if (canvas?.width && isStreaming) {
        const ok =
          state.runtime === runtime &&
          requestedBackend === backend &&
          activeBackend === backend &&
          state.node === 'undefined';
        const clock = await probeClock(runtime);
        return { ...state, ok, clock };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { ...state, ok: false };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}
