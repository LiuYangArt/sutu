import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  isNativeTabletStreamingBackend,
  parsePointerEventSample,
  resolveStreamingBackendName,
} from '@/components/Canvas/inputUtils';
import { useI18n } from '@/i18n';
import { readPointBufferSince, useTabletStore } from '@/stores/tablet';
import {
  getRawInputPressureRatio,
  getRawInputStrokeWidth,
  projectClientPointToRawPad,
  resolveRawInputClientPosition,
  type RawInputPadRect,
} from './rawTabletInputPad.shared';

type DrawCommand =
  | { kind: 'dot'; x: number; y: number; width: number }
  | {
      kind: 'segment';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      fromWidth: number;
      toWidth: number;
    };

interface StrokePoint {
  x: number;
  y: number;
  width: number;
}

interface IncomingPoint {
  key: string;
  x: number;
  y: number;
  width: number;
  phase: 'down' | 'move' | 'up';
  isInside: boolean;
}

const INK_COLOR = '#1f45fc';
const SURFACE_MIN_HEIGHT_PX = 220;

function formatRawBackendLabel(backend: string | null): string {
  if (backend === 'wintab') return 'WinTab';
  if (backend === 'macnative') return 'MacNative';
  return 'PointerEvent';
}

function initializeContext(ctx: CanvasRenderingContext2D): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = INK_COLOR;
  ctx.fillStyle = INK_COLOR;
}

function getCanvasContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext('2d');
  } catch {
    return null;
  }
}

export function RawTabletInputPad(): JSX.Element {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const drawCommandsRef = useRef<DrawCommand[]>([]);
  const activeStrokesRef = useRef(new Map<string, StrokePoint>());
  const processIncomingPointRef = useRef<(point: IncomingPoint) => void>(() => {});
  const lastNativeSeqRef = useRef(0);
  const lastBufferEpochRef = useRef(0);
  const activePointerIdRef = useRef<number | null>(null);
  const [hasInk, setHasInk] = useState(false);

  const backend = useTabletStore((state) => state.backend);
  const activeBackend = useTabletStore((state) => state.activeBackend);
  const isStreaming = useTabletStore((state) => state.isStreaming);
  const nativeIngressTick = useTabletStore((state) => state.nativeIngressTick);
  const bufferEpoch = useTabletStore((state) => state.bufferEpoch);

  const streamingBackend = resolveStreamingBackendName(activeBackend, backend);
  const isNativeStreaming = isStreaming && isNativeTabletStreamingBackend(streamingBackend);
  const supportsPointerRawUpdate = typeof window !== 'undefined' && 'onpointerrawupdate' in window;

  const sourceLabel = isNativeStreaming
    ? t('settings.tablet.rawPad.source.native', {
        backend: formatRawBackendLabel(streamingBackend),
      })
    : t('settings.tablet.rawPad.source.pointer');
  const emptyLabel = isNativeStreaming
    ? t('settings.tablet.rawPad.empty.native', {
        backend: formatRawBackendLabel(streamingBackend),
      })
    : t('settings.tablet.rawPad.empty.pointer');

  const replayCommands = (): void => {
    const canvas = canvasRef.current;
    const surface = surfaceRef.current;
    if (!canvas || !surface) return;

    const ctx = getCanvasContext(canvas);
    if (!ctx) return;

    const rect = surface.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.max(1, window.devicePixelRatio || 1);

    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    initializeContext(ctx);

    for (const command of drawCommandsRef.current) {
      if (command.kind === 'dot') {
        ctx.beginPath();
        ctx.arc(command.x, command.y, command.width / 2, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      const averageWidth = (command.fromWidth + command.toWidth) * 0.5;
      ctx.lineWidth = averageWidth;
      ctx.beginPath();
      ctx.moveTo(command.fromX, command.fromY);
      ctx.lineTo(command.toX, command.toY);
      ctx.stroke();
    }
  };

  const pushCommand = (command: DrawCommand): void => {
    drawCommandsRef.current.push(command);
    if (!hasInk) {
      setHasInk(true);
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = getCanvasContext(canvas);
    if (!ctx) return;
    initializeContext(ctx);

    if (command.kind === 'dot') {
      ctx.beginPath();
      ctx.arc(command.x, command.y, command.width / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    ctx.lineWidth = (command.fromWidth + command.toWidth) * 0.5;
    ctx.beginPath();
    ctx.moveTo(command.fromX, command.fromY);
    ctx.lineTo(command.toX, command.toY);
    ctx.stroke();
  };

  const resetSurface = (): void => {
    drawCommandsRef.current = [];
    activeStrokesRef.current.clear();
    activePointerIdRef.current = null;
    setHasInk(false);
    replayCommands();
  };

  const getSurfaceRect = (): RawInputPadRect | null => {
    const surface = surfaceRef.current;
    if (!surface) return null;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
  };

  processIncomingPointRef.current = (point: IncomingPoint): void => {
    const previousPoint = activeStrokesRef.current.get(point.key);

    if (!point.isInside && !previousPoint) {
      return;
    }

    if (point.phase === 'down') {
      activeStrokesRef.current.set(point.key, { x: point.x, y: point.y, width: point.width });
      pushCommand({ kind: 'dot', x: point.x, y: point.y, width: point.width });
      return;
    }

    if (!previousPoint) {
      if (point.phase !== 'up') {
        activeStrokesRef.current.set(point.key, { x: point.x, y: point.y, width: point.width });
        pushCommand({ kind: 'dot', x: point.x, y: point.y, width: point.width });
      }
      return;
    }

    pushCommand({
      kind: 'segment',
      fromX: previousPoint.x,
      fromY: previousPoint.y,
      toX: point.x,
      toY: point.y,
      fromWidth: previousPoint.width,
      toWidth: point.width,
    });

    if (point.phase === 'up' || !point.isInside) {
      activeStrokesRef.current.delete(point.key);
      return;
    }

    activeStrokesRef.current.set(point.key, { x: point.x, y: point.y, width: point.width });
  };

  const processPointerEvent = (event: PointerEvent): void => {
    const rect = getSurfaceRect();
    if (!rect) return;

    const sample = parsePointerEventSample(event);
    if (sample.phase === 'hover') {
      return;
    }
    const projected = projectClientPointToRawPad(event.clientX, event.clientY, rect);
    processIncomingPointRef.current({
      key: `pointer:${event.pointerId}`,
      x: projected.x,
      y: projected.y,
      width: getRawInputStrokeWidth(sample.pressure),
      phase: sample.phase,
      isInside: projected.isInside,
    });
  };

  useEffect(() => {
    replayCommands();

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    const surface = surfaceRef.current;
    if (!surface) {
      return undefined;
    }

    const observer = new ResizeObserver(() => {
      replayCommands();
    });
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!isNativeStreaming) {
      activeStrokesRef.current.clear();
      lastNativeSeqRef.current = 0;
      lastBufferEpochRef.current = bufferEpoch;
      return;
    }

    if (lastBufferEpochRef.current !== bufferEpoch) {
      activeStrokesRef.current.clear();
      lastNativeSeqRef.current = 0;
      lastBufferEpochRef.current = bufferEpoch;
    }

    const rect = getSurfaceRect();
    if (!rect) return;

    const { points, nextSeq } = readPointBufferSince(lastNativeSeqRef.current);
    lastNativeSeqRef.current = nextSeq;
    for (const point of points) {
      if (point.source !== 'wintab' && point.source !== 'macnative') continue;
      if (point.phase === 'hover') continue;

      const { clientX, clientY } = resolveRawInputClientPosition(point);
      const projected = projectClientPointToRawPad(clientX, clientY, rect);
      const rawPressureRatio = getRawInputPressureRatio(point);
      processIncomingPointRef.current({
        key: `${point.source}:${point.pointer_id}`,
        x: projected.x,
        y: projected.y,
        width: getRawInputStrokeWidth(point.phase === 'up' ? 0 : (rawPressureRatio ?? 0)),
        phase: point.phase,
        isInside: projected.isInside,
      });
    }
  }, [bufferEpoch, isNativeStreaming, nativeIngressTick]);

  useEffect(() => {
    const handlePointerRawUpdate = (event: Event) => {
      const pointerEvent = event as PointerEvent;
      if (isNativeStreaming) return;
      if (
        activePointerIdRef.current === null ||
        activePointerIdRef.current !== pointerEvent.pointerId
      ) {
        return;
      }

      const rect = getSurfaceRect();
      if (!rect) return;

      const sample = parsePointerEventSample(pointerEvent);
      if (sample.phase === 'hover') {
        return;
      }

      const projected = projectClientPointToRawPad(
        pointerEvent.clientX,
        pointerEvent.clientY,
        rect
      );
      processIncomingPointRef.current({
        key: `pointer:${pointerEvent.pointerId}`,
        x: projected.x,
        y: projected.y,
        width: getRawInputStrokeWidth(sample.pressure),
        phase: sample.phase,
        isInside: projected.isInside,
      });
    };

    window.addEventListener('pointerrawupdate', handlePointerRawUpdate, { capture: true });
    return () => {
      window.removeEventListener('pointerrawupdate', handlePointerRawUpdate, { capture: true });
    };
  }, [isNativeStreaming]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (isNativeStreaming || event.button !== 0) return;
    activePointerIdRef.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
    processPointerEvent(event.nativeEvent);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (isNativeStreaming || supportsPointerRawUpdate) return;
    if (activePointerIdRef.current === null || activePointerIdRef.current !== event.pointerId) {
      return;
    }
    processPointerEvent(event.nativeEvent);
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (isNativeStreaming) return;
    if (activePointerIdRef.current === null || activePointerIdRef.current !== event.pointerId) {
      return;
    }
    processPointerEvent(event.nativeEvent);
    activePointerIdRef.current = null;
    activeStrokesRef.current.delete(`pointer:${event.pointerId}`);
  };

  const handleLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (activePointerIdRef.current === event.pointerId) {
      activePointerIdRef.current = null;
    }
    activeStrokesRef.current.delete(`pointer:${event.pointerId}`);
  };

  return (
    <div className="tablet-raw-pad">
      <div className="tablet-raw-pad__header">
        <span className="tablet-raw-pad__source">{sourceLabel}</span>
        <button type="button" className="settings-btn" onClick={resetSurface}>
          {t('settings.tablet.rawPad.clear')}
        </button>
      </div>
      <div
        ref={surfaceRef}
        className="tablet-raw-pad__surface"
        data-pointer-drag-interactive="true"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onLostPointerCapture={handleLostPointerCapture}
        style={{ minHeight: `${SURFACE_MIN_HEIGHT_PX}px` }}
      >
        <canvas ref={canvasRef} className="tablet-raw-pad__canvas" aria-hidden="true" />
        {!hasInk && <div className="tablet-raw-pad__overlay">{emptyLabel}</div>}
      </div>
      <p className="tablet-raw-pad__hint">{t('settings.tablet.rawPad.description')}</p>
    </div>
  );
}
