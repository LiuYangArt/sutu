import { lazy } from 'react';

let canvasModulePromise: Promise<typeof import('./components/Canvas')> | null = null;

function loadCanvasModule(): Promise<typeof import('./components/Canvas')> {
  if (!canvasModulePromise) {
    canvasModulePromise = import('./components/Canvas');
  }
  return canvasModulePromise;
}

export function preloadLazyCanvas(): Promise<void> {
  return loadCanvasModule().then(() => undefined);
}

export const LazyCanvas = lazy(async () => ({
  default: (await loadCanvasModule()).Canvas,
}));

export const LazyToolbar = lazy(async () => ({
  default: (await import('./components/Toolbar')).Toolbar,
}));

export const LazyLeftToolbar = lazy(async () => ({
  default: (await import('./components/SidePanel/LeftToolbar')).LeftToolbar,
}));

export const LazyRightPanel = lazy(async () => ({
  default: (await import('./components/SidePanel/RightPanel')).RightPanel,
}));

export const LazyPanelLayer = lazy(async () => ({
  default: (await import('./components/UI/PanelLayer')).PanelLayer,
}));

export const LazyToastLayer = lazy(async () => ({
  default: (await import('./components/UI/ToastLayer')).ToastLayer,
}));

export const LazyGradientEditorModal = lazy(async () => ({
  default: (await import('./components/GradientEditor/GradientEditorModal')).GradientEditorModal,
}));

export const LazyCommandPalette = lazy(async () => ({
  default: (await import('./components/CommandPalette')).CommandPalette,
}));

export const LazyAppDeferredPanels = lazy(async () => ({
  default: (await import('./components/AppDeferredPanels')).AppDeferredPanels,
}));
