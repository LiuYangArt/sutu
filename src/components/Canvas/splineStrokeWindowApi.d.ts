import type { StrokeCaptureData } from '@/test/StrokeCapture';
import type { SplineLabLoadResult, SplineLabSaveResult } from './splineStroke/splineLabArtifact';

export {};

export interface SplineLabReplayLatestAsSessionResult {
  ok: boolean;
  path?: string;
  anchorCount?: number;
  selectedStrokeIndex?: number;
  error?: string;
}

declare global {
  interface Window {
    __splineLabSaveCase?: (capture?: StrokeCaptureData | string) => Promise<SplineLabSaveResult>;
    __splineLabLoadLatest?: () => Promise<SplineLabLoadResult | null>;
    __splineLabReplayLatestAsSession?: () => Promise<SplineLabReplayLatestAsSessionResult>;
  }
}
