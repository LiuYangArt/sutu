export type GlobalContextMenuSource =
  | 'layer-panel'
  | 'canvas-transform'
  | 'canvas-selection'
  | 'canvas-spline-anchor';

interface GlobalContextMenuOpenedDetail {
  source: GlobalContextMenuSource;
}

const GLOBAL_CONTEXT_MENU_OPENED_EVENT = 'sutu:context-menu-opened';

export function dispatchGlobalContextMenuOpened(source: GlobalContextMenuSource): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<GlobalContextMenuOpenedDetail>(GLOBAL_CONTEXT_MENU_OPENED_EVENT, {
      detail: { source },
    })
  );
}

export function subscribeGlobalContextMenuOpened(
  currentSource: GlobalContextMenuSource,
  onOpenedByOther: () => void
): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const handler = (event: Event): void => {
    const customEvent = event as CustomEvent<GlobalContextMenuOpenedDetail | undefined>;
    if (customEvent.detail?.source === currentSource) return;
    onOpenedByOther();
  };

  window.addEventListener(GLOBAL_CONTEXT_MENU_OPENED_EVENT, handler);
  return () => {
    window.removeEventListener(GLOBAL_CONTEXT_MENU_OPENED_EVENT, handler);
  };
}
