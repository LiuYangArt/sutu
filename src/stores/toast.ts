import { create } from 'zustand';

export type ToastVariant = 'info' | 'error' | 'success';

export type ToastDismissReason = 'timeout' | 'close' | 'action';

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
  dismissOnClick?: boolean;
}

export interface Toast {
  id: string;
  message: string;
  variant: ToastVariant;
  durationMs: number;
  action?: ToastAction;
  dismissible: boolean;
  onDismiss?: (reason: ToastDismissReason) => void;
}

export interface PushToastOptions {
  variant?: ToastVariant;
  durationMs?: number;
  action?: ToastAction;
  dismissible?: boolean;
  onDismiss?: (reason: ToastDismissReason) => void;
}

interface ToastState {
  toasts: Toast[];
  pushToast: (message: string, options?: PushToastOptions) => string;
  removeToast: (id: string, reason?: ToastDismissReason) => void;
  pauseToast: (id: string) => void;
  resumeToast: (id: string) => void;
}

const DEFAULT_DURATION_MS = 2600;
const ACTION_DEFAULT_DURATION_MS = 6000;

interface ToastTimerEntry {
  timerId: ReturnType<typeof window.setTimeout> | null;
  startedAt: number;
  remainingMs: number;
  paused: boolean;
}

const toastTimers = new Map<string, ToastTimerEntry>();

const createToastId = () =>
  `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

function clearToastTimer(id: string): void {
  const entry = toastTimers.get(id);
  if (!entry) return;
  if (entry.timerId !== null) {
    window.clearTimeout(entry.timerId);
  }
  toastTimers.delete(id);
}

function scheduleToastRemoval(
  id: string,
  delayMs: number,
  onExpire: (toastId: string) => void
): void {
  const safeDelay = Math.max(0, delayMs);
  const timerId = window.setTimeout(() => {
    toastTimers.delete(id);
    onExpire(id);
  }, safeDelay);
  toastTimers.set(id, {
    timerId,
    startedAt: Date.now(),
    remainingMs: safeDelay,
    paused: false,
  });
}

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  pushToast: (message, options) => {
    const hasAction = Boolean(options?.action);
    const toast: Toast = {
      id: createToastId(),
      message,
      variant: options?.variant ?? 'info',
      durationMs:
        options?.durationMs ?? (hasAction ? ACTION_DEFAULT_DURATION_MS : DEFAULT_DURATION_MS),
      action: options?.action,
      dismissible: options?.dismissible ?? true,
      onDismiss: options?.onDismiss,
    };

    set((state) => ({ toasts: [...state.toasts, toast] }));

    if (toast.durationMs > 0 && Number.isFinite(toast.durationMs)) {
      scheduleToastRemoval(toast.id, toast.durationMs, (expiredId) => {
        get().removeToast(expiredId, 'timeout');
      });
    }

    return toast.id;
  },
  removeToast: (id, reason = 'close') => {
    clearToastTimer(id);
    const existing = get().toasts.find((toast) => toast.id === id);
    set((state) => ({
      toasts: state.toasts.filter((toast) => toast.id !== id),
    }));
    existing?.onDismiss?.(reason);
  },
  pauseToast: (id) => {
    const entry = toastTimers.get(id);
    if (!entry || entry.paused) return;
    if (entry.timerId !== null) {
      window.clearTimeout(entry.timerId);
    }
    const elapsed = Date.now() - entry.startedAt;
    entry.timerId = null;
    entry.remainingMs = Math.max(200, entry.remainingMs - elapsed);
    entry.paused = true;
  },
  resumeToast: (id) => {
    const entry = toastTimers.get(id);
    if (!entry || !entry.paused) return;
    const stillExists = get().toasts.some((toast) => toast.id === id);
    if (!stillExists) {
      toastTimers.delete(id);
      return;
    }
    scheduleToastRemoval(id, entry.remainingMs, (expiredId) => {
      get().removeToast(expiredId, 'timeout');
    });
  },
}));
