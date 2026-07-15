import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TransformSessionState } from '@/types/transform';
import { createDefaultWarpStateFromQuad, createQuadFromBounds } from '../transformMath';
import { TransformOverlay } from '../TransformOverlay';

function createSession(): TransformSessionState {
  const sourceBounds = { x: 10, y: 12, width: 24, height: 18 };
  const quad = createQuadFromBounds(sourceBounds);
  const warp = createDefaultWarpStateFromQuad(quad);
  return {
    sessionId: 'selection-preview',
    targetLayerIds: ['layer-1'],
    sourceBounds,
    quad,
    warp,
    warpControlPoints: warp.anchors,
    pivot: { x: 22, y: 21 },
    modeLock: 'auto',
    linkEnabled: true,
    undoStack: [],
    redoStack: [],
    selectionProfile: 'soft-irregular',
    selectionBefore: null,
    entryTool: 'lasso',
  };
}

describe('TransformOverlay', () => {
  it('renders selection previews as closed marching-ant contours', () => {
    const { container } = render(
      <TransformOverlay
        session={createSession()}
        scale={1}
        offsetX={0}
        offsetY={0}
        previewSelectionPaths={[
          [
            { x: 10, y: 12 },
            { x: 34, y: 12 },
            { x: 22, y: 30 },
          ],
        ]}
      />
    );

    const contour = container.querySelector('polygon[stroke-dasharray="4 4"]');
    expect(contour).not.toBeNull();
    expect(contour?.getAttribute('points')).toBe('10,12 34,12 22,30');
  });
});
