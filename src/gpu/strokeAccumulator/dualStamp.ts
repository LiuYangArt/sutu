import { forEachScatter } from '@/utils/scatterDynamics';
import type { DualBrushSettings } from '@/stores/tool';
import type { DabInstanceData, TextureDabInstanceData } from '@/gpu/types';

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
