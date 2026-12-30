import { isTauriRuntime } from '@/platform/runtime';

export async function logAppExitEvent(message: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await import('@/platform/adapter')
    .then((adapter) => adapter.invoke?.('log_frontend_event', { message }))
    .catch((error) => {
      console.warn('[AppExit] Failed to write backend diagnostic log', error);
    });
}
