import type {
  InputSessionIngressPathLabel,
  InputSessionOwnerLabel,
  InputSessionSeedStateLabel,
} from './types';

export const STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX = 0.25;
export const STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX = 0.35;

export interface StationaryJitterPoint {
  phase: 'down' | 'move' | 'up' | 'hover';
  source: 'wintab' | 'macnative' | 'pointerevent';
  pressure: number;
  physicalXPx?: number;
  physicalYPx?: number;
  sessionOwner?: InputSessionOwnerLabel;
  ingressPath?: InputSessionIngressPathLabel;
  seedState?: InputSessionSeedStateLabel;
}

export interface StationaryJitterDecision {
  accepted: boolean;
  event:
    | {
        type: 'drop';
        displacementPhysicalPx: number;
        threshold: number;
      }
    | {
        type: 'release';
        displacementPhysicalPx: number;
        threshold: number;
      }
    | null;
}

interface FilterAnchor {
  x: number;
  y: number;
}

function hasPhysicalPosition(point: StationaryJitterPoint): point is StationaryJitterPoint & {
  physicalXPx: number;
  physicalYPx: number;
} {
  return Number.isFinite(point.physicalXPx) && Number.isFinite(point.physicalYPx);
}

export class StationaryJitterFilter {
  private anchor: FilterAnchor | null = null;
  private suppressing = false;

  reset(): void {
    this.anchor = null;
    this.suppressing = false;
  }

  evaluate(point: StationaryJitterPoint): StationaryJitterDecision {
    if (point.phase === 'hover') {
      return { accepted: true, event: null };
    }

    if (point.phase === 'down') {
      if (hasPhysicalPosition(point)) {
        this.anchor = { x: point.physicalXPx, y: point.physicalYPx };
      } else {
        this.anchor = null;
      }
      this.suppressing = false;
      return { accepted: true, event: null };
    }

    if (point.phase === 'up') {
      this.reset();
      return { accepted: true, event: null };
    }

    if (!hasPhysicalPosition(point)) {
      return { accepted: true, event: null };
    }

    if (this.anchor === null) {
      this.anchor = { x: point.physicalXPx, y: point.physicalYPx };
      this.suppressing = false;
      return { accepted: true, event: null };
    }

    const displacementPhysicalPx = Math.hypot(
      point.physicalXPx - this.anchor.x,
      point.physicalYPx - this.anchor.y
    );

    if (!this.suppressing) {
      if (displacementPhysicalPx < STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX) {
        this.suppressing = true;
        return {
          accepted: false,
          event: {
            type: 'drop',
            displacementPhysicalPx,
            threshold: STATIONARY_JITTER_ENTER_RADIUS_PHYSICAL_PX,
          },
        };
      }

      this.anchor = { x: point.physicalXPx, y: point.physicalYPx };
      return { accepted: true, event: null };
    }

    if (displacementPhysicalPx < STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX) {
      return {
        accepted: false,
        event: {
          type: 'drop',
          displacementPhysicalPx,
          threshold: STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX,
        },
      };
    }

    this.suppressing = false;
    this.anchor = { x: point.physicalXPx, y: point.physicalYPx };
    return {
      accepted: true,
      event: {
        type: 'release',
        displacementPhysicalPx,
        threshold: STATIONARY_JITTER_EXIT_RADIUS_PHYSICAL_PX,
      },
    };
  }
}
