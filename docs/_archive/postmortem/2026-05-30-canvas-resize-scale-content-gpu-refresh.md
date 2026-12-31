# Canvas resize scale-content GPU refresh regression

Date: 2026-05-30

## Symptom

Canvas Size with `Scale Content` scaled the actual layer pixels, but the visible canvas showed stale/blank edge regions until another invalidation happened, such as drawing a stroke or toggling layer visibility.

## Root cause

The CPU layer renderer resized and resampled content correctly, but the GPU display path could still render from stale layer textures/cache for the old canvas extent. The previous delayed repaint approach (`setTimeout`/effect-driven refresh) was not deterministic because it depended on later invalidation timing instead of completing resize, upload, and render as one transaction.

## Fix

Resize is now handled as an explicit transaction:

1. sync GPU layer content back to CPU before history snapshot and CPU resize;
2. run CPU `resizeWithOptions`;
3. bump dirty layer revisions;
4. resize the GPU renderer immediately;
5. upload current CPU layer canvases back to GPU through the existing `syncLayerFromCanvas` path;
6. render once after upload.

The GPU resize/upload helper was extracted to `src/components/Canvas/canvasRuntime/resizeGpuCanvasFromCpuLayers.ts` to avoid growing already-large renderer files.

## Regression test

Added `src/components/Canvas/__tests__/useLayerOperations.resizeCanvas.test.ts` to lock the ordering:

`sync -> snapshot -> CPU resize -> dirty -> GPU resize/upload -> render`

## Lessons

- For GPU-backed canvas mutations, do not rely on React effects, timeouts, or incidental UI invalidations to refresh display state.
- Treat document-size changes as a transaction across CPU state, history state, GPU size, GPU texture upload, and final composite.
- If the symptom is fixed by drawing/toggling visibility, suspect stale GPU texture/cache state rather than the CPU pixel operation.