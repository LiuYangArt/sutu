import { waitForRecoveryCheckpoint } from '@/document/layerRecovery';
import { documentWriteActive } from '@/document/transactions';
import { isBoardPersistenceIdle } from '@/artboard/persist/boardPersistence';
import { isDesktopPersistBusy, waitForDesktopPersistIdle } from '@/stores/desktopPersistenceQueue';
import { useFileStore } from '@/stores/file';

function isPersistIdle(): boolean {
  const fileState = useFileStore.getState();
  return (
    !documentWriteActive() &&
    !fileState.isSaving &&
    !fileState.isLoading &&
    !isDesktopPersistBusy() &&
    isBoardPersistenceIdle()
  );
}

export async function waitForPersistIdle(pollIntervalMs = 100): Promise<void> {
  await waitForDesktopPersistIdle();
  const started = performance.now();
  for (;;) {
    await waitForRecoveryCheckpoint();
    if (isPersistIdle()) return;
    if (documentWriteActive() && performance.now() - started > 10000)
      throw Error('[AppExit] Document edit has not settled');
    if (isDesktopPersistBusy()) {
      await waitForDesktopPersistIdle();
      continue;
    }
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, pollIntervalMs);
    });
  }
}
