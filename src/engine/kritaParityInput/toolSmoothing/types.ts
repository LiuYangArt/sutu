import type { RawInputSample } from '../core/types';

export type ToolSmoothingMode = 'none' | 'basic';

export interface ToolSmoothingConfig {
  mode: ToolSmoothingMode;
  curveStepPx?: number;
  brushSizeCanvasPx: number;
  canvasUnitsPerScreenPx: number;
  motionFilteringAmount: number;
  motionFilteringExpression: number;
  stabilizationAmount: number;
}

export interface CubicBezierControls {
  control1: { x: number; y: number };
  control2: { x: number; y: number };
}

export interface ToolSmoothingProcessor {
  reset(): void;
  updateConfig(config: Partial<ToolSmoothingConfig>): void;
  processSample(sample: RawInputSample): RawInputSample[];
  finalize(): RawInputSample[];
}
