// Passive diagnostics for the isolated build only. Never record paths, pixels or error text.
import { APP_IDENTIFIER } from '@/constants/appMeta';
import { BaseDirectory, writeTextFile } from '@/platform/adapter';
import { canParkCanvas } from '@/stores/fileCanvasExport';
import { useAppExitStore } from '@/stores/appExit';

export function observeCandidate() {
  if (APP_IDENTIFIER !== ('com.sutu.tauricandidate' as string)) return;
  const emit = (phase: string) => {
    void writeTextFile('candidate-' + phase + '.txt', phase, {
      baseDir: BaseDirectory.AppConfig,
    }).catch(() => console.warn('Candidate status unavailable'));
  };
  const unsubscribe = useAppExitStore.subscribe(({ phase, errorMessage }) => {
    if (phase === 'saving') emit('saving');
    if (phase === 'error') {
      const category = [
        'Missing PNG',
        'Document changed',
        'not settled',
        'did not produce recovery',
      ].find((label) => errorMessage?.includes(label));
      emit(category?.replaceAll(' ', '-') ?? 'error');
    }
  });
  let attempts = 0;
  const interval = window.setInterval(() => {
    if (canParkCanvas()) {
      window.clearInterval(interval);
      emit('canvas-ready');
    } else if (++attempts === 240) {
      window.clearInterval(interval);
      emit('canvas-timeout');
    }
  }, 250);
  return () => {
    window.clearInterval(interval);
    unsubscribe();
  };
}
