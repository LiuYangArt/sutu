import { useToolStore, BrushTexture } from '@/stores/tool';
import { BrushPreset, DEFAULT_TEXTURE_SETTINGS } from '../types';
import { getCachedBrushTexture, loadBrushTexture } from '@/utils/brushLoader';

function createBrushTextureFromPreset(preset: BrushPreset): BrushTexture | undefined {
  if (!preset.hasTexture || !preset.textureWidth || !preset.textureHeight) {
    return undefined;
  }
  const textureId = preset.tipId ?? preset.id;
  const imageData = getCachedBrushTexture(textureId) ?? undefined;

  return {
    id: textureId,
    data: '',
    width: preset.textureWidth,
    height: preset.textureHeight,
    imageData,
    cursorPath: preset.cursorPath ?? undefined,
    cursorBounds: preset.cursorBounds ?? undefined,
    cursorPathLod0: preset.cursorPathLod0 ?? undefined,
    cursorPathLod1: preset.cursorPathLod1 ?? undefined,
    cursorPathLod2: preset.cursorPathLod2 ?? undefined,
    cursorComplexityLod0: preset.cursorComplexityLod0 ?? undefined,
    cursorComplexityLod1: preset.cursorComplexityLod1 ?? undefined,
    cursorComplexityLod2: preset.cursorComplexityLod2 ?? undefined,
  };
}

function preloadDualTextureIfNeeded(texture: BrushTexture | undefined): void {
  if (!texture) return;

  loadBrushTexture(texture.id, texture.width, texture.height)
    .then((imageData) => {
      if (!imageData) return;

      const currentBrushId = useToolStore.getState().dualBrush.brushId;
      if (currentBrushId !== texture.id) return;

      useToolStore.setState((state) => {
        const currentDual = state.dualBrush;
        if (currentDual.brushId !== texture.id || !currentDual.texture) return state;

        return {
          dualBrush: {
            ...currentDual,
            texture: {
              ...currentDual.texture,
              imageData,
            },
          },
        };
      });
    })
    .catch((err) => {
      console.error('[DualBrush] Failed to preload texture (preset apply):', err);
    });
}

export function applyPresetToToolStore(preset: BrushPreset, importedTips: BrushPreset[]): void {
  const toolStore = useToolStore.getState();
  const {
    setBrushSize,
    setBrushHardness,
    setBrushSpacing,
    setBrushRoundness,
    setBrushAngle,
    setBrushOpacity,
    setBrushFlow,
    setBrushTexture,
    clearBrushTexture,
    setTextureEnabled,
    setTextureSettings,
    resetShapeDynamics,
    setShapeDynamicsEnabled,
    setShapeDynamics,
    resetScatter,
    setScatterEnabled,
    setScatter,
    resetColorDynamics,
    setColorDynamicsEnabled,
    setColorDynamics,
    resetTransfer,
    setTransferEnabled,
    setTransfer,
    setWetEdgeEnabled,
    setBuildupEnabled,
    setNoiseEnabled,
    setNoiseSettings,
    resetNoiseSettings,
    resetDualBrush,
    setDualBrushEnabled,
    setDualBrush,
  } = toolStore;

  // Reset Dual Brush first to prevent preset-to-preset leakage
  resetDualBrush();
  setDualBrushEnabled(false);

  setBrushSize(Math.round(preset.diameter));
  setBrushHardness(Math.round(preset.hardness));
  setBrushSpacing(preset.spacing / 100);
  setBrushRoundness(Math.round(preset.roundness));
  setBrushAngle(Math.round(preset.angle));

  // Base Opacity/Flow (reset to defaults when missing to avoid preset-to-preset leakage)
  setBrushOpacity(preset.baseOpacity ?? 1);
  setBrushFlow(preset.baseFlow ?? 1);

  // Reset Photoshop-compatible dynamics panels to avoid leaking state across presets
  resetShapeDynamics();
  setShapeDynamicsEnabled(false);
  resetScatter();
  setScatterEnabled(false);
  resetColorDynamics();
  setColorDynamicsEnabled(false);
  resetTransfer();
  setTransferEnabled(false);
  setWetEdgeEnabled(preset.wetEdgeEnabled === true);
  setBuildupEnabled(preset.buildupEnabled === true);
  resetNoiseSettings();
  if (preset.noiseSettings) {
    setNoiseSettings(preset.noiseSettings);
  }
  setNoiseEnabled(preset.noiseEnabled === true);

  if (preset.shapeDynamicsEnabled === true) {
    if (preset.shapeDynamics) setShapeDynamics(preset.shapeDynamics);
    setShapeDynamicsEnabled(true);
  }
  if (preset.scatterEnabled === true) {
    if (preset.scatter) setScatter(preset.scatter);
    setScatterEnabled(true);
  }
  if (preset.colorDynamicsEnabled === true) {
    if (preset.colorDynamics) setColorDynamics(preset.colorDynamics);
    setColorDynamicsEnabled(true);
  }
  if (preset.transferEnabled === true) {
    if (preset.transfer) setTransfer(preset.transfer);
    setTransferEnabled(true);
  }

  // Apply texture reference if preset has one
  // Note: Texture data is fetched via protocol when needed for rendering
  if (preset.hasTexture && preset.textureWidth && preset.textureHeight) {
    const textureId = preset.tipId ?? preset.id;
    const imageData = getCachedBrushTexture(textureId) ?? undefined;
    const texture: BrushTexture = {
      id: textureId,
      // Data will be fetched via project://brush/{id} when rendering
      data: '', // Empty - not used for rendering anymore
      width: preset.textureWidth,
      height: preset.textureHeight,
      imageData,
      cursorPath: preset.cursorPath ?? undefined,
      cursorBounds: preset.cursorBounds ?? undefined,
      cursorPathLod0: preset.cursorPathLod0 ?? undefined,
      cursorPathLod1: preset.cursorPathLod1 ?? undefined,
      cursorPathLod2: preset.cursorPathLod2 ?? undefined,
      cursorComplexityLod0: preset.cursorComplexityLod0 ?? undefined,
      cursorComplexityLod1: preset.cursorComplexityLod1 ?? undefined,
      cursorComplexityLod2: preset.cursorComplexityLod2 ?? undefined,
    };
    setBrushTexture(texture);
  } else {
    // Clear texture for procedural brushes
    clearBrushTexture();
  }

  // Apply texture settings from preset (Photoshop Texture panel)
  // Enable texture only if preset has textureSettings with a patternId
  // Note: hasTexture indicates sampled brush (tip image), NOT Texture Tab
  const shouldEnableTexture = !!preset.textureSettings?.patternId;

  if (preset.textureSettings) {
    // Use preset's texture settings if available
    setTextureSettings(preset.textureSettings);
  } else {
    // Reset to defaults if preset has no texture settings
    setTextureSettings(DEFAULT_TEXTURE_SETTINGS);
  }

  // Enable texture based on preset's texture settings, not brush tip type
  setTextureEnabled(shouldEnableTexture);

  // Apply dual brush settings from preset (Photoshop Dual Brush panel)
  if (preset.dualBrushSettings?.enabled === true) {
    const dual = preset.dualBrushSettings;

    let secondaryPreset: BrushPreset | null = null;
    let brushIndex: number | null = null;
    if (dual.brushId) {
      const idx = importedTips.findIndex(
        (p) => p.id === dual.brushId || p.sourceUuid === dual.brushId
      );
      if (idx >= 0) {
        secondaryPreset = importedTips[idx] ?? null;
        brushIndex = idx;
      }
    }

    const texture = secondaryPreset ? createBrushTextureFromPreset(secondaryPreset) : undefined;
    const resolvedBrushId = secondaryPreset?.id ?? dual.brushId ?? null;

    setDualBrushEnabled(true);
    setDualBrush({
      enabled: true,
      brushId: resolvedBrushId,
      brushIndex,
      brushName: dual.brushName ?? secondaryPreset?.name ?? null,
      mode: dual.mode,
      flip: dual.flip,
      spacing: dual.spacing,
      scatter: dual.scatter,
      bothAxes: dual.bothAxes,
      count: dual.count,
      roundness: dual.roundness,
      texture,
      sizeRatio: dual.sizeRatio,
    });

    // Preload secondary texture to avoid "first stroke black" issue
    preloadDualTextureIfNeeded(texture);
  }

  toolStore.commitBrushConfigRevision();
}
