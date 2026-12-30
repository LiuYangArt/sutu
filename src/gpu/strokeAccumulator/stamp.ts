import { patternManager } from '@/utils/patternManager';
import type { GPUDabParams, GPUPatternSettings } from '@/gpu/types';
import type { TextureDabInstanceData, DabInstanceData } from '@/gpu/types';
import { computeSkysphereProjectiveDirtyRect } from '../skysphereProjectiveBounds';
import { extractPatternSettings, hasPatternSettingsChanged } from './utils';
import {
  computeTextureEffectiveRadius,
  hexToRgb,
  normalizeNoiseJitter,
  normalizeNoiseSize,
} from './utils';

interface StampHost {
  active: boolean;
  strokeMode: 'parametric' | 'texture';
  dabsSinceLastFlush: number;
  dualMaskActive: boolean;
  currentRenderScale: number;
  currentNoiseEnabled: boolean;
  currentNoiseSize: number;
  currentNoiseSizeJitter: number;
  currentNoiseDensityJitter: number;
  currentPatternSettings: GPUPatternSettings | null;
  strokeLevelPatternPreviewActive: boolean;
  dirtyRect?: { left: number; top: number; right: number; bottom: number };
  fullPostProcessDirty?: boolean;
  textureAtlas: {
    setTextureSync: (texture: NonNullable<GPUDabParams['texture']>) => boolean;
    setTexture: (texture: NonNullable<GPUDabParams['texture']>) => Promise<void>;
  };
  textureInstanceBuffer: {
    push: (dab: TextureDabInstanceData) => void;
    count: number;
  };
  instanceBuffer: {
    push: (dab: DabInstanceData) => void;
    count: number;
  };
  patternCache: {
    update: (patternId: string | null) => void;
    getTexture: () => GPUTexture | null;
  };
  flushTextureBatch: (deferPost?: boolean) => boolean;
  flushBatch: (deferPost?: boolean) => boolean;
  expandDirtyRectTexture: (x: number, y: number, effectiveRadius: number) => void;
  expandDirtyRect: (x: number, y: number, radius: number, hardness: number) => void;
  expandDirtyRectForRect: (rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }) => void;
  width: number;
  height: number;
}

const MAX_SAFE_BATCH_SIZE = 64;

function syncPatternCache(host: StampHost): void {
  const patternId = host.currentPatternSettings?.patternId;
  if (!patternId) {
    host.patternCache.update(null);
    return;
  }

  if (!patternManager.hasPattern(patternId)) {
    void patternManager.loadPattern(patternId);
  }
  const previousTexture = host.patternCache.getTexture();
  host.patternCache.update(patternId);
  // A stroke-level pattern can arrive between flushes without a settings
  // change. Reprocess earlier dabs once, including the dual blend, so the
  // new pattern does not stop at the current batch rectangle.
  if (
    !host.currentPatternSettings?.textureEachTip &&
    previousTexture !== host.patternCache.getTexture() &&
    host.dirtyRect &&
    host.dirtyRect.right > host.dirtyRect.left &&
    host.dirtyRect.bottom > host.dirtyRect.top
  ) {
    host.fullPostProcessDirty = true;
  }
}

function syncDabNoiseAndPatternState(
  host: StampHost,
  params: GPUDabParams,
  actions: {
    flushOnNoiseChange: () => void;
    flushOnPatternChange: () => void;
  }
): void {
  const nextNoiseEnabled = Boolean(params.noiseEnabled);
  const nextNoiseSize = normalizeNoiseSize(params.noiseSize);
  const nextNoiseSizeJitter = normalizeNoiseJitter(params.noiseSizeJitter);
  const nextNoiseDensityJitter = normalizeNoiseJitter(params.noiseDensityJitter);
  const noiseSettingsChanged =
    nextNoiseSize !== host.currentNoiseSize ||
    nextNoiseSizeJitter !== host.currentNoiseSizeJitter ||
    nextNoiseDensityJitter !== host.currentNoiseDensityJitter;

  if (
    host.dabsSinceLastFlush > 0 &&
    (nextNoiseEnabled !== host.currentNoiseEnabled || noiseSettingsChanged)
  ) {
    actions.flushOnNoiseChange();
    host.dabsSinceLastFlush = 0;
  }

  host.currentNoiseEnabled = nextNoiseEnabled;
  host.currentNoiseSize = nextNoiseSize;
  host.currentNoiseSizeJitter = nextNoiseSizeJitter;
  host.currentNoiseDensityJitter = nextNoiseDensityJitter;

  const nextPatternSettings = extractPatternSettings(params.textureSettings);
  if (hasPatternSettingsChanged(host.currentPatternSettings, nextPatternSettings)) {
    actions.flushOnPatternChange();
    host.dabsSinceLastFlush = 0;
    if (
      host.dirtyRect &&
      host.dirtyRect.right > host.dirtyRect.left &&
      host.dirtyRect.bottom > host.dirtyRect.top
    ) {
      host.fullPostProcessDirty = true;
    }
  }

  host.currentPatternSettings = nextPatternSettings;
  if (
    !host.currentPatternSettings ||
    !host.currentPatternSettings.patternId ||
    host.currentPatternSettings.textureEachTip
  ) {
    host.strokeLevelPatternPreviewActive = false;
  }
  syncPatternCache(host);
}

export function stampStrokeAccumulatorDab(hostInput: unknown, params: GPUDabParams): void {
  const host = hostInput as StampHost;
  if (!host.active) {
    return;
  }

  const rgb = hexToRgb(params.color);
  const scale = host.currentRenderScale;

  if (params.texture) {
    if (host.dabsSinceLastFlush === 0 && host.strokeMode === 'parametric') {
      host.strokeMode = 'texture';
    }

    if (!host.textureAtlas.setTextureSync(params.texture)) {
      void host.textureAtlas.setTexture(params.texture);
      return;
    }

    syncDabNoiseAndPatternState(host, params, {
      flushOnNoiseChange: () => {
        host.flushTextureBatch(host.dualMaskActive);
        host.flushBatch(host.dualMaskActive);
      },
      flushOnPatternChange: () => {
        host.flushTextureBatch(host.dualMaskActive);
      },
    });

    host.textureInstanceBuffer.push({
      x: params.x * scale,
      y: params.y * scale,
      size: params.size * scale,
      roundness: params.roundness ?? 1.0,
      angle: ((params.angle ?? 0) * Math.PI) / 180,
      r: rgb.r / 255,
      g: rgb.g / 255,
      b: rgb.b / 255,
      dabOpacity: params.dabOpacity ?? 1.0,
      flow: params.flow,
      texWidth: params.texture.width,
      texHeight: params.texture.height,
    });

    const effectiveRadius = computeTextureEffectiveRadius(
      params.size,
      params.roundness ?? 1.0,
      params.texture.width,
      params.texture.height
    );
    if (params.surfaceMode === 'skysphere3d' && params.skysphereProjection) {
      host.expandDirtyRectForRect(
        computeSkysphereProjectiveDirtyRect(
          params.x,
          params.y,
          effectiveRadius,
          1.0,
          params.skysphereProjection,
          host.width,
          host.height
        )
      );
    } else {
      host.expandDirtyRectTexture(params.x, params.y, effectiveRadius);
    }
    host.dabsSinceLastFlush += 1;

    if (host.textureInstanceBuffer.count >= MAX_SAFE_BATCH_SIZE) {
      host.flushTextureBatch(host.dualMaskActive);
    }
    return;
  }

  syncDabNoiseAndPatternState(host, params, {
    flushOnNoiseChange: () => {
      host.flushTextureBatch(host.dualMaskActive);
      host.flushBatch(host.dualMaskActive);
    },
    flushOnPatternChange: () => {
      host.flushTextureBatch(host.dualMaskActive);
      host.flushBatch(host.dualMaskActive);
    },
  });

  const radius = params.size / 2;
  const roundness = Math.max(params.roundness ?? 1.0, 0.01);
  const angleRad = ((params.angle ?? 0) * Math.PI) / 180;
  host.instanceBuffer.push({
    x: params.x * scale,
    y: params.y * scale,
    size: radius * scale,
    hardness: params.hardness,
    r: rgb.r / 255,
    g: rgb.g / 255,
    b: rgb.b / 255,
    dabOpacity: params.dabOpacity ?? 1.0,
    flow: params.flow,
    roundness,
    angleCos: Math.cos(angleRad),
    angleSin: Math.sin(angleRad),
  });

  if (params.surfaceMode === 'skysphere3d' && params.skysphereProjection) {
    host.expandDirtyRectForRect(
      computeSkysphereProjectiveDirtyRect(
        params.x,
        params.y,
        radius,
        params.hardness,
        params.skysphereProjection,
        host.width,
        host.height
      )
    );
  } else {
    host.expandDirtyRect(params.x, params.y, radius, params.hardness);
  }
  host.dabsSinceLastFlush += 1;
  if (host.instanceBuffer.count >= MAX_SAFE_BATCH_SIZE) {
    host.flushBatch(host.dualMaskActive);
  }
}
