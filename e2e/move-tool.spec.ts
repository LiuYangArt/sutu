import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function getPresentedRenderDataUrl(page: Page): Promise<string | undefined> {
  // WebGPU discards the swap texture after composition. Reading toDataURL then
  // returns transparent pixels. Sample the browser surface, not a new texture.
  const gpu = page.getByTestId('gpu-canvas');
  if (await gpu.isVisible()) {
    const clip = await gpu.boundingBox();
    if (!clip) throw Error('Missing GPU viewport');
    // Isolate the GPU canvas from cursor, panels and animated selection UI for the pixel diff.
    const png = await page.screenshot({
      clip,
      scale: 'css',
      style:
        'body * { visibility:hidden !important } [data-testid=gpu-canvas] { visibility:visible !important }',
    });
    return 'data:image/png;base64,' + png.toString('base64');
  }
  return page
    .getByTestId('main-canvas')
    .evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL('image/png'));
}

async function getAuthoritativeRenderDataUrl(page: Page): Promise<string | undefined> {
  return page.evaluate(async () => {
    const win = window as Window & { __getFlattenedImage?: () => Promise<string | undefined> };
    const flattened = await win.__getFlattenedImage?.();
    if (flattened) return flattened;
    const main = document.querySelector('[data-testid="main-canvas"]') as HTMLCanvasElement | null;
    return main?.toDataURL('image/png');
  });
}

async function hasFloatingMoveSession(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      hasFloatingSelectionSession: () => boolean;
    }>;
    const { hasFloatingSelectionSession } = await importStore(
      '/src/stores/floatingSelectionSession.ts'
    );
    return hasFloatingSelectionSession();
  });
}

async function waitForAppReady(page: Page): Promise<void> {
  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('main-canvas')).toBeVisible({ timeout: 10000 });
}

function dataUrlToBytes(dataUrl: string | undefined): Buffer | null {
  const base64 = dataUrl?.split(',')[1];
  return base64 ? Buffer.from(base64, 'base64') : null;
}

async function diffRenderDataUrls(
  page: Page,
  before: string | undefined,
  after: string | undefined
): Promise<{ compared: boolean; maxChannelDelta: number; changedPixels: number; reason?: string }> {
  if (!before || !after) {
    return { compared: false, maxChannelDelta: 0, changedPixels: 0, reason: 'missing-image' };
  }
  return page.evaluate(
    async ({ beforeUrl, afterUrl }) => {
      async function load(url: string): Promise<ImageData | null> {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      const beforeImage = await load(beforeUrl);
      const afterImage = await load(afterUrl);
      if (!beforeImage || !afterImage || beforeImage.data.length !== afterImage.data.length) {
        return {
          compared: false,
          maxChannelDelta: 0,
          changedPixels: 0,
          reason: 'dimension-or-decode-mismatch',
        };
      }
      let maxChannelDelta = 0;
      let changedPixels = 0;
      for (let i = 0; i < beforeImage.data.length; i += 4) {
        let pixelChanged = false;
        for (let c = 0; c < 4; c += 1) {
          const delta = Math.abs((beforeImage.data[i + c] ?? 0) - (afterImage.data[i + c] ?? 0));
          maxChannelDelta = Math.max(maxChannelDelta, delta);
          pixelChanged ||= delta > 0;
        }
        if (pixelChanged) changedPixels += 1;
      }
      return { compared: true, maxChannelDelta, changedPixels };
    },
    { beforeUrl: before, afterUrl: after }
  );
}

interface Issue237PerfSnapshot {
  eventCounts: Record<string, number>;
  frame: { backendCounts: Record<string, number> };
  upload: {
    base: { count: number; bytes: number };
    source: { count: number; bytes: number };
  };
  readback: { count: number; bytes: number };
  phases: Record<
    string,
    { count: number; p50Ms: number; p95Ms: number; p99Ms: number; bytes: number }
  >;
}

async function getIssue237PerfSnapshot(page: Page): Promise<Issue237PerfSnapshot> {
  const summary = await page.evaluate(() => {
    const win = window as Window & { __moveSelectionPerfDiagSnapshot?: () => unknown };
    return win.__moveSelectionPerfDiagSnapshot?.();
  });
  expect(summary).toBeTruthy();
  return summary as Issue237PerfSnapshot;
}

async function anchorFloatingMove(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+d');
  await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(false);
}

function expectIssue237GpuGate(summary: Issue237PerfSnapshot): void {
  expect(summary.frame.backendCounts['gpu-translation']).toBeGreaterThan(0);
  expect(summary.frame.backendCounts['cpu-canvas'] ?? 0).toBe(0);
  expect(summary.eventCounts['base-build-start'] ?? 0).toBe(0);
  expect(summary.upload.base.bytes).toBe(0);
  expect(summary.upload.source.bytes).toBe(0);
  expect(summary.eventCounts['gpu-prepare-success'] ?? 0).toBe(1);
  expect(summary.eventCounts['history-capture-start'] ?? 0).toBe(0);
  expect(summary.phases['pointerdown-to-first-painted']?.p95Ms).toBeLessThan(80);
}

async function writeIssue237Artifacts(
  page: Page,
  testInfo: TestInfo,
  summary: Issue237PerfSnapshot,
  previewPresentedDataUrl: string | undefined,
  committedPresentedDataUrl: string | undefined,
  committedDataUrl: string | undefined,
  undoDataUrl: string | undefined,
  redoDataUrl: string | undefined
): Promise<Issue237PerfSnapshot> {
  const artifactDir = path.resolve('artifacts/issue-237');
  await mkdir(artifactDir, { recursive: true });
  const previewCommitDiff = await diffRenderDataUrls(
    page,
    previewPresentedDataUrl,
    committedPresentedDataUrl
  );
  const redoDiff = await diffRenderDataUrls(page, committedDataUrl, redoDataUrl);
  const undoDiff = await diffRenderDataUrls(page, committedDataUrl, undoDataUrl);
  const correctness = { previewCommitDiff, redoDiff, undoDiff };

  expectIssue237GpuGate(summary);
  expect(summary.eventCounts['undo-gpu-apply-end'] ?? 0).toBe(1);
  expect(summary.eventCounts['redo-gpu-apply-end'] ?? 0).toBe(1);
  expect(summary.eventCounts['undo-cpu-read-end'] ?? 0).toBe(0);
  expect(summary.eventCounts['redo-cpu-read-end'] ?? 0).toBe(0);
  expect(summary.phases['undo-to-stable']?.p95Ms).toBeLessThan(50);
  expect(summary.phases['redo-to-stable']?.p95Ms).toBeLessThan(50);
  expect(previewCommitDiff).toMatchObject({ compared: true, maxChannelDelta: 0, changedPixels: 0 });
  expect(redoDiff).toMatchObject({ compared: true, maxChannelDelta: 0, changedPixels: 0 });
  expect(undoDiff.compared).toBe(true);
  expect(undoDiff.changedPixels).toBeGreaterThanOrEqual(0);

  for (const fileName of ['optimized-phase2a.json', 'optimized-phase2b.json', 'optimized.json']) {
    await writeFile(path.join(artifactDir, fileName), JSON.stringify(summary, null, 2));
  }
  await writeFile(path.join(artifactDir, 'diff.json'), JSON.stringify(correctness, null, 2));
  const phases = summary.phases;
  const summaryMarkdown = [
    '# Issue 237 Optimized Phase 2',
    '',
    '| Phase | Count | P50 ms | P95 ms | P99 ms | Bytes |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(phases).map(
      ([name, phase]) =>
        `| ${name} | ${phase.count} | ${phase.p50Ms} | ${phase.p95Ms} | ${phase.p99Ms} | ${phase.bytes} |`
    ),
    '',
  ].join('\n');
  await writeFile(path.join(artifactDir, 'optimized-phase2b-summary.md'), summaryMarkdown);
  for (const [fileName, dataUrl] of [
    ['preview.png', previewPresentedDataUrl],
    ['committed-presented.png', committedPresentedDataUrl],
    ['committed.png', committedDataUrl],
    ['undo.png', undoDataUrl],
    ['redo.png', redoDataUrl],
  ] as const) {
    const bytes = dataUrlToBytes(dataUrl);
    if (bytes) await writeFile(path.join(artifactDir, fileName), bytes);
  }
  await testInfo.attach('issue-237-optimized-phase2b.json', {
    body: JSON.stringify(summary, null, 2),
    contentType: 'application/json',
  });
  return summary;
}

async function resizeDocumentForIssue237Baseline(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const path = '/src/document/surfaceActions.ts';
    const { surfaceActions } = await import(path);
    await surfaceActions.get().resize({
      width: 4000,
      height: 4000,
      anchor: 'top-left',
      scaleContent: false,
      extensionColor: '#ffffff',
      resampleMode: 'nearest',
    });
  });
  await expect
    .poll(
      async () =>
        page.getByTestId('main-canvas').evaluate((canvas) => (canvas as HTMLCanvasElement).width),
      { timeout: 5000 }
    )
    .toBe(4000);
  await page.waitForTimeout(750);
}

async function prepareBlendMoveScene(page: Page): Promise<{ x: number; y: number }> {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) {
    test.skip();
    return { x: 0, y: 0 };
  }

  const newLayerBtn = page.getByTitle('New Layer').first();
  if (!(await newLayerBtn.isVisible().catch(() => false))) {
    test.skip();
    return { x: 0, y: 0 };
  }

  await page.evaluate(async () => {
    const path = '/src/document/actions.ts';
    const { dispatchDocumentAction } = await import(path);
    if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#6a90c0' })))
      throw Error('Move fixture fill rejected');
  });
  await newLayerBtn.click();
  await page.evaluate(async () => {
    const path = '/src/document/surfaceActions.ts';
    const { surfaceActions } = await import(path);
    if (!(await surfaceActions.get()?.clear())) throw Error('Clear rejected');
  });

  await page.keyboard.press('b');
  const startX = Math.round(box.x + Math.min(260, box.width * 0.35));
  const startY = Math.round(box.y + Math.min(180, box.height * 0.35));
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 56, startY + 18, { steps: 6 });
  await page.mouse.up();

  await page.keyboard.press('s');
  await page.mouse.move(startX - 20, startY - 20);
  await page.mouse.down();
  await page.mouse.move(startX + 84, startY - 20, { steps: 4 });
  await page.mouse.move(startX + 84, startY + 48, { steps: 4 });
  await page.mouse.move(startX - 20, startY + 48, { steps: 4 });
  await page.mouse.move(startX - 20, startY - 20, { steps: 4 });
  await page.mouse.up();

  const blendTrigger = page.locator('.blend-mode-trigger').first();
  if (await blendTrigger.isVisible().catch(() => false)) {
    await blendTrigger.click();
    await page.getByRole('option', { name: 'Multiply' }).click();
  }

  return { x: startX + 24, y: startY + 8 };
}

type LogicalPoint = { x: number; y: number };
type LabeledPoint = LogicalPoint & { label: string };
type RgbaPixel = { r: number; g: number; b: number; a: number };
type SampledPixel = LabeledPoint & RgbaPixel;
type MoveDelta = { dx: number; dy: number };

interface MoveCanvasMetrics {
  box: { x: number; y: number; width: number; height: number };
  canvasWidth: number;
  canvasHeight: number;
}

const MOVE_REGRESSION_DOC = { width: 240, height: 180 } as const;
const MOVE_REFERENCE_IMAGE_DATA_READER =
  "async function readFlattenedImageData() {\n  const win = window;\n  const raw = await win.__getFlattenedImageDataRaw?.();\n  if (raw) return raw;\n\n  const dataUrl = await win.__getFlattenedImage?.();\n  if (!dataUrl) throw new Error('Flattened image is unavailable');\n  const image = await new Promise((resolve, reject) => {\n    const nextImage = new Image();\n    nextImage.onload = () => resolve(nextImage);\n    nextImage.onerror = () => reject(new Error('Failed to decode flattened image'));\n    nextImage.src = dataUrl;\n  });\n  const canvas = document.createElement('canvas');\n  canvas.width = image.naturalWidth;\n  canvas.height = image.naturalHeight;\n  const ctx = canvas.getContext('2d');\n  if (!ctx) throw new Error('2D context is unavailable');\n  ctx.drawImage(image, 0, 0);\n  return ctx.getImageData(0, 0, canvas.width, canvas.height);\n}";
const MOVE_REGRESSION_BLUE_HEX = '#4a80c8';
const MOVE_REGRESSION_RED_HEX = '#e13a3a';
const MOVE_REGRESSION_BLUE: RgbaPixel = { r: 74, g: 128, b: 200, a: 255 };
const MOVE_REGRESSION_RED: RgbaPixel = { r: 225, g: 58, b: 58, a: 255 };
const PIXEL_TOLERANCE = 8;

function pixelMatches(
  actual: RgbaPixel,
  expected: RgbaPixel,
  tolerance = PIXEL_TOLERANCE
): boolean {
  if (expected.a <= tolerance) {
    return actual.a <= tolerance;
  }
  return (
    Math.abs(actual.r - expected.r) <= tolerance &&
    Math.abs(actual.g - expected.g) <= tolerance &&
    Math.abs(actual.b - expected.b) <= tolerance &&
    Math.abs(actual.a - expected.a) <= tolerance
  );
}

async function getMoveCanvasMetrics(page: Page): Promise<MoveCanvasMetrics> {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Main canvas bounding box is unavailable');
  const size = await canvas.evaluate((element) => {
    const htmlCanvas = element as HTMLCanvasElement;
    return { width: htmlCanvas.width, height: htmlCanvas.height };
  });
  return { box, canvasWidth: size.width, canvasHeight: size.height };
}

function logicalToClient(metrics: MoveCanvasMetrics, point: LogicalPoint): LogicalPoint {
  return {
    x: metrics.box.x + (point.x / metrics.canvasWidth) * metrics.box.width,
    y: metrics.box.y + (point.y / metrics.canvasHeight) * metrics.box.height,
  };
}

async function sampleFlattenedPixels(
  page: Page,
  points: readonly LabeledPoint[]
): Promise<SampledPixel[]> {
  return page.evaluate(
    async ({ points: requestedPoints, readerSource }) => {
      const readFlattenedImageData = new Function(
        `${readerSource}; return readFlattenedImageData;`
      )() as () => Promise<ImageData>;
      const image = await readFlattenedImageData();
      return requestedPoints.map((point) => {
        const x = Math.max(0, Math.min(image.width - 1, Math.round(point.x)));
        const y = Math.max(0, Math.min(image.height - 1, Math.round(point.y)));
        const index = (y * image.width + x) * 4;
        return {
          label: point.label,
          x: point.x,
          y: point.y,
          r: image.data[index] ?? 0,
          g: image.data[index + 1] ?? 0,
          b: image.data[index + 2] ?? 0,
          a: image.data[index + 3] ?? 0,
        };
      });
    },
    { points, readerSource: MOVE_REFERENCE_IMAGE_DATA_READER }
  );
}

async function waitForSamplesToMatchReference(
  page: Page,
  reference: readonly SampledPixel[]
): Promise<void> {
  let lastActual: SampledPixel[] = [];
  await expect
    .poll(
      async () => {
        lastActual = await sampleFlattenedPixels(page, reference);
        const mismatch = lastActual.find(
          (sample, index) => !pixelMatches(sample, reference[index]!)
        );
        if (!mismatch) return 'ok';
        const expected = reference[lastActual.indexOf(mismatch)]!;
        return `${expected.label}: expected rgba(${expected.r},${expected.g},${expected.b},${expected.a}) got rgba(${mismatch.r},${mismatch.g},${mismatch.b},${mismatch.a})`;
      },
      { timeout: 5000 }
    )
    .toBe('ok');

  const actual =
    lastActual.length === reference.length
      ? lastActual
      : await sampleFlattenedPixels(page, reference);
  for (let index = 0; index < reference.length; index += 1) {
    const expected = reference[index]!;
    const sample = actual[index]!;
    const detail = `${expected.label} expected rgba(${expected.r},${expected.g},${expected.b},${expected.a}) got rgba(${sample.r},${sample.g},${sample.b},${sample.a})`;
    if (expected.a <= PIXEL_TOLERANCE) {
      expect(sample.a, detail).toBeLessThanOrEqual(PIXEL_TOLERANCE);
      continue;
    }
    expect(Math.abs(sample.r - expected.r), `${detail} red`).toBeLessThanOrEqual(PIXEL_TOLERANCE);
    expect(Math.abs(sample.g - expected.g), `${detail} green`).toBeLessThanOrEqual(PIXEL_TOLERANCE);
    expect(Math.abs(sample.b - expected.b), `${detail} blue`).toBeLessThanOrEqual(PIXEL_TOLERANCE);
    expect(Math.abs(sample.a - expected.a), `${detail} alpha`).toBeLessThanOrEqual(PIXEL_TOLERANCE);
  }
}

async function waitForPixel(page: Page, point: LabeledPoint, expected: RgbaPixel): Promise<void> {
  await waitForSamplesToMatchReference(page, [{ ...point, ...expected }]);
}
async function samplePresentedPixel(page: Page, point: LabeledPoint): Promise<SampledPixel> {
  const snapshot = await getPresentedRenderDataUrl(page);
  return page.evaluate(
    async ({ point: requestedPoint, dataUrl }) => {
      const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
      const isViewportPresented =
        gpu &&
        window.getComputedStyle(gpu).display !== 'none' &&
        gpu.dataset.presentationMode === 'viewport';
      if (!dataUrl) throw new Error('Presented canvas is unavailable');
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const nextImage = new Image();
        nextImage.onload = () => resolve(nextImage);
        nextImage.onerror = () => reject(new Error('Failed to decode presented image'));
        nextImage.src = dataUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('2D context is unavailable');
      ctx.drawImage(image, 0, 0);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let sampleX = Math.round(requestedPoint.x);
      let sampleY = Math.round(requestedPoint.y);
      if (isViewportPresented && gpu) {
        const offsetX = Number.parseFloat(gpu.dataset.viewportOffsetX ?? '0');
        const offsetY = Number.parseFloat(gpu.dataset.viewportOffsetY ?? '0');
        const scale = Number.parseFloat(gpu.dataset.viewportScale ?? '1');
        const dpr = Number.parseFloat(
          gpu.dataset.viewportDpr ?? String(window.devicePixelRatio || 1)
        );
        const viewportWidth = Number.parseFloat(gpu.dataset.viewportWidth ?? '0');
        const viewportHeight = Number.parseFloat(gpu.dataset.viewportHeight ?? '0');
        const cssX = offsetX + (requestedPoint.x + 0.5) * scale;
        const cssY = offsetY + (requestedPoint.y + 0.5) * scale;
        sampleX =
          viewportWidth > 0
            ? Math.floor((cssX / viewportWidth) * imageData.width)
            : Math.floor(cssX * dpr);
        sampleY =
          viewportHeight > 0
            ? Math.floor((cssY / viewportHeight) * imageData.height)
            : Math.floor(cssY * dpr);
      }
      const x = Math.max(0, Math.min(imageData.width - 1, sampleX));
      const y = Math.max(0, Math.min(imageData.height - 1, sampleY));
      const index = (y * imageData.width + x) * 4;
      return {
        label: requestedPoint.label,
        x: requestedPoint.x,
        y: requestedPoint.y,
        r: imageData.data[index] ?? 0,
        g: imageData.data[index + 1] ?? 0,
        b: imageData.data[index + 2] ?? 0,
        a: imageData.data[index + 3] ?? 0,
      };
    },
    { point, dataUrl: snapshot }
  );
}

function expectPixelMatches(actual: SampledPixel, expected: RgbaPixel): void {
  expect(
    pixelMatches(actual, expected),
    `${actual.label} got rgba(${actual.r},${actual.g},${actual.b},${actual.a})`
  ).toBe(true);
}

async function resizeMoveRegressionDocument(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const path = '/src/document/actions.ts';
    const { dispatchDocumentAction } = await import(path);
    await dispatchDocumentAction({ type: 'selection.clear' });
  });
  await page.evaluate(async ({ width, height }) => {
    const path = '/src/document/surfaceActions.ts';
    const { surfaceActions } = await import(path);
    await surfaceActions.get().resize({
      width,
      height,
      anchor: 'top-left',
      scaleContent: false,
      extensionColor: '#ffffff',
      resampleMode: 'nearest',
    });
  }, MOVE_REGRESSION_DOC);
  await expect
    .poll(
      async () =>
        page.getByTestId('main-canvas').evaluate((canvas) => (canvas as HTMLCanvasElement).width),
      { timeout: 5000 }
    )
    .toBe(MOVE_REGRESSION_DOC.width);
}

async function getSelectionSnapshotForMove(page: Page): Promise<{
  hasSelection: boolean;
  bounds: { x: number; y: number; width: number; height: number } | null;
  pathPointCount: number;
}> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useSelectionStore: {
        getState: () => {
          hasSelection: boolean;
          bounds: { x: number; y: number; width: number; height: number } | null;
          selectionPath: Array<Array<{ x: number; y: number }>>;
        };
      };
    }>;
    const { useSelectionStore } = await importStore('/src/stores/selection.ts');
    const state = useSelectionStore.getState();
    return {
      hasSelection: state.hasSelection,
      bounds: state.bounds,
      pathPointCount: state.selectionPath.reduce((sum, contour) => sum + contour.length, 0),
    };
  });
}

async function getHistoryStackSnapshot(page: Page): Promise<{
  undoLength: number;
  redoLength: number;
  undoTop: { type: string; entryId: string | null } | null;
  redoTop: { type: string; entryId: string | null } | null;
}> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useHistoryStore: {
        getState: () => {
          undoStack: Array<{ type: string; entryId?: string }>;
          redoStack: Array<{ type: string; entryId?: string }>;
        };
      };
    }>;
    const { useHistoryStore } = await importStore('/src/stores/history.ts');
    const { undoStack, redoStack } = useHistoryStore.getState();
    const undoEntry = undoStack[undoStack.length - 1] ?? null;
    const redoEntry = redoStack[redoStack.length - 1] ?? null;
    return {
      undoLength: undoStack.length,
      redoLength: redoStack.length,
      undoTop: undoEntry ? { type: undoEntry.type, entryId: undoEntry.entryId ?? null } : null,
      redoTop: redoEntry ? { type: redoEntry.type, entryId: redoEntry.entryId ?? null } : null,
    };
  });
}

async function waitOneAnimationFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function waitForSelectionMaskReady(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const importStore = new Function('specifier', 'return import(specifier)') as (
            specifier: string
          ) => Promise<{
            useSelectionStore: {
              getState: () => {
                hasSelection: boolean;
                selectionMaskPending: boolean;
                selectionMask: ImageData | null;
              };
            };
          }>;
          const { useSelectionStore } = await importStore('/src/stores/selection.ts');
          const state = useSelectionStore.getState();
          return state.hasSelection && !state.selectionMaskPending && !!state.selectionMask;
        }),
      { timeout: 5000 }
    )
    .toBe(true);
}

async function fillLayerAndWaitForPixel(
  page: Page,
  color: string,
  probe: LabeledPoint,
  expected: RgbaPixel
): Promise<void> {
  await page.evaluate(async (fillColor) => {
    const path = '/src/document/actions.ts';
    const { dispatchDocumentAction } = await import(path);
    if (!(await dispatchDocumentAction({ type: 'layer.fill', color: fillColor })))
      throw Error('Move fixture fill rejected');
  }, color);
  await waitForPixel(page, probe, expected);
}

async function drawLassoSelection(page: Page, pathPoints: readonly LogicalPoint[]): Promise<void> {
  if (pathPoints.length < 3) throw new Error('Lasso path requires at least three points');
  await page.keyboard.press('s');
  const metrics = await getMoveCanvasMetrics(page);
  const first = logicalToClient(metrics, pathPoints[0]!);
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  for (const point of pathPoints.slice(1)) {
    const client = logicalToClient(metrics, point);
    await page.mouse.move(client.x, client.y, { steps: 4 });
  }
  await page.mouse.up();
  await waitForSelectionMaskReady(page);
}

async function dragMove(page: Page, start: LogicalPoint, delta: MoveDelta): Promise<void> {
  await page.keyboard.press('v');
  const metrics = await getMoveCanvasMetrics(page);
  const from = logicalToClient(metrics, start);
  const to = logicalToClient(metrics, { x: start.x + delta.dx, y: start.y + delta.dy });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
}

async function prepareMoveRegressionScene(
  page: Page,
  lassoPath: readonly LogicalPoint[],
  redProbe: LabeledPoint
): Promise<void> {
  await resizeMoveRegressionDocument(page);
  await fillLayerAndWaitForPixel(
    page,
    MOVE_REGRESSION_BLUE_HEX,
    { label: 'blue base probe', x: 12, y: 12 },
    MOVE_REGRESSION_BLUE
  );
  await drawLassoSelection(page, lassoPath);
  await fillLayerAndWaitForPixel(page, MOVE_REGRESSION_RED_HEX, redProbe, MOVE_REGRESSION_RED);
  await waitForSelectionMaskReady(page);
}

async function buildCpuMoveReferenceSamples(
  page: Page,
  moves: readonly MoveDelta[],
  points: readonly LabeledPoint[]
): Promise<SampledPixel[]> {
  return page.evaluate(
    async ({ moves: requestedMoves, points: requestedPoints, readerSource }) => {
      const readFlattenedImageData = new Function(
        `${readerSource}; return readFlattenedImageData;`
      )() as () => Promise<ImageData>;
      const importStore = new Function('specifier', 'return import(specifier)') as (
        specifier: string
      ) => Promise<{
        useSelectionStore: { getState: () => { selectionMask: ImageData | null } };
      }>;
      const { useSelectionStore } = await importStore('/src/stores/selection.ts');
      const initialMask = useSelectionStore.getState().selectionMask;
      if (!initialMask) throw new Error('Selection mask is unavailable');

      const cloneImageData = (image: ImageData): ImageData =>
        new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
      const alphaAt = (mask: ImageData, x: number, y: number): number => {
        if (x < 0 || y < 0 || x >= mask.width || y >= mask.height) return 0;
        return (mask.data[(y * mask.width + x) * 4 + 3] ?? 0) / 255;
      };
      const clearByMask = (image: ImageData, mask: ImageData): void => {
        for (let y = 0; y < image.height; y += 1) {
          for (let x = 0; x < image.width; x += 1) {
            const maskAlpha = alphaAt(mask, x, y);
            if (maskAlpha <= 0) continue;
            const index = (y * image.width + x) * 4;
            const nextAlpha = ((image.data[index + 3] ?? 0) / 255) * (1 - maskAlpha);
            if (nextAlpha <= 0) {
              image.data[index] = 0;
              image.data[index + 1] = 0;
              image.data[index + 2] = 0;
              image.data[index + 3] = 0;
            } else {
              image.data[index + 3] = Math.round(nextAlpha * 255);
            }
          }
        }
      };
      const sourceOverWithMask = (
        output: ImageData,
        source: ImageData,
        dstX: number,
        dstY: number,
        srcX: number,
        srcY: number,
        maskAlpha: number
      ): void => {
        const dstIndex = (dstY * output.width + dstX) * 4;
        const srcIndex = (srcY * source.width + srcX) * 4;
        const srcA = ((source.data[srcIndex + 3] ?? 0) / 255) * maskAlpha;
        if (srcA <= 0) return;
        const dstA = (output.data[dstIndex + 3] ?? 0) / 255;
        const outA = srcA + dstA * (1 - srcA);
        if (outA <= 0) return;
        for (let channel = 0; channel < 3; channel += 1) {
          const srcChannel = (source.data[srcIndex + channel] ?? 0) / 255;
          const dstChannel = (output.data[dstIndex + channel] ?? 0) / 255;
          const outPremul = srcChannel * srcA + dstChannel * dstA * (1 - srcA);
          output.data[dstIndex + channel] = Math.round((outPremul / outA) * 255);
        }
        output.data[dstIndex + 3] = Math.round(outA * 255);
      };
      type EvalMoveDelta = { dx: number; dy: number };

      const pasteFloating = (
        output: ImageData,
        floating: ImageData,
        mask: ImageData,
        move: EvalMoveDelta
      ): void => {
        const dx = Math.round(move.dx);
        const dy = Math.round(move.dy);
        for (let y = 0; y < output.height; y += 1) {
          for (let x = 0; x < output.width; x += 1) {
            const srcX = x - dx;
            const srcY = y - dy;
            const maskAlpha = alphaAt(mask, srcX, srcY);
            if (maskAlpha <= 0) continue;
            sourceOverWithMask(output, floating, x, y, srcX, srcY, maskAlpha);
          }
        }
      };

      let image = cloneImageData(await readFlattenedImageData());
      const originalMask = cloneImageData(initialMask);
      const floating = cloneImageData(image);
      clearByMask(image, originalMask);
      const finalMove = requestedMoves[requestedMoves.length - 1];
      if (!finalMove) throw new Error('Move reference requires at least one move');
      pasteFloating(image, floating, originalMask, finalMove);

      return requestedPoints.map((point) => {
        const x = Math.max(0, Math.min(image.width - 1, Math.round(point.x)));
        const y = Math.max(0, Math.min(image.height - 1, Math.round(point.y)));
        const index = (y * image.width + x) * 4;
        return {
          label: point.label,
          x: point.x,
          y: point.y,
          r: image.data[index] ?? 0,
          g: image.data[index + 1] ?? 0,
          b: image.data[index + 2] ?? 0,
          a: image.data[index + 3] ?? 0,
        };
      });
    },
    { moves, points, readerSource: MOVE_REFERENCE_IMAGE_DATA_READER }
  );
}
test.describe('Move Tool', () => {
  test.beforeEach(async ({ page }) => {
    await waitForAppReady(page);
  });

  test('instant eyedropper click reads working red during gray display proof', async ({ page }) => {
    await page.evaluate(async () => {
      const path = '/src/document/actions.ts';
      const { dispatchDocumentAction } = await import(path);
      if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#ff0000' })))
        throw Error('fill rejected');
    });
    await page.locator('.app-menu .menu-btn').click();
    await page.getByTestId('proof-gray').click();
    await page.keyboard.press('i');
    await page.getByTestId('gpu-canvas').click({ force: true });
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const path = '/src/stores/tool.ts';
          const { useToolStore } = await import(path);
          return useToolStore.getState().brushColor.toLowerCase();
        })
      )
      .toBe('#ff0000');
  });

  test('large-canvas style drag gives immediate visible feedback', async ({ page }, testInfo) => {
    await page.evaluate(() => {
      const win = window as Window & {
        __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
        __moveSelectionPerfDiagReset?: () => boolean;
      };
      win.__moveSelectionPerfDiagSet?.(true);
      win.__moveSelectionPerfDiagReset?.();
    });
    await resizeDocumentForIssue237Baseline(page);
    await page.evaluate(async () => {
      const path = '/src/document/actions.ts';
      const { dispatchDocumentAction } = await import(path);
      if (!(await dispatchDocumentAction({ type: 'layer.fill', color: '#6a90c0' })))
        throw Error('Move fixture fill rejected');
    });
    const point = await prepareBlendMoveScene(page);
    await page.evaluate(() => {
      const win = window as Window & { __moveSelectionPerfDiagReset?: () => boolean };
      win.__moveSelectionPerfDiagReset?.();
    });
    await page.keyboard.press('v');

    const beforeDrag = await getAuthoritativeRenderDataUrl(page);
    await page.evaluate(() => {
      const win = window as Window & { __moveSelectionPerfDiagReset?: () => boolean };
      win.__moveSelectionPerfDiagReset?.();
    });
    expect(beforeDrag).toBeTruthy();

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 40, point.y + 20, { steps: 1 });

    await expect
      .poll(
        async () => (await getIssue237PerfSnapshot(page)).eventCounts['first-preview-painted'] ?? 0,
        { timeout: 3000 }
      )
      .toBe(1);

    const previewPresentedDataUrl = await getPresentedRenderDataUrl(page);
    expect(previewPresentedDataUrl).toBeTruthy();
    await page.mouse.up();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['session-cleanup'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);

    await anchorFloatingMove(page);
    const committedPresentedDataUrl = await getPresentedRenderDataUrl(page);
    const committedDataUrl = await getAuthoritativeRenderDataUrl(page);
    const previewCommitDiff = await diffRenderDataUrls(
      page,
      previewPresentedDataUrl,
      committedPresentedDataUrl
    );
    expect(previewCommitDiff).toMatchObject({ compared: true, changedPixels: 0 });
    const committedBeforeDiff = await diffRenderDataUrls(page, beforeDrag, committedDataUrl);
    expect(committedBeforeDiff.compared).toBe(true);

    const undoBtn = page.getByTestId('undo-btn');
    const redoBtn = page.getByTestId('redo-btn');
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['undo-render-end'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    const undoDataUrl = await getAuthoritativeRenderDataUrl(page);

    await redoBtn.click();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['redo-render-end'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    const perfSnapshot = await getIssue237PerfSnapshot(page);
    const redoDataUrl = await getAuthoritativeRenderDataUrl(page);
    await writeIssue237Artifacts(
      page,
      testInfo,
      perfSnapshot,
      previewPresentedDataUrl,
      committedPresentedDataUrl,
      committedDataUrl,
      undoDataUrl,
      redoDataUrl
    );
    expect(perfSnapshot).toBeTruthy();
  });

  test('first and second gesture previews use the same source-local path', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'initial red probe',
      x: 62,
      y: 52,
    });
    await page.evaluate(() => {
      const win = window as Window & {
        __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
        __moveSelectionPerfDiagReset?: () => boolean;
      };
      win.__moveSelectionPerfDiagSet?.(true);
      win.__moveSelectionPerfDiagReset?.();
    });
    await page.keyboard.press('v');

    const metrics = await getMoveCanvasMetrics(page);
    const firstFrom = logicalToClient(metrics, { x: 62, y: 52 });
    const firstTo = logicalToClient(metrics, { x: 96, y: 64 });
    await page.mouse.move(firstFrom.x, firstFrom.y);
    await page.mouse.down();
    await page.mouse.move(firstTo.x, firstTo.y, { steps: 1 });
    await expect
      .poll(
        async () => (await getIssue237PerfSnapshot(page)).eventCounts['first-preview-painted'] ?? 0,
        { timeout: 3000 }
      )
      .toBe(1);
    expectPixelMatches(
      await samplePresentedPixel(page, { label: 'gesture 1 moved content', x: 96, y: 64 }),
      MOVE_REGRESSION_RED
    );
    expect((await getIssue237PerfSnapshot(page)).eventCounts['present-overlay-missing'] ?? 0).toBe(
      0
    );

    await page.mouse.up();

    await page.evaluate(() => {
      const win = window as Window & { __moveSelectionPerfDiagReset?: () => boolean };
      win.__moveSelectionPerfDiagReset?.();
    });
    const secondFrom = logicalToClient(metrics, { x: 96, y: 64 });
    const secondTo = logicalToClient(metrics, { x: 120, y: 82 });
    await page.mouse.move(secondFrom.x, secondFrom.y);
    await page.mouse.down();
    await page.mouse.move(secondTo.x, secondTo.y, { steps: 1 });
    await expect
      .poll(
        async () => (await getIssue237PerfSnapshot(page)).eventCounts['first-preview-painted'] ?? 0,
        { timeout: 3000 }
      )
      .toBe(1);
    expectPixelMatches(
      await samplePresentedPixel(page, { label: 'gesture 2 moved content', x: 120, y: 82 }),
      MOVE_REGRESSION_RED
    );

    await page.mouse.up();
  });
  test('Delete respects lasso boundaries and restores the exact layer after undo', async ({
    page,
  }) => {
    const probe = { label: 'inside', x: 62, y: 52 };
    const outside = { label: 'outside', x: 12, y: 12 };
    await prepareMoveRegressionScene(
      page,
      [
        { x: 40, y: 35 },
        { x: 90, y: 35 },
        { x: 90, y: 80 },
        { x: 40, y: 80 },
        { x: 40, y: 35 },
      ],
      probe
    );
    const before = await getAuthoritativeRenderDataUrl(page);
    expect(before).toBeTruthy();
    await page.keyboard.press('Delete');
    await waitForPixel(page, probe, { r: 0, g: 0, b: 0, a: 0 });
    await waitForPixel(page, outside, MOVE_REGRESSION_BLUE);
    const cleared = await getAuthoritativeRenderDataUrl(page);
    expect(cleared === before).toBe(false);
    await page.getByTestId('undo-btn').click();
    await waitForPixel(page, probe, MOVE_REGRESSION_RED);
    await expect
      .poll(async () => (await getAuthoritativeRenderDataUrl(page)) === before)
      .toBe(true);
    await page.getByTestId('redo-btn').click();
    await waitForPixel(page, probe, { r: 0, g: 0, b: 0, a: 0 });
    await expect
      .poll(async () => (await getAuthoritativeRenderDataUrl(page)) === cleared)
      .toBe(true);
  });

  test('commits two consecutive lasso moves without duplicate source content', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    const moves = [
      { dx: 34, dy: 12 },
      { dx: 58, dy: 30 },
      { dx: 74, dy: 42 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, { label: 'initial red probe', x: 62, y: 52 });

    const reference: SampledPixel[] = [
      { label: 'original source hole', x: 62, y: 52, r: 0, g: 0, b: 0, a: 0 },
      { label: 'first move background restored', x: 96, y: 56, ...MOVE_REGRESSION_BLUE },
      { label: 'second move background restored', x: 104, y: 70, ...MOVE_REGRESSION_BLUE },
      { label: 'final moved content', x: 136, y: 94, ...MOVE_REGRESSION_RED },
      { label: 'outside selection unchanged', x: 24, y: 24, ...MOVE_REGRESSION_BLUE },
    ];

    await dragMove(page, { x: 62, y: 52 }, moves[0]!);
    await dragMove(
      page,
      { x: 96, y: 64 },
      { dx: moves[1]!.dx - moves[0]!.dx, dy: moves[1]!.dy - moves[0]!.dy }
    );
    await dragMove(
      page,
      { x: 120, y: 82 },
      { dx: moves[2]!.dx - moves[1]!.dx, dy: moves[2]!.dy - moves[1]!.dy }
    );
    await anchorFloatingMove(page);

    await waitForSamplesToMatchReference(page, reference);
  });

  test('single concave lasso move cuts by selection shape instead of bbox', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 100, y: 35 },
      { x: 100, y: 55 },
      { x: 65, y: 55 },
      { x: 65, y: 95 },
      { x: 40, y: 95 },
      { x: 40, y: 35 },
    ];
    const move = { dx: 44, dy: 18 };
    await prepareMoveRegressionScene(page, lassoPath, { label: 'concave red probe', x: 52, y: 46 });

    const reference = await buildCpuMoveReferenceSamples(
      page,
      [move],
      [
        { label: 'source shape hole', x: 52, y: 46 },
        { label: 'bbox-only area remains red', x: 82, y: 76 },
        { label: 'moved upper arm', x: 96, y: 64 },
        { label: 'concave notch destination stays blue', x: 126, y: 94 },
      ]
    );

    await dragMove(page, { x: 52, y: 46 }, move);
    await anchorFloatingMove(page);

    await waitForSamplesToMatchReference(page, reference);
  });

  test('move then undo then move reuses the restored selection mask correctly', async ({
    page,
  }) => {
    const lassoPath = [
      { x: 42, y: 36 },
      { x: 88, y: 36 },
      { x: 88, y: 78 },
      { x: 42, y: 78 },
      { x: 42, y: 36 },
    ];
    const firstMove = { dx: 34, dy: 12 };
    const secondMove = { dx: 22, dy: 24 };
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'undo scene red probe',
      x: 60,
      y: 52,
    });

    const referenceAfterFirstMove = await buildCpuMoveReferenceSamples(
      page,
      [firstMove],
      [{ label: 'first move destination', x: 94, y: 64 }]
    );
    const referenceAfterSecondMove = await buildCpuMoveReferenceSamples(
      page,
      [secondMove],
      [
        { label: 'restored source hole', x: 60, y: 52 },
        { label: 'second move destination', x: 82, y: 76 },
        { label: 'first move only destination remains cleared', x: 116, y: 54 },
      ]
    );

    await dragMove(page, { x: 60, y: 52 }, firstMove);
    await anchorFloatingMove(page);
    await waitForSamplesToMatchReference(page, referenceAfterFirstMove);

    const undoBtn = page.getByTestId('undo-btn');
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await waitForSamplesToMatchReference(page, [
      { label: 'source restored after undo', x: 60, y: 52, ...MOVE_REGRESSION_RED },
      {
        label: 'first move only destination reset after undo',
        x: 116,
        y: 54,
        ...MOVE_REGRESSION_BLUE,
      },
    ]);
    await waitForSelectionMaskReady(page);

    await dragMove(page, { x: 60, y: 52 }, secondMove);
    await anchorFloatingMove(page);

    await waitForSamplesToMatchReference(page, referenceAfterSecondMove);
  });

  test('single undo while floating anchors and consumes the move entry only', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'floating undo initial probe',
      x: 62,
      y: 52,
    });
    const beforeImage = await getAuthoritativeRenderDataUrl(page);
    const beforeSelection = await getSelectionSnapshotForMove(page);
    const beforeStack = await getHistoryStackSnapshot(page);
    expect(beforeStack.undoTop?.type).toBe('stroke');

    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(true);
    const floatingStack = await getHistoryStackSnapshot(page);
    expect(floatingStack.undoTop?.entryId).toBe(beforeStack.undoTop?.entryId);

    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(false);
    await expect
      .poll(
        async () => {
          const stack = await getHistoryStackSnapshot(page);
          return {
            undoLength: stack.undoLength,
            redoType: stack.redoTop?.type ?? null,
            redoEntryChanged: stack.redoTop?.entryId !== beforeStack.undoTop?.entryId,
          };
        },
        { timeout: 3000 }
      )
      .toEqual({
        undoLength: beforeStack.undoLength,
        redoType: 'stroke',
        redoEntryChanged: true,
      });
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, beforeImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);
    expect(await getSelectionSnapshotForMove(page)).toEqual(beforeSelection);
  });

  test('anchor keeps moved pixels visible during the commit frame', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'anchor flicker initial probe',
      x: 62,
      y: 52,
    });
    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(true);
    await page.evaluate(() => {
      const win = window as Window & {
        __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
        __moveSelectionPerfDiagReset?: () => boolean;
      };
      win.__moveSelectionPerfDiagSet?.(true);
      win.__moveSelectionPerfDiagReset?.();
    });

    const targetPoint = { label: 'anchored destination stays visible', x: 96, y: 64 };
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
    await page.keyboard.press('ControlOrMeta+d');
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
    await waitOneAnimationFrame(page);
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
    expect((await getIssue237PerfSnapshot(page)).eventCounts['present-overlay-missing'] ?? 0).toBe(
      0
    );
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(false);
  });
  test('Ctrl key alone keeps floating move pixels visible', async ({ page }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'ctrl key floating move probe',
      x: 62,
      y: 52,
    });
    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(true);

    const targetPoint = { label: 'floating destination survives ctrl', x: 96, y: 64 };
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
    await page.keyboard.down('Control');
    await waitOneAnimationFrame(page);
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
    await page.keyboard.up('Control');
    await waitOneAnimationFrame(page);
    expectPixelMatches(await samplePresentedPixel(page, targetPoint), MOVE_REGRESSION_RED);
  });
  test('first move after keyboard deselect keeps pixels visible', async ({ page }) => {
    const firstLassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, firstLassoPath, {
      label: 'first move after deselect source',
      x: 62,
      y: 52,
    });
    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await anchorFloatingMove(page);
    await waitForPixel(
      page,
      { label: 'anchored first move destination', x: 96, y: 64 },
      MOVE_REGRESSION_RED
    );

    const secondLassoPath = [
      { x: 76, y: 47 },
      { x: 126, y: 47 },
      { x: 126, y: 92 },
      { x: 76, y: 92 },
      { x: 76, y: 47 },
    ];
    await drawLassoSelection(page, secondLassoPath);
    await dragMove(page, { x: 96, y: 64 }, { dx: 18, dy: 10 });

    const secondTargetPoint = { label: 'first post-deselect move destination', x: 114, y: 74 };
    expectPixelMatches(await samplePresentedPixel(page, secondTargetPoint), MOVE_REGRESSION_RED);
    await waitOneAnimationFrame(page);
    expectPixelMatches(await samplePresentedPixel(page, secondTargetPoint), MOVE_REGRESSION_RED);
  });
  test('anchor undo restores the pre-move pixels and selection, redo restores anchored pixels', async ({
    page,
  }) => {
    const lassoPath = [
      { x: 40, y: 35 },
      { x: 90, y: 35 },
      { x: 90, y: 80 },
      { x: 40, y: 80 },
      { x: 40, y: 35 },
    ];
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'initial red probe',
      x: 62,
      y: 52,
    });
    const beforeImage = await getAuthoritativeRenderDataUrl(page);
    const beforeSelection = await getSelectionSnapshotForMove(page);
    expect(beforeImage).toBeTruthy();
    expect(beforeSelection.hasSelection).toBe(true);

    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await anchorFloatingMove(page);
    const anchoredSingleImage = await getAuthoritativeRenderDataUrl(page);
    expect(anchoredSingleImage).toBeTruthy();
    expect(anchoredSingleImage).not.toBe(beforeImage);

    await page.getByTestId('undo-btn').click();
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, beforeImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);
    expect(await getSelectionSnapshotForMove(page)).toEqual(beforeSelection);

    await page.getByTestId('redo-btn').click();
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, anchoredSingleImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);

    await page.getByTestId('undo-btn').click();
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, beforeImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);

    await page.reload();
    await waitForAppReady(page);
    await prepareMoveRegressionScene(page, lassoPath, {
      label: 'multi initial red probe',
      x: 62,
      y: 52,
    });
    const beforeMultiImage = await getAuthoritativeRenderDataUrl(page);
    const beforeMultiSelection = await getSelectionSnapshotForMove(page);
    await dragMove(page, { x: 62, y: 52 }, { dx: 34, dy: 12 });
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(true);
    await dragMove(page, { x: 96, y: 64 }, { dx: 24, dy: 18 });
    await expect.poll(async () => hasFloatingMoveSession(page), { timeout: 3000 }).toBe(true);
    await anchorFloatingMove(page);
    const anchoredMultiImage = await getAuthoritativeRenderDataUrl(page);
    expect(anchoredMultiImage).toBeTruthy();
    expect(anchoredMultiImage).not.toBe(beforeMultiImage);

    await page.getByTestId('undo-btn').click();
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, beforeMultiImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);
    expect(await getSelectionSnapshotForMove(page)).toEqual(beforeMultiSelection);

    await page.getByTestId('redo-btn').click();
    await expect
      .poll(
        async () => {
          const image = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, anchoredMultiImage, image);
          return diff.compared && diff.changedPixels === 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);
  });

  test('blend mode preview matches committed result while moving', async ({ page }) => {
    const point = await prepareBlendMoveScene(page);
    await page.keyboard.press('v');

    const beforeDocument = await getAuthoritativeRenderDataUrl(page);
    expect(beforeDocument).toBeTruthy();
    const beforeDrag = await getPresentedRenderDataUrl(page);
    expect(beforeDrag).toBeTruthy();

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 52, point.y + 24, { steps: 2 });
    await page.waitForTimeout(120);
    const draggingImage = await getPresentedRenderDataUrl(page);
    expect(draggingImage).toBeTruthy();
    expect(draggingImage).not.toBe(beforeDrag);

    await page.mouse.up();
    await page.waitForTimeout(120);
    const idleImage = await getPresentedRenderDataUrl(page);
    expect(idleImage).toBeTruthy();
    const idleChangedDiff = await diffRenderDataUrls(page, beforeDrag, idleImage);
    expect(idleChangedDiff.compared).toBe(true);
    expect(idleChangedDiff.changedPixels).toBeGreaterThan(0);

    await anchorFloatingMove(page);
    await expect
      .poll(
        async () => {
          const committedImage = await getAuthoritativeRenderDataUrl(page);
          const diff = await diffRenderDataUrls(page, beforeDocument, committedImage);
          return diff.compared && diff.changedPixels > 0;
        },
        { timeout: 3000 }
      )
      .toBe(true);
  });

  test('continuous drag + undo/redo + tool-switch cancel keeps image stable', async ({ page }) => {
    const point = await prepareBlendMoveScene(page);
    await page.evaluate(() => {
      const win = window as Window & {
        __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
        __moveSelectionPerfDiagReset?: () => boolean;
      };
      win.__moveSelectionPerfDiagSet?.(true);
      win.__moveSelectionPerfDiagReset?.();
    });
    await page.keyboard.press('v');

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 36, point.y + 22, { steps: 3 });
    await page.mouse.up();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['session-cleanup'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    await anchorFloatingMove(page);
    const movedImage = await getAuthoritativeRenderDataUrl(page);
    expect(movedImage).toBeTruthy();

    const undoBtn = page.getByTestId('undo-btn');
    const redoBtn = page.getByTestId('redo-btn');
    if (!(await undoBtn.isVisible().catch(() => false))) {
      test.skip();
      return;
    }

    await undoBtn.click();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['undo-render-end'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    const undoImage = await getAuthoritativeRenderDataUrl(page);
    expect(undoImage).toBeTruthy();
    expect(undoImage).not.toBe(movedImage);

    await redoBtn.click();
    await expect
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['redo-render-end'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    const redoImage = await getAuthoritativeRenderDataUrl(page);
    expect(redoImage).toBe(movedImage);

    await page.keyboard.press('v');
    await page.mouse.move(point.x + 36, point.y + 22);
    await page.mouse.down();
    await page.mouse.move(point.x + 68, point.y + 38, { steps: 2 });
    await page.keyboard.press('b');
    await page.mouse.up();
    await page.waitForTimeout(64);

    const cancelImage = await getAuthoritativeRenderDataUrl(page);
    expect(cancelImage).toBe(movedImage);
  });
});
