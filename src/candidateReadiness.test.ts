import { afterEach, expect, it, vi } from 'vitest';
import { useAppExitStore } from '@/stores/appExit';
import { observeCandidate } from './candidateReadiness';

const state = vi.hoisted(() => ({
  id: 'com.sutu',
  ready: false,
  write: vi.fn(async () => {}),
}));
vi.mock('@/constants/appMeta', () => ({
  get APP_IDENTIFIER() {
    return state.id;
  },
}));
vi.mock('@/platform/adapter', () => ({
  BaseDirectory: { AppConfig: 'config' },
  writeTextFile: state.write,
}));
vi.mock('@/stores/fileCanvasExport', () => ({ canParkCanvas: () => state.ready }));

afterEach(() => {
  vi.useRealTimers();
  useAppExitStore.getState().reset();
  state.write.mockClear();
});

it('keeps the normal identity inert', () => {
  state.id = 'com.sutu';
  expect(observeCandidate()).toBeUndefined();
  useAppExitStore.getState().setSaving();
  expect(state.write).not.toHaveBeenCalled();
});

it('waits for canvas exports and reports only fixed categories', () => {
  vi.useFakeTimers();
  state.id = 'com.sutu.tauricandidate';
  state.ready = false;
  const stop = observeCandidate();
  try {
    vi.advanceTimersByTime(1000);
    expect(state.write).not.toHaveBeenCalled();
    state.ready = true;
    vi.advanceTimersByTime(250);
    useAppExitStore.getState().setSaving();
    useAppExitStore.getState().setError('Missing PNG bytes for private-id');
    expect(state.write.mock.calls).toEqual(
      ['canvas-ready', 'saving', 'Missing-PNG'].map((key) => [
        'candidate-' + key + '.txt',
        key,
        { baseDir: 'config' },
      ])
    );
  } finally {
    stop?.();
  }
  useAppExitStore.getState().setSaving();
  expect(state.write).toHaveBeenCalledTimes(3);
});
