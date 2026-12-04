import { useToolStore } from '@/stores/tool';
import { decodeBase64ToImageData } from '@/utils/imageUtils';

async function predecodeStartupBrushTextureIfNeeded(): Promise<void> {
  const { brushTexture, setBrushTexture } = useToolStore.getState();
  if (!brushTexture || brushTexture.imageData || !brushTexture.data) {
    return;
  }

  try {
    const imageData = await decodeBase64ToImageData(
      brushTexture.data,
      brushTexture.width,
      brushTexture.height
    );
    const latest = useToolStore.getState().brushTexture;
    if (!latest || latest.id !== brushTexture.id || latest.imageData) {
      return;
    }
    setBrushTexture({ ...latest, imageData });
  } catch (error) {
    console.warn('[startupBrushPreset] Failed to predecode startup brush texture', error);
  }
}

/**
 * Minimal startup brush preparation: decode any persisted active brush texture
 * without importing or loading the full brush library.
 */
export async function prepareStartupBrushRuntime(): Promise<void> {
  await predecodeStartupBrushTextureIfNeeded();
}

/**
 * Background preload of the full brush library after the startup shell has dismissed.
 */
export async function preloadStartupBrushLibrary(): Promise<void> {
  const { useBrushLibraryStore } = await import('@/stores/brushLibrary');
  const brushLibraryStore = useBrushLibraryStore.getState();
  brushLibraryStore.hydrateSelectionFromSettings();
  await brushLibraryStore.loadLibrary();
}

export async function restoreStartupBrushPresetSelection(): Promise<void> {
  await preloadStartupBrushLibrary();
  await predecodeStartupBrushTextureIfNeeded();
}
