import type { MarchingAntsLodId } from '@/utils/marchingAntsLod';

export interface SelectionOverlayDiag {
  drawMs: number;
  draws: number;
  lodId: MarchingAntsLodId | null;
  contourCount: number;
  pointCount: number;
  pathBuilds: number;
}

export const selectionOverlayDiag: SelectionOverlayDiag = {
  drawMs: 0,
  draws: 0,
  lodId: null,
  contourCount: 0,
  pointCount: 0,
  pathBuilds: 0,
};

export function resetSelectionOverlayDiag(): void {
  Object.assign(selectionOverlayDiag, {
    drawMs: 0,
    draws: 0,
    lodId: null,
    contourCount: 0,
    pointCount: 0,
    pathBuilds: 0,
  });
}
