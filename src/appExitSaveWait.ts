import { isBoardPersistenceIdle } from '@/artboard/persist/boardPersistence';
import { isDesktopPersistBusy, waitForDesktopPersistIdle } from '@/stores/desktopPersistenceQueue';
import { useFileStore } from '@/stores/file';

function isPersistIdle(): boolean {
  const fileState = useFileStore.getState();
  return (
    !fileState.isSaving &&
    !fileState.isLoading &&
    !isDesktopPersistBusy() &&
    isBoardPersistenceIdle()
  );
}

export async function waitForPersistIdle(pollIntervalMs = 100): Promise<void> {
  await waitForDesktopPersistIdle();
  while (!isPersistIdle()) {
    if (isDesktopPersistBusy()) {
      await waitForDesktopPersistIdle();
      continue;
    }
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, pollIntervalMs);
    });
  }
}
