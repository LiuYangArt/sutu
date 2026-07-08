import { getArtboardPersistQueueStats } from '@/artboard/persistQueue';
import { useFileStore } from '@/stores/file';

function isPersistIdle(): boolean {
  const fileState = useFileStore.getState();
  const queueStats = getArtboardPersistQueueStats();

  return (
    !fileState.isSaving && !fileState.isLoading && !queueStats.running && !queueStats.hasPendingJob
  );
}

export async function waitForPersistIdle(pollIntervalMs = 100): Promise<void> {
  while (!isPersistIdle()) {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, pollIntervalMs);
    });
  }
}
