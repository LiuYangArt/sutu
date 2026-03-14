import { useBrushLibraryStore } from '@/stores/brushLibrary';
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

export async function restoreStartupBrushPresetSelection(): Promise<void> {
  const brushLibraryStore = useBrushLibraryStore.getState();
  brushLibraryStore.hydrateSelectionFromSettings();
  await brushLibraryStore.loadLibrary();
  await predecodeStartupBrushTextureIfNeeded();
}
