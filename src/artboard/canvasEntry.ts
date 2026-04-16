import { startArtboardPerf } from '@/artboard/perf';
import {
  cloneProjectSnapshot,
  hydrateProjectLayerImages,
  mountCanvasLoadingShellIntoDocument,
  mountProjectShellIntoDocument,
} from '@/artboard/projectBridge';
import type { AppMode, ArtboardCanvasEntryState, ArtboardItemV1 } from '@/artboard/types';
import type { LayerImageLoadPayload, ProjectDataV2 } from '@/platform/formats/types';

interface CanvasHydrationRuntimeState {
  appMode: AppMode;
  linkedSession: { itemId: string } | null;
  canvasHydrationSessionId: string | null;
  managedSnapshots: Record<string, ProjectDataV2>;
}

interface CanvasHydrationRuntimePatch {
  managedSnapshots?: Record<string, ProjectDataV2>;
  canvasEntryState?: ArtboardCanvasEntryState;
  canvasHydrationError?: string | null;
}

export interface ResolvedCanvasProjectData {
  projectData: ProjectDataV2;
  projectFilePath: string | null;
  sourceKind: 'memory' | 'disk';
  layerImagePayloads?: LayerImageLoadPayload[];
  benchmarkSessionId?: string;
}

export function getCanvasHydrationErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return '[artboard] Failed to hydrate canvas layers';
}

export function isCanvasHydrationActive(
  get: () => CanvasHydrationRuntimeState,
  sessionId: string,
  itemId: string
): boolean {
  const state = get();
  return (
    (state.appMode === 'canvas-edit' || state.appMode === 'artboard-inline-edit') &&
    state.canvasHydrationSessionId === sessionId &&
    state.linkedSession?.itemId === itemId
  );
}

export function mountCanvasEntryShell(
  item: ArtboardItemV1,
  filePath: string | null,
  options?: { centerOnLoad?: boolean }
): void {
  mountCanvasLoadingShellIntoDocument({
    width: item.documentSize.width,
    height: item.documentSize.height,
    dpi: item.documentSize.dpi,
    filePath,
    fileFormat: item.source.format,
    centerOnLoad: options?.centerOnLoad,
  });
}

export async function startCanvasHydrationJob(args: {
  get: () => CanvasHydrationRuntimeState;
  set: (partial: CanvasHydrationRuntimePatch) => void;
  sessionId: string;
  item: ArtboardItemV1;
  resolveProjectData: () => Promise<ResolvedCanvasProjectData | null>;
  centerOnLoad?: boolean;
}): Promise<void> {
  const finishEnterPerf = startArtboardPerf('enter canvas total', {
    item_id: args.item.id,
  });

  try {
    const finishLoadPerf = startArtboardPerf('enter canvas project load', {
      item_id: args.item.id,
    });
    const resolved = await args.resolveProjectData();
    finishLoadPerf({
      status: resolved ? 'resolved' : 'missing',
      project_source: resolved?.sourceKind ?? 'missing',
    });

    if (!resolved) {
      if (isCanvasHydrationActive(args.get, args.sessionId, args.item.id)) {
        args.set({
          canvasEntryState: 'failed',
          canvasHydrationError: '[artboard] Missing project snapshot for selected canvas',
        });
      }
      finishEnterPerf({ status: 'failed', reason: 'missing-project-snapshot' });
      return;
    }

    if (!isCanvasHydrationActive(args.get, args.sessionId, args.item.id)) {
      finishEnterPerf({ status: 'skipped', phase: 'project-load' });
      return;
    }

    args.set({
      managedSnapshots: {
        ...args.get().managedSnapshots,
        [args.item.id]: cloneProjectSnapshot(resolved.projectData),
      },
    });

    const finishShellPerf = startArtboardPerf('canvas shell mount', {
      item_id: args.item.id,
      project_source: resolved.sourceKind,
    });
    mountProjectShellIntoDocument(resolved.projectData, {
      filePath: resolved.projectFilePath,
      fileFormat: args.item.source.format,
      markDirty: false,
      centerOnLoad: args.centerOnLoad,
    });
    finishShellPerf({ layer_count: resolved.projectData.layers.length });

    if (!isCanvasHydrationActive(args.get, args.sessionId, args.item.id)) {
      finishEnterPerf({ status: 'skipped', phase: 'shell-mount' });
      return;
    }

    args.set({
      canvasEntryState: 'hydrating-layers',
      canvasHydrationError: null,
    });

    const finishHydratePerf = startArtboardPerf('canvas layer hydrate', {
      item_id: args.item.id,
      project_source: resolved.sourceKind,
    });
    const hydrateResult = await hydrateProjectLayerImages(resolved.projectData, {
      shouldContinue: () => isCanvasHydrationActive(args.get, args.sessionId, args.item.id),
      layerImagePayloads: resolved.layerImagePayloads,
      benchmarkSessionId: resolved.benchmarkSessionId,
    });
    finishHydratePerf({
      status: hydrateResult,
      layer_count: resolved.projectData.layers.length,
    });

    if (
      hydrateResult !== 'loaded' ||
      !isCanvasHydrationActive(args.get, args.sessionId, args.item.id)
    ) {
      finishEnterPerf({ status: 'skipped', phase: 'hydrate' });
      return;
    }

    args.set({
      canvasEntryState: 'ready',
      canvasHydrationError: null,
    });
    finishEnterPerf({
      status: 'success',
      project_source: resolved.sourceKind,
      layer_count: resolved.projectData.layers.length,
    });
  } catch (error) {
    const message = getCanvasHydrationErrorMessage(error);
    if (isCanvasHydrationActive(args.get, args.sessionId, args.item.id)) {
      args.set({
        canvasEntryState: 'failed',
        canvasHydrationError: message,
      });
    }
    console.error('[artboard] canvas hydration failed', error);
    finishEnterPerf({ status: 'failed', error: message });
  }
}
