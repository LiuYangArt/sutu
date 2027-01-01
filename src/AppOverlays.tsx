import { Suspense, type ReactNode } from 'react';
import type { DocumentKind, ResizeCanvasOptions } from '@/stores/document';
import type { NewFileCreateValues } from '@/components/NewFilePanel';
import type { CanvasSizePrefill } from '@/components/CanvasSizePanel/CanvasSizePanel';
import {
  LazyAppDeferredPanels,
  LazyCommandPalette,
  LazyGradientEditorModal,
  LazyPanelLayer,
  LazyToastLayer,
} from './appLazyComponents';
import { FileOpenProgressOverlay } from './FileOpenProgressOverlay';

interface AppOverlaysProps {
  showPatternLibrary: boolean;
  setShowPatternLibrary: (value: boolean | ((previous: boolean) => boolean)) => void;
  showBrushLibrary: boolean;
  setShowBrushLibrary: (value: boolean | ((previous: boolean) => boolean)) => void;
  showCanvasSizePanel: boolean;
  canvasSizePrefill?: CanvasSizePrefill | null;
  setShowCanvasSizePanel: (value: boolean | ((previous: boolean) => boolean)) => void;
  showQuickExportPanel: boolean;
  setShowQuickExportPanel: (value: boolean | ((previous: boolean) => boolean)) => void;
  showUnsavedChangesDialog: boolean;
  setShowUnsavedChangesDialog: (value: boolean | ((previous: boolean) => boolean)) => void;
  showNewFilePanel: boolean;
  pendingNewDocumentKind: DocumentKind;
  setPendingNewDocumentKind: (value: DocumentKind) => void;
  setShowNewFilePanel: (value: boolean | ((previous: boolean) => boolean)) => void;
  showArtboardNewCanvasPanel: boolean;
  setShowArtboardNewCanvasPanel: (value: boolean | ((previous: boolean) => boolean)) => void;
  showDebugPanel: boolean;
  setShowDebugPanel: (value: boolean | ((previous: boolean) => boolean)) => void;
  resizeCanvas: (options: ResizeCanvasOptions) => void | Promise<boolean>;
  saveCurrentDocument: () => Promise<boolean>;
  docDefaults: { width: number; height: number };
  artboardCanvasDefaults: { width: number; height: number };
  onCreateNewDocument: (v: NewFileCreateValues) => void;
  onCreateArtboardCanvas: (v: NewFileCreateValues) => void;
  canvas: HTMLCanvasElement | null;
}

interface LazyOverlaySlotProps {
  children: ReactNode;
}

function LazyOverlaySlot({ children }: LazyOverlaySlotProps): JSX.Element {
  return <Suspense fallback={null}>{children}</Suspense>;
}

export function AppOverlays(props: AppOverlaysProps): JSX.Element {
  return (
    <>
      <FileOpenProgressOverlay />
      <LazyOverlaySlot>
        <LazyPanelLayer />
      </LazyOverlaySlot>
      <LazyOverlaySlot>
        <LazyGradientEditorModal />
      </LazyOverlaySlot>
      <LazyOverlaySlot>
        <LazyCommandPalette />
      </LazyOverlaySlot>
      <LazyOverlaySlot>
        <LazyToastLayer />
      </LazyOverlaySlot>
      <LazyOverlaySlot>
        <LazyAppDeferredPanels {...props} />
      </LazyOverlaySlot>
    </>
  );
}
