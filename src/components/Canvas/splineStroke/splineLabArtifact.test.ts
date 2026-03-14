import { describe, expect, it } from 'vitest';
import type { StrokeCaptureData } from '@/test/StrokeCapture';
import { createSplineLabArtifact, isSplineLabArtifact } from './splineLabArtifact';

function createCaptureWithTwoStrokes(): StrokeCaptureData {
  return {
    version: 1,
    createdAt: '2026-03-14T00:00:00.000Z',
    metadata: {
      canvasWidth: 256,
      canvasHeight: 256,
      viewportScale: 1,
      tool: {
        currentTool: 'brush',
        brushSize: 12,
        brushSpacing: 0.12,
        brushFlow: 0.8,
        brushOpacity: 0.9,
        brushHardness: 70,
        pressureCurve: 'linear',
        pressureSizeEnabled: true,
        pressureFlowEnabled: true,
        pressureOpacityEnabled: false,
      },
    },
    samples: [
      {
        type: 'pointerdown',
        timeMs: 0,
        x: 8,
        y: 8,
        pressure: 0.4,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 1,
      },
      {
        type: 'pointermove',
        timeMs: 6,
        x: 12,
        y: 12,
        pressure: 0.5,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 1,
      },
      {
        type: 'pointerup',
        timeMs: 10,
        x: 16,
        y: 14,
        pressure: 0,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 0,
      },
      {
        type: 'pointerdown',
        timeMs: 20,
        x: 30,
        y: 30,
        pressure: 0.5,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 1,
      },
      {
        type: 'pointermove',
        timeMs: 28,
        x: 80,
        y: 42,
        pressure: 0.7,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 1,
      },
      {
        type: 'pointermove',
        timeMs: 36,
        x: 130,
        y: 78,
        pressure: 0.6,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 1,
      },
      {
        type: 'pointerup',
        timeMs: 44,
        x: 170,
        y: 120,
        pressure: 0,
        tiltX: 0,
        tiltY: 0,
        pointerType: 'pen',
        pointerId: 1,
        buttons: 0,
      },
    ],
  };
}

describe('createSplineLabArtifact', () => {
  it('selects the longest stroke in a capture and emits diagnostics', () => {
    const artifact = createSplineLabArtifact(createCaptureWithTwoStrokes());

    expect(isSplineLabArtifact(artifact)).toBe(true);
    expect(artifact.selectedStroke.index).toBe(1);
    expect(artifact.selectedStroke.points.length).toBe(4);
    expect(artifact.diagnostics.strokeCountInCapture).toBe(2);
    expect(artifact.diagnostics.selectedStrokeSampleCount).toBe(4);
    expect(artifact.fit.path.anchors.length).toBeGreaterThanOrEqual(2);
    expect(artifact.analysisSampledPoints.length).toBeGreaterThanOrEqual(2);
  });
});
