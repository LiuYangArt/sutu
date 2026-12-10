import {
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { useUiInteractionStore } from '@/stores/uiInteraction';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface UseModalDialogOptions {
  isOpen: boolean;
  onClose: () => void;
  disabled?: boolean;
  dismissOnBackdrop?: boolean;
  dismissOnEscape?: boolean;
  onSubmit?: () => void;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  dialogRef: React.RefObject<HTMLElement | null>;
  lockCanvasInput?: boolean;
}

export interface UseModalDialogResult {
  backdropProps: {
    onPointerDown: (event: PointerEvent<HTMLElement>) => void;
    onPointerUp: (event: PointerEvent<HTMLElement>) => void;
    onClick: (event: MouseEvent<HTMLElement>) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  };
  dialogProps: {
    tabIndex: -1;
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  };
}

function isImeConfirmingEvent(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return Boolean(event.nativeEvent.isComposing) || event.keyCode === 229;
}

function isEnterSubmitBlockedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.dataset.modalEnterIgnore === 'true') return true;
  if (target.closest('[data-modal-enter-ignore="true"]')) return true;
  const tagName = target.tagName;
  return tagName === 'TEXTAREA' || tagName === 'SELECT' || tagName === 'BUTTON' || tagName === 'A';
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return true;
  });
}

export function useModalDialog({
  isOpen,
  onClose,
  disabled = false,
  dismissOnBackdrop = true,
  dismissOnEscape = true,
  onSubmit,
  initialFocusRef,
  dialogRef,
  lockCanvasInput = true,
}: UseModalDialogOptions): UseModalDialogResult {
  const pressedOnBackdropRef = useRef(false);
  const pointerDownStartedInsideRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const onSubmitRef = useRef(onSubmit);
  const disabledRef = useRef(disabled);
  const dismissOnEscapeRef = useRef(dismissOnEscape);

  onCloseRef.current = onClose;
  onSubmitRef.current = onSubmit;
  disabledRef.current = disabled;
  dismissOnEscapeRef.current = dismissOnEscape;

  useEffect(() => {
    if (!isOpen) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const { acquireCanvasInputLock, releaseCanvasInputLock } = useUiInteractionStore.getState();

    if (lockCanvasInput) {
      acquireCanvasInputLock();
    }

    const focusTimer = window.setTimeout(() => {
      const target = initialFocusRef?.current;
      if (target && target.isConnected && !target.hasAttribute('disabled')) {
        target.focus();
        return;
      }
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (dialog.contains(document.activeElement)) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length > 0) {
        focusables[0]?.focus();
      } else {
        dialog.focus();
      }
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      if (lockCanvasInput) {
        releaseCanvasInputLock();
      }
      if (previousFocus?.isConnected) {
        previousFocus.focus();
      } else {
        document.querySelector<HTMLElement>('.canvas-container')?.focus();
      }
    };
  }, [dialogRef, initialFocusRef, isOpen, lockCanvasInput]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (disabledRef.current) return;

      if (event.key === 'Escape') {
        if (!dismissOnEscapeRef.current || isImeConfirmingEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last?.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first?.focus();
        }
        return;
      }

      if (event.key === 'Enter' && onSubmitRef.current) {
        if (event.defaultPrevented || isImeConfirmingEvent(event)) return;
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        if (isEnterSubmitBlockedTarget(event.target)) return;
        event.preventDefault();
        onSubmitRef.current();
      }
    },
    [dialogRef]
  );

  const handleBackdropPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    const isBackdrop = event.target === event.currentTarget;
    pressedOnBackdropRef.current = isBackdrop;
    pointerDownStartedInsideRef.current = !isBackdrop;
  }, []);

  const handleBackdropPointerUp = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const shouldDismiss =
        dismissOnBackdrop &&
        !disabledRef.current &&
        pressedOnBackdropRef.current &&
        event.target === event.currentTarget;
      pressedOnBackdropRef.current = false;
      pointerDownStartedInsideRef.current = false;
      if (shouldDismiss) {
        onCloseRef.current();
      }
    },
    [dismissOnBackdrop]
  );

  const handleBackdropClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (!dismissOnBackdrop || disabledRef.current) return;
      if (event.target !== event.currentTarget) return;
      if (pointerDownStartedInsideRef.current) {
        pointerDownStartedInsideRef.current = false;
        return;
      }
      onCloseRef.current();
    },
    [dismissOnBackdrop]
  );

  return {
    backdropProps: {
      onPointerDown: handleBackdropPointerDown,
      onPointerUp: handleBackdropPointerUp,
      onClick: handleBackdropClick,
      onKeyDown: handleKeyDown,
    },
    dialogProps: {
      tabIndex: -1,
      onKeyDown: handleKeyDown,
    },
  };
}
