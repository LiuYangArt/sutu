import type { StrokeCaptureData } from '@/test/StrokeCapture';
import type { SplineLabLoadResult, SplineLabSaveResult } from './splineStroke/splineLabArtifact';

export {};

declare global {
  interface Window {
    __splineLabSaveCase?: (capture?: StrokeCaptureData | string) => Promise<SplineLabSaveResult>;
    __splineLabLoadLatest?: () => Promise<SplineLabLoadResult | null>;
  }
}
