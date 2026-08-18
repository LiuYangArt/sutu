import type { MutableRefObject, RefObject } from 'react';
import type { LatencyProfiler } from '@/benchmark/LatencyProfiler';
import type { LayerRenderer } from '@/utils/layerRenderer';
import type { BrushLineMode, EyedropperSampleSize, ToolType } from '@/stores/tool';
import type { Layer } from '@/stores/document';
import type { QueuedPoint } from './types';
import type { BrushRenderConfig } from '../useBrushRenderer';
import type { LastStrokeCapture } from '../splineStroke/types';

export type PointerInputLatencyProfilerRef = MutableRefObject<{
  markInputReceived: (idx: number, evt: PointerEvent) => void;
}>;

export interface UsePointerHandlersParams {
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  layerRendererRef: RefObject<LayerRenderer | null>;
  useGpuDisplay: boolean;
  sampleGpuPixelColor?: (
    canvasX: number,
    canvasY: number,
    sampleSize: EyedropperSampleSize
  ) => Promise<string | null>;
  exportGpuFlattenedImageData?: () => Promise<ImageData | null>;
  currentTool: ToolType;
  eyedropperSampleSize: EyedropperSampleSize;
  scale: number;
  spacePressedRef: MutableRefObject<boolean>;
  isPanning: boolean;
  setIsPanning: (isPanning: boolean) => void;
  panStartRef: MutableRefObject<{ x: number; y: number } | null>;
  pan: (deltaX: number, deltaY: number) => void;
  isZoomingRef: MutableRefObject<boolean>;
  zoomStartRef: MutableRefObject<{ x: number; y: number; startScale: number } | null>;
  setScale: (scale: number, centerX?: number, centerY?: number) => void;
  setBrushColor: (color: string) => void;
  width: number;
  height: number;
  layers: Layer[];
  activeLayerId: string | null;
  captureBeforeImage: () => Promise<void>;
  initializeBrushStroke: () => Promise<void>;
  finishCurrentStroke: () => Promise<void>;
  abortCurrentStroke?: () => Promise<void>;
  getLastStrokeSplineBrushSnapshot?: () => BrushRenderConfig | null;
  startLastStrokeSplineSession?: (capture: LastStrokeCapture) => Promise<boolean> | boolean;
  isLastStrokeSplineEditingActive?: () => boolean;
  isSelectionToolActive: boolean;
  handleSelectionPointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleSelectionPointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleSelectionPointerUp: (
    canvasX: number,
    canvasY: number,
    completion?: {
      reason: 'pointerup' | 'pointercancel' | 'lostpointercapture';
      pointerId: number;
    }
  ) => void;
  handleMovePointerDown: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleMovePointerMove: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleMovePointerUp: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleGradientPointerMove?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleGradientPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleTransformPointerDown?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => boolean;
  handleTransformPointerMove?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  handleTransformPointerUp?: (
    canvasX: number,
    canvasY: number,
    e: PointerEvent | React.PointerEvent
  ) => void;
  updateShiftLineCursor: (x: number, y: number) => void;
  lockShiftLine: (point: { x: number; y: number }) => void;
  constrainShiftLinePoint: (x: number, y: number) => { x: number; y: number };
  getShiftLineAnchor: () => { x: number; y: number; pressure: number } | null;
  lineMode: BrushLineMode;
  usingRawInput: MutableRefObject<boolean>;
  isDrawingRef: MutableRefObject<boolean>;
  strokeStateRef: MutableRefObject<string>;
  pendingPointsRef: MutableRefObject<QueuedPoint[]>;
  inputQueueRef: MutableRefObject<QueuedPoint[]>;
  pointIndexRef: MutableRefObject<number>;
  pendingEndRef: MutableRefObject<boolean>;
  lastInputPosRef: MutableRefObject<{ x: number; y: number } | null>;
  latencyProfilerRef: MutableRefObject<LatencyProfiler>;
  onBeforeCanvasMutation?: () => void;
  splineHoldDurationMs?: number;
}
