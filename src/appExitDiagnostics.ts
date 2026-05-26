import { isTauriRuntime } from '@/platform/runtime';

export function logAppExitEvent(message: string): void {
  if (!isTauriRuntime()) return;
  void import('@/platform/adapter')
    .then((adapter) => adapter.invoke?.('log_frontend_event', { message }))
    .catch((error) => {
      console.warn('[AppExit] Failed to write backend diagnostic log', error);
    });
}
