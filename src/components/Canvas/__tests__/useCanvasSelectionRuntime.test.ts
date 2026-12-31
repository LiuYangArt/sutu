import { documentTarget, sameDocument } from '@/document/transactions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useCanvasSelectionRuntime } from '../canvasRuntime/useCanvasSelectionRuntime';

describe('useCanvasSelectionRuntime floating session guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    delete window.__canvasBeforeLayerMutation;
    delete window.__canvasBeforeSelectionMutation;
  });

  it('anchors floating selection before blur, hidden visibility, and GPU device loss', () => {
    const finalizeFloatingSelectionSession = vi.fn();
    renderHook(() =>
      useCanvasSelectionRuntime({
        hasFloatingSelectionSessionRef: { current: () => true },
        finalizeFloatingSelectionSessionRef: { current: finalizeFloatingSelectionSession },
        selectionAutoFillEnabled: false,
        brushColor: '#000000',
      })
    );

    const device = documentTarget();
    act(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('sutu:gpu-device-lost'));
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(sameDocument(device)).toBe(false);
    expect(documentTarget().deviceEpoch).toBe(device.deviceEpoch + 1);
    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('window-blur');
    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('gpu-device-lost');
    expect(finalizeFloatingSelectionSession).toHaveBeenCalledWith('visibility-hidden');
  });
});
