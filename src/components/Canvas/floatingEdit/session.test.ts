import { describe, expect, it, vi } from 'vitest';
import type { SelectionSnapshot } from '@/stores/selection';
import type { CanonicalFloatingSnapshot } from './adapters';
import { selectFloatingEditRenderAdapter } from './adapters';
import { FloatingEditSession } from './session';
import { InMemoryFloatingEditTrace } from './trace';

function canvas(width = 4, height = 4): HTMLCanvasElement {
  const value = document.createElement('canvas');
  value.width = width;
  value.height = height;
  return value;
}

function snapshot(): CanonicalFloatingSnapshot {
  const selection = {} as SelectionSnapshot;
  return {
    sessionId: 'floating-1',
    layerId: 'layer-1',
    sourceBounds: { x: 1, y: 2, width: 4, height: 4 },
    currentBounds: { x: 11, y: 14, width: 4, height: 4 },
    localMask: new ImageData(4, 4),
    floatingCanvas: canvas(),
    baseCanvas: canvas(32, 32),
    sourceId: 'source-1',
    selectionAtEntry: selection,
    selectionBefore: selection,
  };
}

function createSession() {
  const render = {
    prepare: vi.fn(),
    present: vi.fn(() => true),
    commit: vi.fn(async () => true),
    release: vi.fn(),
  };
  const history = { begin: vi.fn(), finalize: vi.fn(), rollback: vi.fn() };
  const trace = new InMemoryFloatingEditTrace();
  return { session: new FloatingEditSession({ render, history, trace }), render, history, trace };
}

describe('FloatingEditSession', () => {
  it('selects the CPU adapter only when GPU is unavailable', () => {
    const gpu = createSession().render;
    const cpu = createSession().render;

    expect(selectFloatingEditRenderAdapter({ gpuAvailable: true, gpu, cpu })).toBe(gpu);
    expect(selectFloatingEditRenderAdapter({ gpuAvailable: false, gpu, cpu })).toBe(cpu);
  });
  it('changes Move to Transform without preparing or beginning history twice', () => {
    const { session, render, history, trace } = createSession();
    const first = session.open(snapshot(), 'move');
    const transformed = session.open(snapshot(), 'transform');

    expect(first.bounds).toEqual({ x: 11, y: 14, width: 4, height: 4 });
    expect(transformed.mode).toBe('transform');
    expect(render.prepare).toHaveBeenCalledOnce();
    expect(history.begin).toHaveBeenCalledOnce();
    expect(trace.events.map((event) => event.event)).toEqual(['open', 'mode-transition']);
  });

  it('restores the Move checkpoint when Transform is cancelled', async () => {
    const { session, render, history } = createSession();
    session.open(snapshot(), 'move');
    const transformed = session.open(snapshot(), 'transform');

    const result = await session.close(transformed.handle, 'cancel');

    expect(result.status).toBe('restored');
    expect(session.current()).toMatchObject({ mode: 'move', bounds: snapshot().currentBounds });
    expect(render.release).not.toHaveBeenCalled();
    expect(history.rollback).not.toHaveBeenCalled();
  });

  it('finalizes and releases exactly once when concurrent apply closes race', async () => {
    const { session, render, history } = createSession();
    const opened = session.open(snapshot(), 'move');

    const first = session.close(opened.handle, 'apply');
    const second = session.close(opened.handle, 'apply');
    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'closed', sessionId: 'floating-1' },
      { status: 'closed', sessionId: 'floating-1' },
    ]);

    expect(render.commit).toHaveBeenCalledOnce();
    expect(render.release).toHaveBeenCalledOnce();
    expect(history.finalize).toHaveBeenCalledOnce();
  });

  it('rolls history back and keeps resources on commit failure', async () => {
    const { session, render, history } = createSession();
    render.commit.mockResolvedValue(false);
    const opened = session.open(snapshot(), 'move');

    await expect(session.close(opened.handle, 'apply')).rejects.toThrow('Failed to commit');

    expect(history.rollback).toHaveBeenCalledWith('floating-1');
    expect(render.release).not.toHaveBeenCalled();
    expect(session.current()).not.toBeNull();
  });

  it('rejects an old mode handle after generation changes', async () => {
    const { session } = createSession();
    const move = session.open(snapshot(), 'move');
    session.open(snapshot(), 'transform');

    expect(() => session.preview(move.handle, { kind: 'translate', dx: 2, dy: 3 })).toThrow(
      'stale'
    );
    await expect(session.close(move.handle, 'apply')).resolves.toMatchObject({ status: 'stale' });
  });

  it('commits the latest projective edit instead of an identity translation', async () => {
    const { session, render } = createSession();
    const opened = session.open(snapshot(), 'transform');
    const edit = {
      kind: 'projective' as const,
      quad: [
        { x: 0, y: 0 },
        { x: 5, y: 0 },
        { x: 5, y: 5 },
        { x: 0, y: 5 },
      ],
    };
    const previewed = session.preview(opened.handle, edit);

    await session.close(previewed.handle, 'apply');

    expect(render.commit).toHaveBeenCalledWith(expect.objectContaining({ edit }));
  });
});
