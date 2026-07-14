import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { BrushLineMode } from '@/stores/tool';

type Point = { x: number; y: number };
type AnchorPoint = Point & { pressure: number };
type ClassicAxis = 'horizontal' | 'vertical';

interface UseShiftLineModeOptions {
  enabled: boolean;
  mode?: BrushLineMode;
  onInvalidate?: () => void;
  focusContainerRef?: RefObject<HTMLElement | null>;
}

interface GuideLine {
  start: Point;
  end: Point;
}

interface UseShiftLineModeResult {
  getAnchorPoint: () => Point | null;
  getAnchorSample: () => AnchorPoint | null;
  isLineMode: () => boolean;
  isLineLocked: () => boolean;
  isSnapMode: () => boolean;
  getGuideLine: () => GuideLine | null;
  updateCursor: (x: number, y: number) => void;
  constrainPoint: (x: number, y: number) => Point;
  onStrokeEnd: (lastDabPos?: Partial<AnchorPoint> | null) => void;
  lockLine: (endPoint: Point) => void;
  unlockLine: () => void;
}

const SNAP_ANGLE = Math.PI / 4;
const CLASSIC_AXIS_LOCK_THRESHOLD_PX = 3;

function toPoint(point: Point | AnchorPoint): Point {
  return { x: point.x, y: point.y };
}

function normalizePressure(value: unknown, fallback: number = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return Math.max(0, Math.min(1, fallback));
  }
  return Math.max(0, Math.min(1, value));
}

function snapEndPoint(start: Point, end: Point): Point {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    return { ...end };
  }
  const angle = Math.atan2(dy, dx);
  const snapped = Math.round(angle / SNAP_ANGLE) * SNAP_ANGLE;
  return {
    x: start.x + Math.cos(snapped) * length,
    y: start.y + Math.sin(snapped) * length,
  };
}

function projectPointToSegment(point: Point, start: Point, end: Point): Point {
  const abx = end.x - start.x;
  const aby = end.y - start.y;
  const abLenSq = abx * abx + aby * aby;
  if (abLenSq === 0) {
    return { ...start };
  }
  const apx = point.x - start.x;
  const apy = point.y - start.y;
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / abLenSq));
  return {
    x: start.x + abx * t,
    y: start.y + aby * t,
  };
}

function projectPointToLine(point: Point, start: Point, end: Point): Point {
  const abx = end.x - start.x;
  const aby = end.y - start.y;
  const abLenSq = abx * abx + aby * aby;
  if (abLenSq === 0) {
    return { ...start };
  }
  const apx = point.x - start.x;
  const apy = point.y - start.y;
  const t = (apx * abx + apy * aby) / abLenSq;
  return {
    x: start.x + abx * t,
    y: start.y + aby * t,
  };
}

function resolveClassicAxis(
  start: Point,
  end: Point,
  currentAxis: ClassicAxis | null
): ClassicAxis | null {
  if (currentAxis) {
    return currentAxis;
  }
  const dx = Math.abs(end.x - start.x);
  const dy = Math.abs(end.y - start.y);
  if (dx === 0 && dy === 0) {
    return null;
  }
  if (Math.abs(dx - dy) < CLASSIC_AXIS_LOCK_THRESHOLD_PX) {
    return null;
  }
  return dx >= dy ? 'horizontal' : 'vertical';
}

function applyClassicAxisConstraint(start: Point, end: Point, axis: ClassicAxis | null): Point {
  if (!axis) {
    return { ...end };
  }
  if (axis === 'horizontal') {
    return { x: end.x, y: start.y };
  }
  return { x: start.x, y: end.y };
}

export function useShiftLineMode({
  enabled,
  mode = 'ruler',
  onInvalidate,
  focusContainerRef,
}: UseShiftLineModeOptions): UseShiftLineModeResult {
  const anchorRef = useRef<AnchorPoint | null>(null);
  const tempAnchorRef = useRef<Point | null>(null);
  const cursorRef = useRef<Point | null>(null);
  const lockedEndRef = useRef<Point | null>(null);
  const classicAxisRef = useRef<ClassicAxis | null>(null);
  const isLockedRef = useRef(false);
  const shiftPressedRef = useRef(false);
  const ctrlPressedRef = useRef(false);
  const modeRef = useRef<BrushLineMode>(mode);
  const enabledRef = useRef(enabled);
  const invalidateRef = useRef(onInvalidate);

  const clearLockedLine = useCallback(function clearLockedLine(): void {
    isLockedRef.current = false;
    lockedEndRef.current = null;
    classicAxisRef.current = null;
  }, []);

  const clearTempAnchor = useCallback(function clearTempAnchor(): void {
    tempAnchorRef.current = null;
  }, []);

  const ensureTempAnchorFromCursor = useCallback(function ensureTempAnchorFromCursor(): void {
    if (!anchorRef.current && !tempAnchorRef.current && cursorRef.current) {
      tempAnchorRef.current = { ...cursorRef.current };
    }
  }, []);

  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      if (isLockedRef.current || tempAnchorRef.current) {
        clearLockedLine();
        clearTempAnchor();
      }
      invalidateRef.current?.();
      return;
    }

    if (shiftPressedRef.current && (anchorRef.current || tempAnchorRef.current)) {
      invalidateRef.current?.();
    }
  }, [enabled, clearLockedLine, clearTempAnchor]);

  useEffect(() => {
    invalidateRef.current = onInvalidate;
  }, [onInvalidate]);

  useEffect(() => {
    modeRef.current = mode;
    if (isLockedRef.current) {
      clearLockedLine();
    }
    classicAxisRef.current = null;
    invalidateRef.current?.();
  }, [mode, clearLockedLine]);

  const resolveStartPoint = useCallback((): Point | null => {
    if (anchorRef.current) {
      return toPoint(anchorRef.current);
    }
    if (tempAnchorRef.current) {
      return { ...tempAnchorRef.current };
    }
    return null;
  }, []);

  const setShiftPressed = useCallback(
    (pressed: boolean) => {
      if (shiftPressedRef.current === pressed) return;
      shiftPressedRef.current = pressed;

      if (!pressed) {
        if (isLockedRef.current) {
          clearLockedLine();
        }
        classicAxisRef.current = null;
        clearTempAnchor();
        invalidateRef.current?.();
        return;
      }

      ensureTempAnchorFromCursor();
      invalidateRef.current?.();
    },
    [clearLockedLine, clearTempAnchor, ensureTempAnchorFromCursor]
  );

  const setCtrlPressed = useCallback((pressed: boolean) => {
    if (ctrlPressedRef.current === pressed) return;
    ctrlPressedRef.current = pressed;
    const canChangeVisibleGuide =
      !isLockedRef.current &&
      enabledRef.current &&
      modeRef.current !== 'classic' &&
      shiftPressedRef.current &&
      Boolean(anchorRef.current || tempAnchorRef.current);
    if (canChangeVisibleGuide) {
      invalidateRef.current?.();
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;

      // Only react to modifier keydown when focus is within the canvas container.
      const focusContainer = focusContainerRef?.current;
      if (focusContainer?.contains(document.activeElement) === false) {
        return;
      }

      if (e.key === 'Shift') setShiftPressed(true);
      if (e.key === 'Control') setCtrlPressed(true);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift') setShiftPressed(false);
      if (e.key === 'Control') setCtrlPressed(false);
    };

    const handleBlur = () => {
      setShiftPressed(false);
      setCtrlPressed(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [setShiftPressed, setCtrlPressed, focusContainerRef]);

  useEffect(() => {
    if (!focusContainerRef) return;

    const handleFocusIn = () => {
      const focusContainer = focusContainerRef.current;
      if (focusContainer?.contains(document.activeElement) === false) {
        setShiftPressed(false);
        setCtrlPressed(false);
      }
    };

    document.addEventListener('focusin', handleFocusIn);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
    };
  }, [setShiftPressed, setCtrlPressed, focusContainerRef]);

  const isLineMode = useCallback(() => {
    return (
      enabledRef.current &&
      shiftPressedRef.current &&
      Boolean(anchorRef.current || tempAnchorRef.current)
    );
  }, []);

  const isSnapMode = useCallback(() => {
    return (
      modeRef.current === 'ruler' &&
      enabledRef.current &&
      shiftPressedRef.current &&
      ctrlPressedRef.current
    );
  }, []);

  const isLineLocked = useCallback(() => {
    return isLockedRef.current;
  }, []);

  const updateCursor = useCallback(
    (x: number, y: number) => {
      cursorRef.current = { x, y };

      if (!enabledRef.current || !shiftPressedRef.current) return;

      if (!anchorRef.current && !tempAnchorRef.current) {
        tempAnchorRef.current = { x, y };
        invalidateRef.current?.();
        return;
      }

      if (!isLockedRef.current) {
        if (modeRef.current === 'classic') {
          const start = resolveStartPoint();
          if (start) {
            classicAxisRef.current = resolveClassicAxis(start, { x, y }, classicAxisRef.current);
          }
        }
        invalidateRef.current?.();
      }
    },
    [resolveStartPoint]
  );

  const getGuideLine = useCallback((): GuideLine | null => {
    if (!isLineMode()) return null;
    if (modeRef.current === 'classic') {
      return null;
    }
    const start = anchorRef.current ? toPoint(anchorRef.current) : tempAnchorRef.current;
    if (!start) return null;

    if (isLockedRef.current) {
      const end = lockedEndRef.current;
      if (!end) return null;
      return { start, end };
    }

    const cursor = cursorRef.current;
    if (!cursor) return null;
    const end = ctrlPressedRef.current ? snapEndPoint(start, cursor) : cursor;
    return { start, end };
  }, [isLineMode]);

  const lockLine = useCallback(
    (endPoint: Point) => {
      if (!enabledRef.current || !shiftPressedRef.current) return;
      if (isLockedRef.current) return;

      if (!anchorRef.current && !tempAnchorRef.current) {
        tempAnchorRef.current = { ...endPoint };
      }

      const start = resolveStartPoint() ?? endPoint;
      const lockedEnd =
        modeRef.current === 'classic'
          ? applyClassicAxisConstraint(
              start,
              endPoint,
              resolveClassicAxis(start, endPoint, classicAxisRef.current)
            )
          : ctrlPressedRef.current
            ? snapEndPoint(start, endPoint)
            : endPoint;
      if (modeRef.current === 'classic') {
        classicAxisRef.current = resolveClassicAxis(start, endPoint, classicAxisRef.current);
      }
      lockedEndRef.current = lockedEnd;
      isLockedRef.current = true;
      invalidateRef.current?.();
    },
    [resolveStartPoint]
  );

  const unlockLine = useCallback(() => {
    if (!isLockedRef.current) return;
    clearLockedLine();
    invalidateRef.current?.();
  }, [clearLockedLine]);

  const constrainPoint = useCallback(
    (x: number, y: number): Point => {
      if (!enabledRef.current || !isLockedRef.current) {
        return { x, y };
      }
      const start = resolveStartPoint();
      const end = lockedEndRef.current;
      if (!start || !end) {
        return { x, y };
      }
      if (modeRef.current === 'classic') {
        return projectPointToLine({ x, y }, start, end);
      }
      return projectPointToSegment({ x, y }, start, end);
    },
    [resolveStartPoint]
  );

  const onStrokeEnd = useCallback(
    (lastDabPos?: Partial<AnchorPoint> | null) => {
      const lockedEnd = isLockedRef.current ? lockedEndRef.current : null;
      const fallbackPressure = anchorRef.current?.pressure ?? 1;
      if (lockedEnd) {
        // Use locked guide end as the next anchor for consecutive Shift-line strokes.
        anchorRef.current = {
          ...lockedEnd,
          pressure: normalizePressure(lastDabPos?.pressure, fallbackPressure),
        };
      } else if (lastDabPos) {
        anchorRef.current = {
          x: lastDabPos.x ?? 0,
          y: lastDabPos.y ?? 0,
          pressure: normalizePressure(lastDabPos.pressure, fallbackPressure),
        };
      }
      clearLockedLine();
      clearTempAnchor();

      if (shiftPressedRef.current && !anchorRef.current) {
        ensureTempAnchorFromCursor();
      }

      invalidateRef.current?.();
    },
    [clearLockedLine, clearTempAnchor, ensureTempAnchorFromCursor]
  );

  const getAnchorPoint = useCallback(() => {
    if (!anchorRef.current) return null;
    return { x: anchorRef.current.x, y: anchorRef.current.y };
  }, []);

  const getAnchorSample = useCallback(() => {
    if (!anchorRef.current) return null;
    return { ...anchorRef.current };
  }, []);

  return {
    getAnchorPoint,
    getAnchorSample,
    isLineMode,
    isLineLocked,
    isSnapMode,
    getGuideLine,
    updateCursor,
    constrainPoint,
    onStrokeEnd,
    lockLine,
    unlockLine,
  };
}
