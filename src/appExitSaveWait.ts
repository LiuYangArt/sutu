import { isBoardPersistenceIdle } from '@/artboard/persist/boardPersistence';
import { useFileStore } from '@/stores/file';

function isPersistIdle(): boolean {
  const fileState = useFileStore.getState();
  return !fileState.isSaving && !fileState.isLoading && isBoardPersistenceIdle();
}

export async function waitForPersistIdle(pollIntervalMs = 100): Promise<void> {
  while (!isPersistIdle()) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, pollIntervalMs);
    });
  }
}
