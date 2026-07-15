import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MoveSessionMachine, type MoveSessionResources } from './moveSessionMachine';

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function createResources(overrides: Partial<MoveSessionResources> = {}): MoveSessionResources {
  const width = 4;
  const height = 3;
  return {
    sessionId: 'move-1',
    layerId: 'layer-1',
    sourceBounds: { x: 10, y: 12, width, height },
    localMask: new ImageData(width, height),
    floatingCanvas: createCanvas(width, height),
    baseCanvas: createCanvas(20, 20),
    gpuSourceId: 'gpu-source-1',
    historyEntryId: 'history-entry-1',
    historySnapshotMode: 'gpu',
    cpuBeforeImage: null,
    accumulatedOffset: { dx: 0, dy: 0 },
    canvasWidth: 20,
    canvasHeight: 20,
    revision: 7,
    ...overrides,
  };
}

describe('MoveSessionMachine', () => {
  let machine: MoveSessionMachine;

  beforeEach(() => {
    machine = new MoveSessionMachine();
  });

  it('allows the explicit prepare to floating to dragging to anchoring table', () => {
    const token = machine.beginPreparing({ sessionId: 'move-1', layerId: 'layer-1' });
    expect(machine.getPhase()).toBe('preparing');

    const prepared = machine.completePreparing(token, createResources());
    expect(prepared.status).toBe('active');
    expect(machine.getPhase()).toBe('floating');

    machine.beginGesture('move-1');
    expect(machine.getPhase()).toBe('dragging');

    machine.updateOffset('move-1', { dx: 5, dy: -2 });
    expect(machine.getProjection()?.offsetX).toBe(5);

    machine.endGesture('move-1', { dx: 6, dy: -3 });
    expect(machine.getPhase()).toBe('floating');
    expect(machine.getProjection()?.offsetY).toBe(-3);

    const anchoring = machine.anchorIfActive('external');
    expect(anchoring?.status).toBe('finalizing');
    expect(machine.getPhase()).toBe('anchoring');

    expect(machine.closeAnchored('move-1')).toBe(true);
    expect(machine.getPhase()).toBe('idle');
  });

  it('throws on illegal transitions', () => {
    const token = machine.beginPreparing({ sessionId: 'move-1', layerId: 'layer-1' });
    expect(() => machine.beginGesture('move-1')).toThrow('preparing');
    machine.completePreparing(token, createResources());
    expect(() => machine.beginPreparing({ sessionId: 'move-2', layerId: 'layer-1' })).toThrow(
      'while machine is floating'
    );
    expect(machine.upsertFloating(createResources({ sessionId: 'move-2' })).sessionId).toBe(
      'move-2'
    );
  });

  it('rejects stale prepare callbacks', () => {
    const token = machine.beginPreparing({ sessionId: 'move-1', layerId: 'layer-1' });
    machine.clear('aborted');
    expect(() => machine.completePreparing(token, createResources())).toThrow('stale');
  });

  it('releases owned resources when cleared', () => {
    machine.upsertFloating(createResources());
    const discardHistoryEntry = vi.fn();
    const releaseGpuSource = vi.fn();

    machine.clear('test-clear', { discardHistoryEntry, releaseGpuSource });

    expect(discardHistoryEntry).toHaveBeenCalledWith('history-entry-1');
    expect(releaseGpuSource).toHaveBeenCalledWith('gpu-source-1');
    expect(machine.getProjection()).toBeNull();
    expect(machine.getPhase()).toBe('idle');
  });

  it('keeps anchorIfActive idempotent while finalizing', () => {
    machine.upsertFloating(createResources({ accumulatedOffset: { dx: 3, dy: 4 } }));

    const first = machine.anchorIfActive('first');
    const second = machine.anchorIfActive('second');

    expect(first?.status).toBe('finalizing');
    expect(second?.status).toBe('finalizing');
    expect(second?.offsetX).toBe(3);
    expect(machine.closeAnchored('move-1')).toBe(true);
    expect(machine.anchorIfActive('after-close')).toBeNull();
  });

  it('requires the exact transfer token and ignores stale finalizers', () => {
    machine.upsertFloating(createResources());
    expect(machine.transferToTransform('move-1', 'token-new')).toBeTruthy();
    expect(machine.beginAnchoring('mutation-guard')).toBeNull();
    expect(machine.restoreTransferred('move-1', 'token-old')).toBe(false);
    expect(machine.closeTransferred('move-1', 'token-old')).toBe(false);
    expect(machine.getPhase()).toBe('transferred');
    expect(machine.restoreTransferred('move-1', 'token-new')).toBe(true);
    expect(machine.getPhase()).toBe('floating');
  });

  it('does not let an old handoff token close a newer move session', () => {
    machine.upsertFloating(createResources({ sessionId: 'move-old' }));
    expect(machine.transferToTransform('move-old', 'token-old')).toBeTruthy();
    expect(machine.closeTransferred('move-old', 'token-old')).toBe(true);

    machine.upsertFloating(
      createResources({ sessionId: 'move-new', accumulatedOffset: { dx: 8, dy: 4 } })
    );
    expect(machine.closeTransferred('move-old', 'token-old')).toBe(false);
    expect(machine.restoreTransferred('move-old', 'token-old')).toBe(false);
    expect(machine.getProjection()).toMatchObject({
      sessionId: 'move-new',
      offsetX: 8,
      offsetY: 4,
      status: 'active',
    });
  });
});
