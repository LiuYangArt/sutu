import { isToneTool } from '@/utils/toneStroke';
import { useEffect } from 'react';
import { supportsTemporaryEyedropper, useToolStore, type ToolType } from '@/stores/tool';

function isAltKeyEvent(e: KeyboardEvent): boolean {
  return e.code === 'AltLeft' || e.code === 'AltRight' || e.key === 'Alt' || e.key === 'AltGraph';
}

/**
 * Hook to handle Alt+Eyedropper temporary tool switching.
 *
 * When Alt is pressed while using brush or eraser:
 * - Calls onBeforeSwitch callback (to finish current stroke)
 * - Switches to eyedropper tool
 * - Restores original tool when Alt is released
 *
 * This hook must be registered FIRST among keyboard listeners
 * to capture the initial keydown event (repeat: false).
 *
 * @param previousToolRef - Ref to store the previous tool for restoration
 * @param onBeforeSwitch - Optional callback called before switching to eyedropper (e.g., to finish current stroke)
 */
export function useAltEyedropper(
  previousToolRef: React.RefObject<ToolType | null>,
  onBeforeSwitch?: () => void | Promise<void>
): void {
  useEffect(() => {
    const mutablePreviousToolRef = previousToolRef as React.MutableRefObject<ToolType | null>;
    const listenerOptions: AddEventListenerOptions = { capture: true };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isAltKeyEvent(e) || e.repeat) return;
      const store = useToolStore.getState();
      if (isToneTool(store.currentTool)) {
        e.preventDefault();
        store.setToneInverted(true);
        return;
      }
      if (!supportsTemporaryEyedropper(store.currentTool)) return;
      e.preventDefault();
      // Texture lasso cancels itself when the temporary tool switch occurs.
      if (store.currentTool !== 'texture-lasso') {
        onBeforeSwitch?.();
      }
      mutablePreviousToolRef.current = store.currentTool;
      store.setTool('eyedropper');
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!isAltKeyEvent(e)) return;
      const store = useToolStore.getState();
      if (store.toneInverted) store.setToneInverted(false);
      const previousTool = mutablePreviousToolRef.current;
      if (!previousTool) return;
      if (store.currentTool === 'eyedropper') {
        store.setTool(previousTool);
      }
      mutablePreviousToolRef.current = null;
    };

    const clearInversion = () => {
      const store = useToolStore.getState();
      if (store.toneInverted) store.setToneInverted(false);
    };
    window.addEventListener('blur', clearInversion);
    window.addEventListener('keydown', handleKeyDown, listenerOptions);
    window.addEventListener('keyup', handleKeyUp, listenerOptions);
    return () => {
      window.removeEventListener('blur', clearInversion);
      window.removeEventListener('keydown', handleKeyDown, listenerOptions);
      window.removeEventListener('keyup', handleKeyUp, listenerOptions);
    };
  }, [previousToolRef, onBeforeSwitch]);
}

// Export for testing - allows creating mock keyboard events
export function createAltKeyEvent(
  type: 'keydown' | 'keyup',
  options: { repeat?: boolean; code?: 'AltLeft' | 'AltRight' | ''; key?: 'Alt' | 'AltGraph' } = {}
): KeyboardEvent {
  return new KeyboardEvent(type, {
    code: options.code ?? 'AltLeft',
    key: options.key ?? 'Alt',
    repeat: options.repeat ?? false,
    bubbles: true,
    cancelable: true,
  });
}
