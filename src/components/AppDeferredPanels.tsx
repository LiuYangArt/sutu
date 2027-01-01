import { Suspense, lazy } from 'react';
import type { DocumentKind, ResizeCanvasOptions } from '@/stores/document';
import type { NewFileCreateValues } from './NewFilePanel';
import type { CanvasSizePrefill } from './CanvasSizePanel/CanvasSizePanel';

const DebugPanel = lazy(() => import('./DebugPanel'));
const PatternLibraryPanel = lazy(async () => {
  const module = await import('./PatternLibrary');
  return { default: module.PatternLibraryPanel };
});
const BrushLibraryPanel = lazy(async () => {
  const module = await import('./BrushLibrary');
  return { default: module.BrushLibraryPanel };
});
const CanvasSizePanel = lazy(async () => {
  const module = await import('./CanvasSizePanel');
  return { default: module.CanvasSizePanel };
});
const QuickExportPanel = lazy(async () => {
  const module = await import('./QuickExportPanel');
  return { default: module.QuickExportPanel };
});
const ConfirmUnsavedChangesDialog = lazy(async () => {
  const module = await import('./ConfirmUnsavedChangesDialog');
  return { default: module.ConfirmUnsavedChangesDialog };
});
const NewFilePanel = lazy(async () => {
  const module = await import('./NewFilePanel');
  return { default: module.NewFilePanel };
});

interface AppDeferredPanelsProps {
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

export function AppDeferredPanels({
  showPatternLibrary,
  setShowPatternLibrary,
  showBrushLibrary,
  setShowBrushLibrary,
  showCanvasSizePanel,
  canvasSizePrefill,
  setShowCanvasSizePanel,
  showQuickExportPanel,
  setShowQuickExportPanel,
  showUnsavedChangesDialog,
  setShowUnsavedChangesDialog,
  showNewFilePanel,
  pendingNewDocumentKind,
  setPendingNewDocumentKind,
  setShowNewFilePanel,
  showArtboardNewCanvasPanel,
  setShowArtboardNewCanvasPanel,
  showDebugPanel,
  setShowDebugPanel,
  resizeCanvas,
  saveCurrentDocument,
  docDefaults,
  artboardCanvasDefaults,
  onCreateNewDocument,
  onCreateArtboardCanvas,
  canvas,
}: AppDeferredPanelsProps): JSX.Element {
  return (
    <>
      {showPatternLibrary && (
        <Suspense fallback={null}>
          <PatternLibraryPanel
            isOpen={showPatternLibrary}
            onClose={() => setShowPatternLibrary(false)}
          />
        </Suspense>
      )}
      {showBrushLibrary && (
        <Suspense fallback={null}>
          <BrushLibraryPanel isOpen={showBrushLibrary} onClose={() => setShowBrushLibrary(false)} />
        </Suspense>
      )}
      {showCanvasSizePanel && (
        <Suspense fallback={null}>
          <CanvasSizePanel
            isOpen={showCanvasSizePanel}
            prefill={canvasSizePrefill}
            onClose={() => setShowCanvasSizePanel(false)}
            onApply={async (options) => {
              try {
                if ((await resizeCanvas(options)) !== false) setShowCanvasSizePanel(false);
              } catch (error) {
                console.error('[CanvasSize] Resize failed', error);
              }
            }}
          />
        </Suspense>
      )}
      {showQuickExportPanel && (
        <Suspense fallback={null}>
          <QuickExportPanel
            isOpen={showQuickExportPanel}
            onClose={() => setShowQuickExportPanel(false)}
          />
        </Suspense>
      )}
      {showUnsavedChangesDialog && (
        <Suspense fallback={null}>
          <ConfirmUnsavedChangesDialog
            isOpen={showUnsavedChangesDialog}
            onCancel={() => setShowUnsavedChangesDialog(false)}
            onDontSave={() => {
              setShowUnsavedChangesDialog(false);
              setShowNewFilePanel(true);
            }}
            onSave={async () => {
              const ok = await saveCurrentDocument();
              if (!ok) return;
              setShowUnsavedChangesDialog(false);
              setShowNewFilePanel(true);
            }}
          />
        </Suspense>
      )}
      {showNewFilePanel && (
        <Suspense fallback={null}>
          <NewFilePanel
            isOpen={showNewFilePanel}
            onClose={() => {
              setShowNewFilePanel(false);
              setPendingNewDocumentKind('canvas');
            }}
            defaultValues={docDefaults}
            mode={pendingNewDocumentKind}
            onCreate={onCreateNewDocument}
          />
        </Suspense>
      )}
      {showArtboardNewCanvasPanel && (
        <Suspense fallback={null}>
          <NewFilePanel
            isOpen={showArtboardNewCanvasPanel}
            onClose={() => setShowArtboardNewCanvasPanel(false)}
            defaultValues={artboardCanvasDefaults}
            mode="canvas"
            onCreate={onCreateArtboardCanvas}
          />
        </Suspense>
      )}
      {showDebugPanel && (
        <Suspense fallback={null}>
          <DebugPanel canvas={canvas} onClose={() => setShowDebugPanel(false)} />
        </Suspense>
      )}
    </>
  );
}
