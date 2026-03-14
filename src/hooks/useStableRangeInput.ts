import { useCallback, useEffect, useRef } from 'react';

interface UseStableRangeInputOptions {
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onValueChange: (value: number) => void;
  onValueCommit?: (value: number) => void;
}

type RangeDragMode = 'thumb' | 'track';

interface ActiveRangeDragSession {
  pointerId: number;
  rect: DOMRect;
  mode: RangeDragMode;
  startClientX: number;
  startValue: number;
}

const DEFAULT_RANGE_THUMB_HIT_WIDTH = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function countStepDecimals(step: number): number {
  if (!Number.isFinite(step)) return 0;
  const normalized = step.toString().toLowerCase();
  if (normalized.includes('e-')) {
    const exponent = Number.parseInt(normalized.split('e-')[1] ?? '0', 10);
    return Number.isFinite(exponent) ? exponent : 0;
  }
  const decimal = normalized.split('.')[1];
  return decimal ? decimal.length : 0;
}

function snapToStep(rawValue: number, min: number, max: number, step?: number): number {
  const clamped = clamp(rawValue, min, max);
  if (!step || !Number.isFinite(step) || step <= 0) return clamped;
  const steps = Math.round((clamped - min) / step);
  const snapped = min + steps * step;
  const precision = countStepDecimals(step);
  return clamp(Number(snapped.toFixed(precision)), min, max);
}

export function useStableRangeInput({
  min,
  max,
  step,
  disabled,
  onValueChange,
  onValueCommit,
}: UseStableRangeInputOptions): {
  inputRef: React.RefObject<HTMLInputElement>;
  events: {
    onPointerDown: (event: React.PointerEvent<HTMLInputElement>) => void;
    onPointerUp: (event: React.PointerEvent<HTMLInputElement>) => void;
    onPointerCancel: (event: React.PointerEvent<HTMLInputElement>) => void;
    onLostPointerCapture: (event: React.PointerEvent<HTMLInputElement>) => void;
  };
} {
  const inputRef = useRef<HTMLInputElement>(null);
  const activeSessionRef = useRef<ActiveRangeDragSession | null>(null);
  const configRef = useRef({ min, max, step, disabled, onValueChange, onValueCommit });

  useEffect(() => {
    configRef.current = { min, max, step, disabled, onValueChange, onValueCommit };
  }, [disabled, max, min, onValueChange, onValueCommit, step]);

  const emitValueFromClientX = useCallback((clientX: number) => {
    const input = inputRef.current;
    if (!input) return;
    const session = activeSessionRef.current;
    const rect = session?.rect ?? input.getBoundingClientRect();
    const {
      min: currentMin,
      max: currentMax,
      step: currentStep,
      onValueChange: emitValue,
    } = configRef.current;

    if (!(rect.width > 0) || currentMax <= currentMin) {
      emitValue(currentMin);
      return;
    }

    let rawValue: number;
    if (session?.mode === 'thumb') {
      const deltaRatio = (clientX - session.startClientX) / rect.width;
      rawValue = session.startValue + deltaRatio * (currentMax - currentMin);
    } else {
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      rawValue = currentMin + ratio * (currentMax - currentMin);
    }

    emitValue(snapToStep(rawValue, currentMin, currentMax, currentStep));
  }, []);

  const finishDrag = useCallback((pointerId?: number) => {
    const session = activeSessionRef.current;
    const input = inputRef.current;
    if (!session || !input) return;
    if (typeof pointerId === 'number' && session.pointerId !== pointerId) return;

    activeSessionRef.current = null;
    try {
      input.releasePointerCapture(session.pointerId);
    } catch {
      // Ignore pointer release failures on platform/browser edge cases.
    }

    const committedValue = Number(input.value);
    if (Number.isFinite(committedValue)) {
      configRef.current.onValueCommit?.(committedValue);
    }
  }, []);

  useEffect(() => {
    const handleWindowPointerMove = (event: PointerEvent): void => {
      const session = activeSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      event.preventDefault();
      emitValueFromClientX(event.clientX);
    };

    const handleWindowPointerEnd = (event: PointerEvent): void => {
      finishDrag(event.pointerId);
    };

    const handleWindowBlur = (): void => {
      finishDrag();
    };

    window.addEventListener('pointermove', handleWindowPointerMove, { capture: true });
    window.addEventListener('pointerup', handleWindowPointerEnd, { capture: true });
    window.addEventListener('pointercancel', handleWindowPointerEnd, { capture: true });
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove, { capture: true });
      window.removeEventListener('pointerup', handleWindowPointerEnd, { capture: true });
      window.removeEventListener('pointercancel', handleWindowPointerEnd, { capture: true });
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [emitValueFromClientX, finishDrag]);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLInputElement>) => {
      if (event.button !== 0) return;
      if (configRef.current.disabled) return;

      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const currentValue = Number(event.currentTarget.value);
      const { min: currentMin, max: currentMax } = configRef.current;
      const range = currentMax - currentMin;
      const ratio = range > 0 ? clamp((currentValue - currentMin) / range, 0, 1) : 0;
      const thumbCenterX = rect.left + ratio * rect.width;
      const thumbHalfWidth = DEFAULT_RANGE_THUMB_HIT_WIDTH / 2;
      const mode: RangeDragMode =
        Math.abs(event.clientX - thumbCenterX) <= thumbHalfWidth ? 'thumb' : 'track';

      activeSessionRef.current = {
        pointerId: event.pointerId,
        rect,
        mode,
        startClientX: event.clientX,
        startValue: currentValue,
      };

      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture failures on platform/browser edge cases.
      }

      try {
        event.currentTarget.focus({ preventScroll: true });
      } catch {
        event.currentTarget.focus();
      }

      emitValueFromClientX(event.clientX);
    },
    [emitValueFromClientX]
  );

  const handlePointerUp = useCallback(
    (event: React.PointerEvent<HTMLInputElement>) => {
      finishDrag(event.pointerId);
    },
    [finishDrag]
  );

  const handlePointerCancel = useCallback(
    (event: React.PointerEvent<HTMLInputElement>) => {
      finishDrag(event.pointerId);
    },
    [finishDrag]
  );

  const handleLostPointerCapture = useCallback(
    (event: React.PointerEvent<HTMLInputElement>) => {
      finishDrag(event.pointerId);
    },
    [finishDrag]
  );

  return {
    inputRef,
    events: {
      onPointerDown: handlePointerDown,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onLostPointerCapture: handleLostPointerCapture,
    },
  };
}
