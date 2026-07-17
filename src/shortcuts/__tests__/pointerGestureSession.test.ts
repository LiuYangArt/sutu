import { describe, expect, it, vi } from 'vitest';
import {
  PointerShortcutGestureSession,
  type PointerClickDragAdapter,
  type PointerGestureCandidate,
} from '@/shortcuts/pointerGestureSession';

interface TestEvent {
  pointerId: number;
  clientX: number;
  clientY: number;
}

interface TestCandidate extends PointerGestureCandidate {
  commandId: string;
}

function ev(pointerId: number, clientX: number, clientY: number): TestEvent {
  return { pointerId, clientX, clientY };
}

function clickCandidate(commandId = 'menu.open'): TestCandidate {
  return { commandId };
}

function dragCandidate(commandId = 'brush.adjust'): TestCandidate {
  return { commandId };
}

function createAdapterMock(beginResult = true) {
  const adapter: PointerClickDragAdapter<TestEvent> = {
    begin: vi.fn(() => beginResult),
    move: vi.fn(),
    end: vi.fn(),
    cancel: vi.fn(),
  };
  return adapter;
}

function createSession(options?: { adapter?: PointerClickDragAdapter<TestEvent> | null }) {
  const executeCommand = vi.fn();
  const resolveAdapter = vi.fn((_commandId: string) => options?.adapter ?? null);
  const session = new PointerShortcutGestureSession<TestEvent, TestCandidate>({
    resolveAdapter,
    executeCommand,
  });
  return { session, executeCommand, resolveAdapter };
}

const THRESHOLD = 30;

describe('pointer shortcut gesture session click/drag disambiguation', () => {
  it.each([0, 29, 30])('executes only the Click when the pointer moves %spx', (distance) => {
    const { session, executeCommand } = createSession();
    session.begin(
      ev(1, 100, 100),
      { click: clickCandidate(), clickDrag: dragCandidate() },
      THRESHOLD
    );

    expect(session.move(ev(1, 100 + distance, 100))).toBe(true);
    expect(session.end(ev(1, 100 + distance, 100))).toBe(true);

    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand).toHaveBeenCalledWith(clickCandidate(), ev(1, 100 + distance, 100));
  });

  it('keeps an exact 2D threshold distance (18x24 = 30px) as a Click', () => {
    const { session, executeCommand, resolveAdapter } = createSession({
      adapter: createAdapterMock(),
    });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    session.move(ev(1, 18, 24));
    session.end(ev(1, 18, 24));

    expect(resolveAdapter).not.toHaveBeenCalled();
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand.mock.calls[0]?.[0]).toEqual(clickCandidate());
  });

  it('activates only the Click Drag at 31px and voids the Click', () => {
    const adapter = createAdapterMock();
    const { session, executeCommand } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    session.move(ev(1, 31, 0));
    session.end(ev(1, 31, 0));

    expect(adapter.begin).toHaveBeenCalledTimes(1);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('never restores the Click after crossing the threshold, even back at the origin', () => {
    const adapter = createAdapterMock();
    const { session, executeCommand } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    session.move(ev(1, 40, 0));
    session.move(ev(1, 0, 0));
    session.end(ev(1, 0, 0));

    expect(adapter.begin).toHaveBeenCalledTimes(1);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('drives adapter begin once, move many times, end once', () => {
    const adapter = createAdapterMock();
    const { session } = createSession({ adapter });
    const down = ev(1, 10, 10);
    session.begin(down, { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    session.move(ev(1, 50, 10));
    session.move(ev(1, 60, 10));
    session.move(ev(1, 70, 10));
    session.end(ev(1, 70, 10));

    expect(adapter.begin).toHaveBeenCalledTimes(1);
    expect(adapter.begin).toHaveBeenCalledWith(down, ev(1, 50, 10));
    expect(adapter.move).toHaveBeenCalledTimes(2);
    expect(adapter.end).toHaveBeenCalledTimes(1);
    expect(adapter.end).toHaveBeenCalledWith(ev(1, 70, 10));
    expect(adapter.cancel).not.toHaveBeenCalled();
  });

  it('executes a one-shot Click Drag command exactly once at threshold crossing', () => {
    const { session, executeCommand, resolveAdapter } = createSession();
    session.begin(ev(1, 0, 0), { click: null, clickDrag: dragCandidate() }, THRESHOLD);

    session.move(ev(1, 31, 0));
    session.move(ev(1, 60, 0));
    session.move(ev(1, 90, 0));
    session.end(ev(1, 90, 0));

    expect(resolveAdapter).toHaveBeenCalledWith('brush.adjust');
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(executeCommand).toHaveBeenCalledWith(dragCandidate(), ev(1, 31, 0));
  });

  it('voids the gesture when only a Click is bound and the threshold is crossed', () => {
    const { session, executeCommand } = createSession();
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: null }, THRESHOLD);

    expect(session.move(ev(1, 45, 0))).toBe(true);
    expect(session.end(ev(1, 45, 0))).toBe(true);

    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('does nothing on pointerup inside the threshold when only a Click Drag is bound', () => {
    const adapter = createAdapterMock();
    const { session, executeCommand } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: null, clickDrag: dragCandidate() }, THRESHOLD);

    expect(session.move(ev(1, 10, 0))).toBe(true);
    expect(session.end(ev(1, 10, 0))).toBe(true);

    expect(adapter.begin).not.toHaveBeenCalled();
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('never falls back to Click when the adapter begin declines', () => {
    const adapter = createAdapterMock(false);
    const { session, executeCommand } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    expect(session.move(ev(1, 40, 0))).toBe(true);
    expect(session.end(ev(1, 40, 0))).toBe(true);

    expect(adapter.begin).toHaveBeenCalledTimes(1);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'lostpointercapture', 'blur'] as const)(
    'cancels the adapter and skips the Click on %s',
    (reason) => {
      const adapter = createAdapterMock();
      const { session, executeCommand } = createSession({ adapter });
      session.begin(
        ev(1, 0, 0),
        { click: clickCandidate(), clickDrag: dragCandidate() },
        THRESHOLD
      );
      session.move(ev(1, 40, 0));

      const cancelled =
        reason === 'blur' ? session.cancelActive(reason) : session.cancel(1, reason);

      expect(cancelled).toBe(true);
      expect(adapter.cancel).toHaveBeenCalledWith(reason);
      expect(adapter.end).not.toHaveBeenCalled();

      session.end(ev(1, 40, 0));
      expect(executeCommand).not.toHaveBeenCalled();
    }
  );

  it('cancels a pending session without executing the Click', () => {
    const { session, executeCommand } = createSession();
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    expect(session.cancel(1, 'pointercancel')).toBe(true);
    expect(session.end(ev(1, 0, 0))).toBe(false);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('lets a second pointer neither take over nor end the active session', () => {
    const adapter = createAdapterMock();
    const { session } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    expect(
      session.begin(
        ev(2, 50, 50),
        { click: clickCandidate(), clickDrag: dragCandidate() },
        THRESHOLD
      )
    ).toBe(false);
    expect(session.move(ev(2, 90, 90))).toBe(false);
    expect(session.end(ev(2, 90, 90))).toBe(false);
    expect(session.cancel(2, 'pointercancel')).toBe(false);

    session.move(ev(1, 40, 0));
    session.end(ev(1, 40, 0));
    expect(adapter.begin).toHaveBeenCalledTimes(1);
    expect(adapter.end).toHaveBeenCalledTimes(1);
  });

  it('reports events of other pointers as not owned', () => {
    const { session } = createSession();
    expect(session.hasActiveSession()).toBe(false);
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: null }, THRESHOLD);

    expect(session.hasActiveSession()).toBe(true);
    expect(session.ownsPointer(1)).toBe(true);
    expect(session.ownsPointer(2)).toBe(false);
    expect(session.move(ev(2, 100, 100))).toBe(false);
  });

  it('refuses to begin without any candidate', () => {
    const { session } = createSession();
    expect(session.begin(ev(1, 0, 0), { click: null, clickDrag: null }, THRESHOLD)).toBe(false);
    expect(session.hasActiveSession()).toBe(false);
  });

  it('cleans up ownership and rethrows with context when adapter begin throws', () => {
    const adapter = createAdapterMock();
    (adapter.begin as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('surface gone');
    });
    const { session } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: clickCandidate(), clickDrag: dragCandidate() }, THRESHOLD);

    expect(() => session.move(ev(1, 40, 0))).toThrowError(
      /Click Drag adapter failed for brush\.adjust during begin: surface gone/
    );
    expect(session.hasActiveSession()).toBe(false);
  });

  it('cleans up ownership and rethrows with context when adapter move throws', () => {
    const adapter = createAdapterMock();
    (adapter.move as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('move exploded');
    });
    const { session } = createSession({ adapter });
    session.begin(ev(1, 0, 0), { click: null, clickDrag: dragCandidate() }, THRESHOLD);
    session.move(ev(1, 40, 0));

    expect(() => session.move(ev(1, 50, 0))).toThrowError(
      /Click Drag adapter failed for brush\.adjust during move: move exploded/
    );
    expect(session.hasActiveSession()).toBe(false);
  });
});
