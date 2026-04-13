import { lazy } from 'react';

export const LazyCanvas = lazy(async () => ({
  default: (await import('./components/Canvas')).Canvas,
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
