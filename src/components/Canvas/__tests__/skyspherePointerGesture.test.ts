import { describe, expect, it } from 'vitest';
import { getCommandDefinitionById } from '@/commands/registry';
import { useViewportStore } from '@/stores/viewport';
import { rotateSkysphereCameraByClientDelta } from '../canvasUi/pointerGestureSession';

describe('skysphere pointer gestures', () => {
  it('registers pointer gesture commands through the unified command registry', () => {
    expect(getCommandDefinitionById('canvas.contextMenu')).not.toBeNull();
    expect(getCommandDefinitionById('view.skysphereOrbit')).not.toBeNull();
  });

  it('rotates the shared skysphere camera from right-drag deltas', () => {
    useViewportStore.setState({
      skysphereCamera: { yaw: 0, pitch: 0 },
      skysphereViewMode: 'sphere',
    });

    rotateSkysphereCameraByClientDelta(10, -5);

    const camera = useViewportStore.getState().skysphereCamera;
    expect(camera.yaw).toBeCloseTo(0.06, 6);
    expect(camera.pitch).toBeCloseTo(-0.03, 6);
  });
});
