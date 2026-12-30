import { forEachScatter } from '@/utils/scatterDynamics';
import type { DualBrushSettings } from '@/stores/tool';
import type { DabInstanceData, TextureDabInstanceData } from '@/gpu/types';
import { calculateEffectiveRadius } from '@/gpu/types';
import {
  areSkysphereProjectionContextsEqual,
  type SkysphereStrokeProjectionContext,
  type StrokeSurfaceMode,
} from '@/types/skysphere';
import { computeSkysphereProjectiveDirtyRect } from '../skysphereProjectiveBounds';
import { computeTextureEffectiveRadius } from './utils';
import { unionLogicalRects } from './batchWriteback';

export interface DualStampConfig {
  effectiveSize: number;
  roundness: number;
  isSquashedRoundness: boolean;
  scatterSettings: {
    scatter: number;
    scatterControl: 'off';
    bothAxes: boolean;
    count: number;
    countControl: 'off';
    countJitter: number;
  };
}

export function resolveDualStampConfig(
  size: number,
  dualBrush: DualBrushSettings
): DualStampConfig {
  const effectiveSize = Math.max(1, size);
  const roundness = Math.max(0.01, Math.min(1, (dualBrush.roundness ?? 100) / 100));
  const isSquashedRoundness = roundness < 0.999;

  let scatter = dualBrush.scatter ?? 0;
  if (typeof scatter !== 'number') {
    const parsed = parseFloat(String(scatter));
    scatter = Number.isNaN(parsed) ? 0 : parsed;
  }

  return {
    effectiveSize,
    roundness,
    isSquashedRoundness,
    scatterSettings: {
      scatter,
      scatterControl: 'off',
      bothAxes: Boolean(dualBrush.bothAxes),
      count: Math.max(1, dualBrush.count || 1),
      countControl: 'off',
      countJitter: 0,
    },
  };
}

export function runDualScatterStamp(args: {
  x: number;
  y: number;
  strokeAngle: number;
  effectiveSize: number;
  roundness: number;
  isSquashedRoundness: boolean;
  useTexture: boolean;
  textureMeta: { width: number; height: number } | null;
  scale: number;
  scatterSettings: DualStampConfig['scatterSettings'];
  random: () => number;
  shouldAbort: () => boolean;
  onTextureDab: (dab: TextureDabInstanceData) => boolean;
  onParametricDab: (dab: DabInstanceData) => boolean;
  onScatterPoint: (x: number, y: number) => void;
}): void {
  forEachScatter(
    {
      x: args.x,
      y: args.y,
      strokeAngle: args.strokeAngle,
      diameter: args.effectiveSize,
      dynamics: {
        pressure: 1,
        tiltX: 0,
        tiltY: 0,
        rotation: 0,
        direction: 0,
        initialDirection: 0,
        fadeProgress: 0,
      },
    },
    args.scatterSettings,
    (pos) => {
      if (args.shouldAbort()) {
        return;
      }

      const randomAngle = args.random() * 360;
      const angleRad = (randomAngle * Math.PI) / 180;
      if (args.useTexture && args.textureMeta) {
        const keepGoing = args.onTextureDab({
          x: pos.x * args.scale,
          y: pos.y * args.scale,
          size: args.effectiveSize * args.scale,
          roundness: args.roundness,
          angle: angleRad,
          r: 1,
          g: 1,
          b: 1,
          dabOpacity: 1,
          flow: 1,
          texWidth: args.textureMeta.width,
          texHeight: args.textureMeta.height,
        });
        if (!keepGoing) {
          return;
        }
      } else {
        const keepGoing = args.onParametricDab({
          x: pos.x * args.scale,
          y: pos.y * args.scale,
          size: (args.effectiveSize / 2) * args.scale,
          hardness: args.isSquashedRoundness ? 0.98 : 1.0,
          r: 1,
          g: 1,
          b: 1,
          dabOpacity: 1,
          flow: 1,
          roundness: args.roundness,
          angleCos: Math.cos(angleRad),
          angleSin: Math.sin(angleRad),
        });
        if (!keepGoing) {
          return;
        }
      }

      args.onScatterPoint(pos.x, pos.y);
    },
    args.random
  );
}

interface SecondaryStampHost {
  active: boolean;
  dualBrushEnabled: boolean;
  dualBrushMode: DualBrushSettings['mode'] | null;
  dualTextureAtlas: {
    setTextureSync: (texture: NonNullable<DualBrushSettings['texture']>) => boolean;
    setTexture: (texture: NonNullable<DualBrushSettings['texture']>) => Promise<void>;
  };
  currentRenderScale: number;
  fallbackRequest: string | null;
  flush: () => void;
  dualMaskActive: boolean;
  dualPostPending: boolean;
  dirtyRect?: { left: number; top: number; right: number; bottom: number };
  pendingDualBlendRect?: { left: number; top: number; right: number; bottom: number } | null;
  secondaryTextureInstanceBuffer: {
    push: (dab: TextureDabInstanceData) => void;
    count: number;
  };
  secondaryInstanceBuffer: {
    push: (dab: DabInstanceData) => void;
    count: number;
  };
  flushSecondaryBatches: () => boolean;
  expandDualDirtyRect: (x: number, y: number, radius: number) => void;
  expandDualDirtyRectForRect?: (rect: {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }) => void;
  currentSurfaceMode: 'plane' | 'skysphere3d';
  currentSkysphereProjection: SkysphereStrokeProjectionContext | null;
  width: number;
  height: number;
}

const MAX_SAFE_SECONDARY_BATCH_SIZE = 256;

export interface StrokeAccumulatorSecondaryDabArgs {
  x: number;
  y: number;
  size: number;
  dualBrush: DualBrushSettings;
  strokeAngle?: number;
  random?: () => number;
  surfaceMode?: StrokeSurfaceMode;
  skysphereProjection?: SkysphereStrokeProjectionContext | null;
}

export function stampStrokeAccumulatorSecondaryDab(
  hostInput: unknown,
  args: StrokeAccumulatorSecondaryDabArgs
): void {
  const host = hostInput as SecondaryStampHost;
  if (!host.active) return;

  const nextSurfaceMode = args.surfaceMode ?? 'plane';
  const nextProjection = args.skysphereProjection ?? null;
  if (
    nextSurfaceMode !== host.currentSurfaceMode ||
    !areSkysphereProjectionContextsEqual(nextProjection, host.currentSkysphereProjection)
  ) {
    host.flush();
    host.currentSurfaceMode = nextSurfaceMode;
    host.currentSkysphereProjection = nextProjection;
  }

  const random = args.random ?? Math.random;
  const strokeAngle = args.strokeAngle ?? 0;

  host.dualBrushEnabled = true;
  host.dualBrushMode = args.dualBrush.mode;

  const config = resolveDualStampConfig(args.size, args.dualBrush);
  const scale = host.currentRenderScale;
  const useTexture = Boolean(args.dualBrush.texture);
  let dualEffectiveRadius = config.effectiveSize / 2;
  if (useTexture && args.dualBrush.texture) {
    dualEffectiveRadius = computeTextureEffectiveRadius(
      config.effectiveSize,
      config.roundness,
      args.dualBrush.texture.width,
      args.dualBrush.texture.height
    );
  } else {
    const radius = config.effectiveSize / 2;
    const hardness = config.isSquashedRoundness ? 0.98 : 1.0;
    dualEffectiveRadius = calculateEffectiveRadius(radius, hardness);
  }

  if (useTexture && args.dualBrush.texture) {
    if (!host.dualTextureAtlas.setTextureSync(args.dualBrush.texture)) {
      void host.dualTextureAtlas.setTexture(args.dualBrush.texture);
      return;
    }
  }

  runDualScatterStamp({
    x: args.x,
    y: args.y,
    strokeAngle,
    effectiveSize: config.effectiveSize,
    roundness: config.roundness,
    isSquashedRoundness: config.isSquashedRoundness,
    useTexture,
    textureMeta: args.dualBrush.texture
      ? {
          width: args.dualBrush.texture.width,
          height: args.dualBrush.texture.height,
        }
      : null,
    scale,
    scatterSettings: config.scatterSettings,
    random,
    shouldAbort: () => Boolean(host.fallbackRequest),
    onTextureDab: (dab) => {
      host.secondaryTextureInstanceBuffer.push(dab);
      if (!host.dualMaskActive && host.dirtyRect) {
        host.pendingDualBlendRect = unionLogicalRects(host.pendingDualBlendRect, host.dirtyRect);
      }
      host.dualMaskActive = true;

      if (host.secondaryTextureInstanceBuffer.count < MAX_SAFE_SECONDARY_BATCH_SIZE) {
        return true;
      }

      const didFlush = host.flushSecondaryBatches();
      if (didFlush) {
        host.dualPostPending = true;
      }
      return !host.fallbackRequest;
    },
    onParametricDab: (dab) => {
      host.secondaryInstanceBuffer.push(dab);
      if (!host.dualMaskActive && host.dirtyRect) {
        host.pendingDualBlendRect = unionLogicalRects(host.pendingDualBlendRect, host.dirtyRect);
      }
      host.dualMaskActive = true;

      if (host.secondaryInstanceBuffer.count < MAX_SAFE_SECONDARY_BATCH_SIZE) {
        return true;
      }

      const didFlush = host.flushSecondaryBatches();
      if (didFlush) {
        host.dualPostPending = true;
      }
      return !host.fallbackRequest;
    },
    onScatterPoint: (scatterX, scatterY) => {
      if (
        host.currentSurfaceMode === 'skysphere3d' &&
        host.currentSkysphereProjection &&
        host.expandDualDirtyRectForRect
      ) {
        host.expandDualDirtyRectForRect(
          computeSkysphereProjectiveDirtyRect(
            scatterX,
            scatterY,
            dualEffectiveRadius,
            1.0,
            host.currentSkysphereProjection,
            host.width,
            host.height
          )
        );
      } else {
        host.expandDualDirtyRect(scatterX, scatterY, dualEffectiveRadius);
      }
    },
  });
}
