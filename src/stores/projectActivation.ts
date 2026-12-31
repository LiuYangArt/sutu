import { allowSwitchCancellation } from '@/document/switchCancellation';
import type { ProjectDataV2 } from '@/platform/formats/types';
import type { prepareClearUndo } from '@/document/clearHistoryRecovery';
import type { Parked } from './parkedDocument';
import { documentTarget, requireDocumentRecovery, beginHydration } from '@/document/transactions';
import { useDocumentStore } from './document';
import { useHistoryStore } from './history';
import { useViewportStore } from './viewport';
import { useSettingsStore } from './settings';
import { loadCanvasLayerImagesWhenReady } from './fileCanvasExport';
import {
  getDocumentSessionEpoch,
  computeDesktopDocumentFingerprint,
  setLastCleanFileFingerprint,
} from './desktopWorkspaceState';
import { toDesktopDocumentFingerprintInput } from './fileDesktopWorkspace';
import { enqueueDesktopPersistTask } from './desktopPersistenceQueue';
import { updateAutosaveSessionData } from './fileSessionPersistence';
import {
  type OpenPathOptions,
  resolveLoadedDocumentFilePath,
  resolveLoadedDocumentFileFormat,
  normalizeOpenPathOptions,
  layerDataV2ToLayer,
  layerV2ToLoadImagePayload,
  hasLayerImagePayload,
} from './fileStoreUtils';
export function createProjectLoader(clearWebDraftLayerExportCache: () => void) {
  return async function loadProjectDataIntoDocument(
    filePath: string,
    projectData: ProjectDataV2,
    options: OpenPathOptions,
    runtime: 'web' | 'tauri',
    set: (partial: {
      isLoading?: boolean;
      loadingPhase?: 'preparing' | 'rendering' | null;
    }) => void,
    previous?: Parked,
    restoreUndo?: Awaited<ReturnType<typeof prepareClearUndo>>
  ): Promise<boolean> {
    const loadedLayers = projectData.layers.map(layerDataV2ToLayer);
    clearWebDraftLayerExportCache();
    useDocumentStore.getState().reset();
    useHistoryStore.getState().clear();
    const loadEpoch = getDocumentSessionEpoch();
    const owner = documentTarget();
    const activeLayerId = loadedLayers[loadedLayers.length - 1]?.id ?? null;
    const resolvedFilePath = resolveLoadedDocumentFilePath(filePath, options);
    const resolvedFileFormat = resolveLoadedDocumentFileFormat(filePath, options);

    const recordCleanFileBaselineIfEligible = (): void => {
      if (
        runtime !== 'tauri' ||
        options.asUntitled ||
        options.markDocumentDirty ||
        resolvedFilePath === null
      ) {
        return;
      }
      const currentDoc = useDocumentStore.getState();
      if (
        getDocumentSessionEpoch() !== loadEpoch ||
        currentDoc.isDirty ||
        currentDoc.filePath !== resolvedFilePath
      ) {
        return;
      }
      const cleanFingerprint = computeDesktopDocumentFingerprint(
        toDesktopDocumentFingerprintInput(currentDoc),
        loadEpoch
      );
      setLastCleanFileFingerprint(cleanFingerprint);
    };

    const release = beginHydration();
    let cancelled = false;
    const releaseCancel = previous
      ? allowSwitchCancellation(() => {
          if (getDocumentSessionEpoch() !== loadEpoch) return false;
          cancelled = true;
          return true;
        })
      : undefined;
    const checkCancel = () => {
      if (cancelled) throw Error('DOCUMENT_SWITCH_CANCELLED');
    };
    let hydrationStatus: 'loaded' | 'deferred' | 'none' = 'none';
    const stale = () => {
      if (getDocumentSessionEpoch() === loadEpoch) return false;
      set({ isLoading: false, loadingPhase: null });
      return true;
    };
    try {
      useDocumentStore.setState({
        width: projectData.width,
        height: projectData.height,
        dpi: projectData.dpi,
        metadata: {
          sourceIccHex: projectData.metadata?.sourceIccHex,
          documentKind: projectData.metadata?.documentKind ?? 'canvas',
        },
        layers: loadedLayers,
        activeLayerId,
        selectedLayerIds: activeLayerId ? [activeLayerId] : [],
        layerSelectionAnchorId: activeLayerId,
        filePath: resolvedFilePath,
        fileFormat: resolvedFileFormat,
        isDirty: options.markDocumentDirty,
      });

      set({ loadingPhase: 'preparing' });

      useViewportStore
        .getState()
        .requestFitOnNextLayoutIfNeeded(projectData.width, projectData.height);

      // Hidden WebViews can suspend animation frames before the canvas mounts.
      // This wait only yields to layout. Pixel hydration has its own readiness gate.
      if (typeof document === 'undefined' || !document.hidden)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              clearTimeout(timer);
              resolve();
            })
          );
        });
      await new Promise<void>((resolve) => setTimeout(resolve, 100));

      if (stale()) return false;
      checkCancel();
      if (hasLayerImagePayload(projectData.layers)) {
        set({ loadingPhase: 'rendering' });
        hydrationStatus = await loadCanvasLayerImagesWhenReady(
          projectData.layers.map(layerV2ToLoadImagePayload),
          runtime === 'tauri' ? projectData.benchmark?.sessionId : undefined,
          {
            onDeferredHydrated: () => {
              recordCleanFileBaselineIfEligible();
              restoreUndo?.(owner);
            },
            isCurrentDocument: () => getDocumentSessionEpoch() === loadEpoch,
            // Startup must return before React can mount the canvas. Keep the deferred
            // pixel upload in the queue so an immediate close cannot capture blank layers.
            scheduleHydration:
              runtime === 'tauri'
                ? (hydrate) =>
                    enqueueDesktopPersistTask('load', async () => {
                      try {
                        await hydrate();
                      } catch (error) {
                        requireDocumentRecovery(owner);
                        throw error;
                      } finally {
                        release();
                      }
                    })
                : undefined,
          }
        );
      }
      checkCancel();
    } catch (error) {
      release();
      if (!stale()) {
        if (previous) {
          const options = normalizeOpenPathOptions({
            filePathOverride: previous.path,
            fileFormatOverride: previous.format,
            asUntitled: !previous.path,
            markDocumentDirty: previous.dirty,
            trackRecent: false,
            rememberAsLastSaved: false,
            clearUnsavedTemp: false,
          });
          const restored = await loadProjectDataIntoDocument(
            previous.path ?? 'untitled.ora',
            previous.project,
            options,
            runtime,
            set
          );
          if (restored && previous.active)
            useDocumentStore.setState({
              activeLayerId: previous.active,
              selectedLayerIds: [previous.active],
              layerSelectionAnchorId: previous.active,
            });
        } else requireDocumentRecovery(documentTarget());
      }
      throw error;
    } finally {
      releaseCancel?.();
      if (runtime !== 'tauri' || hydrationStatus !== 'deferred') release();
    }
    if (stale()) return false;
    set({ isLoading: false, loadingPhase: null });

    if (runtime === 'tauri') {
      if (hydrationStatus !== 'deferred') {
        restoreUndo?.(owner);
        recordCleanFileBaselineIfEligible();
      }

      if (options.rememberAsLastSaved) {
        await updateAutosaveSessionData((prev) => ({
          ...prev,
          lastSavedPath: filePath,
          hasUnsavedTemp: options.clearUnsavedTemp ? false : prev.hasUnsavedTemp,
        }));
      } else if (options.clearUnsavedTemp) {
        await updateAutosaveSessionData((prev) => ({ ...prev, hasUnsavedTemp: false }));
      }

      if (!options.asUntitled && options.trackRecent) {
        useSettingsStore.getState().addRecentFile(filePath);
      }
    }

    return !stale();
  };
}
