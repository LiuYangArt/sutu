import { expect, test, type Page } from '@playwright/test';

test.setTimeout(120000);

interface Metrics {
  box: { x: number; y: number; width: number; height: number };
  canvasWidth: number;
  canvasHeight: number;
}

interface RgbaPixel {
  r: number;
  g: number;
  b: number;
  a: number;
}

type LogicalPoint = { x: number; y: number };
type LabeledPoint = LogicalPoint & { label: string };
type SampledPixel = LabeledPoint & RgbaPixel;

interface Issue237PerfSnapshot {
  eventCounts: Record<string, number>;
}

const BLUE_HEX = '#4a80c8';
const GREEN_HEX = '#47a86b';
const RED_HEX = '#e13a3a';
const BLUE: RgbaPixel = { r: 74, g: 128, b: 200, a: 255 };
const RED: RgbaPixel = { r: 225, g: 58, b: 58, a: 255 };
const PIXEL_TOLERANCE = 8;

async function waitForAppReady(page: Page): Promise<void> {
  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  const openWebButton = page.getByRole('button', { name: 'Open Web' });
  if (await openWebButton.isVisible().catch(() => false)) {
    await openWebButton.click();
  }
  await expect(page.getByTestId('main-canvas')).toBeVisible({ timeout: 20000 });
}

async function getMetrics(page: Page): Promise<Metrics> {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Main canvas bounding box is unavailable');
  const size = await canvas.evaluate((element) => {
    const canvasElement = element as HTMLCanvasElement;
    return { width: canvasElement.width, height: canvasElement.height };
  });
  return { box, canvasWidth: size.width, canvasHeight: size.height };
}

function logicalToClient(metrics: Metrics, point: LogicalPoint): LogicalPoint {
  return {
    x: metrics.box.x + (point.x / metrics.canvasWidth) * metrics.box.width,
    y: metrics.box.y + (point.y / metrics.canvasHeight) * metrics.box.height,
  };
}

function pixelMatches(actual: RgbaPixel, expected: RgbaPixel): boolean {
  if (expected.a <= PIXEL_TOLERANCE) return actual.a <= PIXEL_TOLERANCE;
  return (
    Math.abs(actual.r - expected.r) <= PIXEL_TOLERANCE &&
    Math.abs(actual.g - expected.g) <= PIXEL_TOLERANCE &&
    Math.abs(actual.b - expected.b) <= PIXEL_TOLERANCE &&
    Math.abs(actual.a - expected.a) <= PIXEL_TOLERANCE
  );
}

function expectPixel(actual: RgbaPixel, expected: RgbaPixel, label: string): void {
  const detail = `${label}: expected rgba(${expected.r},${expected.g},${expected.b},${expected.a}) got rgba(${actual.r},${actual.g},${actual.b},${actual.a})`;
  if (expected.a <= PIXEL_TOLERANCE) {
    expect(actual.a, detail).toBeLessThanOrEqual(PIXEL_TOLERANCE);
    return;
  }
  expect(pixelMatches(actual, expected), detail).toBe(true);
}

async function enableMoveDiag(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as Window & {
      __moveSelectionPerfDiagSet?: (enabled: boolean) => boolean;
      __moveSelectionPerfDiagReset?: () => boolean;
    };
    win.__moveSelectionPerfDiagSet?.(true);
    win.__moveSelectionPerfDiagReset?.();
  });
}

async function resizeLargeDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as Window & { __canvasResize?: (options: unknown) => void };
    win.__canvasResize?.({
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
}

async function addRasterLayer(page: Page, name: string): Promise<string> {
  return page.evaluate(async (layerName) => {
    const importStore = new Function('s', 'return import(s)') as (specifier: string) => Promise<{
      useDocumentStore: {
        getState: () => {
          activeLayerId: string | null;
          addLayer: (config: { name: string; type: 'raster'; placement?: 'top' }) => void;
        };
      };
    }>;
    const { useDocumentStore } = await importStore('/src/stores/document.ts');
    useDocumentStore.getState().addLayer({ name: layerName, type: 'raster', placement: 'top' });
    const layerId = useDocumentStore.getState().activeLayerId;
    if (!layerId) throw new Error('Failed to create layer');
    return layerId;
  }, name);
}

async function createThreeLayerDocument(page: Page): Promise<void> {
  await resizeLargeDocument(page);
  await fillLayer(page, BLUE_HEX);
  const middleLayerId = await addRasterLayer(page, 'middle');
  await fillLayer(page, GREEN_HEX);
  const activeLayerId = await addRasterLayer(page, 'move-target');
  await fillLayer(page, RED_HEX);
  await page.evaluate(
    async ({ middleId, activeId }) => {
      const win = window as Window & {
        __loadLayerImages?: (
          layersData: Array<{
            id: string;
            rgbaBytes: Uint8Array;
            rgbaWidth: number;
            rgbaHeight: number;
            skipThumbnail?: boolean;
          }>
        ) => Promise<void>;
      };
      const clear = (id: string) =>
        win.__loadLayerImages?.([
          {
            id,
            rgbaBytes: new Uint8Array(4000 * 4000 * 4),
            rgbaWidth: 4000,
            rgbaHeight: 4000,
            skipThumbnail: true,
          },
        ]);
      await clear(middleId);
      await clear(activeId);
    },
    { middleId: middleLayerId, activeId: activeLayerId }
  );
  await page.waitForTimeout(300);
}

async function fillLayer(page: Page, color: string): Promise<void> {
  await page.evaluate(async (fillColor) => {
    const path = '/src/document/actions.ts';
    const { dispatchDocumentAction } = await import(path);
    if (!(await dispatchDocumentAction({ type: 'layer.fill', color: fillColor })))
      throw Error('Move fixture fill rejected');
  }, color);
}

async function drawLasso(page: Page, path: readonly LogicalPoint[]): Promise<void> {
  await page.keyboard.press('s');
  const metrics = await getMetrics(page);
  const first = logicalToClient(metrics, path[0]!);
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  for (const point of path.slice(1)) {
    const client = logicalToClient(metrics, point);
    await page.mouse.move(client.x, client.y, { steps: 4 });
  }
  await page.mouse.up();
  await page.waitForTimeout(500);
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
async function getMoveDiagSnapshot(page: Page): Promise<Issue237PerfSnapshot> {
  const summary = await page.evaluate(() => {
    const win = window as Window & { __moveSelectionPerfDiagSnapshot?: () => unknown };
    return win.__moveSelectionPerfDiagSnapshot?.();
  });
  expect(summary).toBeTruthy();
  return summary as Issue237PerfSnapshot;
}

async function getSessionCleanupCount(page: Page): Promise<number> {
  return (await getMoveDiagSnapshot(page)).eventCounts['session-cleanup'] ?? 0;
}

async function getHistoryStrokeEntryCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useHistoryStore: { getState: () => { undoStack: Array<{ type: string }> } };
    }>;
    const { useHistoryStore } = await importStore('/src/stores/history.ts');
    return useHistoryStore.getState().undoStack.filter((entry) => entry.type === 'stroke').length;
  });
}

async function getHistoryUndoSnapshot(page: Page): Promise<{
  length: number;
  latestType: string | null;
  strokeCount: number;
}> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useHistoryStore: { getState: () => { undoStack: Array<{ type: string }> } };
    }>;
    const { useHistoryStore } = await importStore('/src/stores/history.ts');
    const undoStack = useHistoryStore.getState().undoStack;
    return {
      length: undoStack.length,
      latestType: undoStack[undoStack.length - 1]?.type ?? null,
      strokeCount: undoStack.filter((entry) => entry.type === 'stroke').length,
    };
  });
}

async function undoOneStrokeEntry(page: Page): Promise<void> {
  const snapshot = await getHistoryUndoSnapshot(page);
  expect(snapshot.latestType, 'top history entry must be the stroke under test').toBe('stroke');
  await page.keyboard.press('Control+Z');
  await expect
    .poll(() => getHistoryStrokeEntryCount(page), { timeout: 5000 })
    .toBe(snapshot.strokeCount - 1);
}

async function undoOneSelectionEntry(page: Page): Promise<void> {
  const snapshot = await getHistoryUndoSnapshot(page);
  expect(snapshot.latestType, 'top history entry must be an explicit selection entry').toBe(
    'selection'
  );
  await page.keyboard.press('Control+Z');
  await expect
    .poll(async () => (await getHistoryUndoSnapshot(page)).length, { timeout: 5000 })
    .toBe(snapshot.length - 1);
}
async function getHistorySnapshotModes(page: Page): Promise<Array<'cpu' | 'gpu'>> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useHistoryStore: {
        getState: () => { undoStack: Array<{ type: string; snapshotMode?: 'cpu' | 'gpu' }> };
      };
    }>;
    const { useHistoryStore } = await importStore('/src/stores/history.ts');
    return useHistoryStore
      .getState()
      .undoStack.filter((entry) => entry.type === 'stroke')
      .map((entry) => entry.snapshotMode ?? 'cpu');
  });
}

async function getGpuHistoryStats(page: Page): Promise<{ usedBytes: number; budgetBytes: number }> {
  return page.evaluate(() => {
    const win = window as Window & { __gpuStrokeHistoryStats?: () => unknown };
    return win.__gpuStrokeHistoryStats?.() as { usedBytes: number; budgetBytes: number };
  });
}

async function setActiveLayerByName(page: Page, layerName: string): Promise<string> {
  return page.evaluate(async (name) => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useDocumentStore: {
        getState: () => {
          layers: Array<{ id: string; name: string }>;
          setActiveLayer: (id: string) => void;
        };
      };
    }>;
    const { useDocumentStore } = await importStore('/src/stores/document.ts');
    const layer = useDocumentStore.getState().layers.find((candidate) => candidate.name === name);
    if (!layer) throw new Error(`Layer not found: ${name}`);
    useDocumentStore.getState().setActiveLayer(layer.id);
    return layer.id;
  }, layerName);
}

async function sampleFlattenedPixels(
  page: Page,
  points: readonly LabeledPoint[]
): Promise<SampledPixel[]> {
  return page.evaluate(async (requestedPoints) => {
    const win = window as Window & {
      __getFlattenedImageDataRaw?: () => Promise<ImageData>;
    };
    const image = await win.__getFlattenedImageDataRaw?.();
    if (!image) throw new Error('Flattened image data is unavailable');
    return requestedPoints.map((point) => {
      const x = Math.max(0, Math.min(image.width - 1, Math.round(point.x)));
      const y = Math.max(0, Math.min(image.height - 1, Math.round(point.y)));
      const index = (y * image.width + x) * 4;
      return {
        ...point,
        r: image.data[index] ?? 0,
        g: image.data[index + 1] ?? 0,
        b: image.data[index + 2] ?? 0,
        a: image.data[index + 3] ?? 0,
      };
    });
  }, points);
}

async function samplePresentedPixel(page: Page, point: LogicalPoint): Promise<RgbaPixel> {
  return page.evaluate(async (requestedPoint) => {
    const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
    const main = document.querySelector('[data-testid="main-canvas"]') as HTMLCanvasElement | null;
    const useGpu = Boolean(gpu && window.getComputedStyle(gpu).display !== 'none');
    const source = useGpu ? gpu : main;
    if (!source) throw new Error('Presented canvas is unavailable');
    const isViewportPresented = useGpu && gpu?.dataset.presentationMode === 'viewport';
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const nextImage = new Image();
      nextImage.onload = () => resolve(nextImage);
      nextImage.onerror = () => reject(new Error('Failed to decode presented canvas'));
      nextImage.src = source.toDataURL('image/png');
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D context is unavailable');
    ctx.drawImage(image, 0, 0);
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
          ? Math.floor((cssX / viewportWidth) * canvas.width)
          : Math.floor(cssX * dpr);
      sampleY =
        viewportHeight > 0
          ? Math.floor((cssY / viewportHeight) * canvas.height)
          : Math.floor(cssY * dpr);
    }
    const x = Math.max(0, Math.min(canvas.width - 1, sampleX));
    const y = Math.max(0, Math.min(canvas.height - 1, sampleY));
    const pixel = ctx.getImageData(x, y, 1, 1).data;
    return { r: pixel[0] ?? 0, g: pixel[1] ?? 0, b: pixel[2] ?? 0, a: pixel[3] ?? 0 };
  }, point);
}
async function getSelectionBounds(
  page: Page
): Promise<{ x: number; y: number; width: number; height: number }> {
  return page.evaluate(async () => {
    const importStore = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<{
      useSelectionStore?: {
        getState: () => { bounds: { x: number; y: number; width: number; height: number } | null };
      };
      useSelectionMovePreviewStore?: { getState: () => { offsetX: number; offsetY: number } };
    }>;
    const [{ useSelectionStore }, { useSelectionMovePreviewStore }] = await Promise.all([
      importStore('/src/stores/selection.ts'),
      importStore('/src/stores/selectionMovePreview.ts'),
    ]);
    const bounds = useSelectionStore?.getState().bounds;
    if (!bounds) throw new Error('Selection bounds are unavailable');
    const preview = useSelectionMovePreviewStore?.getState() ?? { offsetX: 0, offsetY: 0 };
    return {
      x: bounds.x + preview.offsetX,
      y: bounds.y + preview.offsetY,
      width: bounds.width,
      height: bounds.height,
    };
  });
}

function expectCenterAligned(
  bounds: { x: number; y: number; width: number; height: number },
  expectedCenter: LogicalPoint,
  label: string
): void {
  expect(bounds.x + bounds.width / 2, `${label} x center`).toBeCloseTo(expectedCenter.x, 0);
  expect(bounds.y + bounds.height / 2, `${label} y center`).toBeCloseTo(expectedCenter.y, 0);
}

test.describe('Floating Selection Move On Large Canvas', () => {
  test('commits ten repeated floating moves with preview alignment and budget fallback safety', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 3200, height: 2200 });
    const hardFailures: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        text.includes('GPU move commit failed') ||
        text.includes('initial placement abort') ||
        text.includes('Failed to anchor floating move')
      ) {
        hardFailures.push(text);
      }
    });
    page.on('pageerror', (error) => hardFailures.push(error.message));

    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await createThreeLayerDocument(page);

    await drawLasso(page, [
      { x: 600, y: 600 },
      { x: 1500, y: 620 },
      { x: 1480, y: 1300 },
      { x: 620, y: 1280 },
      { x: 600, y: 600 },
    ]);
    await fillLayer(page, RED_HEX);
    await page.waitForTimeout(300);

    const stablePreviewProbe = { x: 500, y: 1000 };
    const previewBeforeGesture = await samplePresentedPixel(page, stablePreviewProbe);
    expectPixel(previewBeforeGesture, BLUE, 'preview probe before moving');

    const initialHistoryStrokeCount = await getHistoryStrokeEntryCount(page);
    await page.keyboard.press('v');
    const metrics = await getMetrics(page);
    const startCenter = { x: 1050, y: 950 };
    const deltas = [
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: 120, dy: 45 },
      { dx: -55, dy: -30 },
      { dx: 95, dy: 35 },
      { dx: -40, dy: 25 },
    ];
    let totalDx = 0;
    let totalDy = 0;

    for (let index = 0; index < deltas.length; index += 1) {
      const delta = deltas[index]!;
      const from = logicalToClient(metrics, {
        x: startCenter.x + totalDx,
        y: startCenter.y + totalDy,
      });
      const to = logicalToClient(metrics, {
        x: startCenter.x + totalDx + delta.dx,
        y: startCenter.y + totalDy + delta.dy,
      });
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      if (index === 0 || index === 2) {
        const currentDx = totalDx + delta.dx;
        const currentDy = totalDy + delta.dy;
        const [duringContent, oldProbe] = await Promise.all([
          samplePresentedPixel(page, {
            x: startCenter.x + currentDx,
            y: startCenter.y + currentDy,
          }),
          samplePresentedPixel(page, stablePreviewProbe),
        ]);
        expectPixel(duringContent, RED, `gesture ${index + 1} preview content at ants offset`);
        expectPixel(oldProbe, BLUE, `gesture ${index + 1} preview old destination restored`);
        const bounds = await getSelectionBounds(page);
        expectCenterAligned(
          bounds,
          { x: startCenter.x + currentDx, y: startCenter.y + currentDy },
          `gesture ${index + 1} marching ants`
        );
      }
      await page.mouse.up();
      totalDx += delta.dx;
      totalDy += delta.dy;

      await expect.poll(() => getSessionCleanupCount(page), { timeout: 7000 }).toBe(index + 1);
      await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);
    }

    const summary = await getMoveDiagSnapshot(page);
    expect(summary.eventCounts['commit-start'] ?? 0).toBe(0);
    expect(summary.eventCounts['commit-success'] ?? 0).toBe(0);
    expect(summary.eventCounts['session-cleanup'] ?? 0).toBe(10);
    expect(summary.eventCounts['commit-fail'] ?? 0).toBe(0);
    expect(summary.eventCounts['history-capture-start'] ?? 0).toBe(0);
    expect(hardFailures).toEqual([]);

    await page.keyboard.press('Control+D');
    await expect
      .poll(() => getHistoryStrokeEntryCount(page), { timeout: 5000 })
      .toBe(initialHistoryStrokeCount + 1);

    const finalSamples = await sampleFlattenedPixels(page, [
      { label: 'initial source hole', x: 1050, y: 950 },
      { label: 'restored gesture 1 destination', x: 1170, y: 995 },
      { label: 'restored gesture 2 destination', x: 1290, y: 1040 },
      { label: 'restored gesture 4 destination', x: 1200, y: 1400 },
      { label: 'restored gesture 7 destination', x: 1800, y: 930 },
      { label: 'restored gesture 8 destination', x: 1400, y: 1400 },
      { label: 'restored gesture 9 destination', x: 2200, y: 940 },
      { label: 'final moved content', x: startCenter.x + totalDx, y: startCenter.y + totalDy },
      { label: 'middle layer cleared probe', x: 2200, y: 2200 },
      { label: 'outside canvas background', x: 3600, y: 3600 },
    ]);

    const expectedByLabel: Record<string, RgbaPixel> = {
      'initial source hole': BLUE,
      'restored gesture 1 destination': BLUE,
      'restored gesture 2 destination': BLUE,
      'restored gesture 4 destination': BLUE,
      'restored gesture 7 destination': BLUE,
      'restored gesture 8 destination': BLUE,
      'restored gesture 9 destination': BLUE,
      'final moved content': RED,
      'middle layer cleared probe': BLUE,
      'outside canvas background': BLUE,
    };

    for (const sample of finalSamples) {
      expectPixel(sample, expectedByLabel[sample.label]!, sample.label);
    }
  });

  test('keeps off-canvas selection geometry intact when moved back from the edge', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 3200, height: 2200 });
    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await createThreeLayerDocument(page);
    await setActiveLayerByName(page, 'move-target');

    const basePath: readonly LogicalPoint[] = [
      { x: 120, y: 620 },
      { x: 240, y: 620 },
      { x: 240, y: 740 },
      { x: 120, y: 740 },
      { x: 120, y: 620 },
    ];
    const startCenter = { x: 180, y: 680 };
    await drawLasso(page, basePath);
    await fillLayer(page, RED_HEX);
    await page.waitForTimeout(300);
    const initialBounds = await getSelectionBounds(page);

    await page.keyboard.press('v');
    const metrics = await getMetrics(page);
    const firstFrom = logicalToClient(metrics, startCenter);
    const offscreenCenter = { x: startCenter.x - 200, y: startCenter.y };
    const firstTo = logicalToClient(metrics, offscreenCenter);
    await page.mouse.move(firstFrom.x, firstFrom.y);
    await page.mouse.down();
    await page.mouse.move(firstTo.x, firstTo.y, { steps: 6 });
    const offscreenBounds = await getSelectionBounds(page);
    expectCenterAligned(offscreenBounds, offscreenCenter, 'off-canvas marching ants');
    await page.mouse.up();
    await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);

    const secondFrom = logicalToClient(metrics, offscreenCenter);
    const secondTo = logicalToClient(metrics, startCenter);
    await page.mouse.move(secondFrom.x, secondFrom.y);
    await page.mouse.down();
    await page.mouse.move(secondTo.x, secondTo.y, { steps: 6 });
    const returnedBounds = await getSelectionBounds(page);
    expectCenterAligned(returnedBounds, startCenter, 'returned marching ants');
    expect(returnedBounds).toEqual(initialBounds);
    await page.mouse.up();
    await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);

    await page.keyboard.press('Control+D');
    const samples = await sampleFlattenedPixels(page, [
      { label: 'source restored after return', ...startCenter },
      { label: 'left edge background', x: 20, y: startCenter.y },
    ]);
    expectPixel(samples[0]!, RED, 'source restored after return');
    expectPixel(samples[1]!, BLUE, 'left edge background');
  });
  test('keeps tile-boundary move undo from clearing neighboring tiles', async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(60000);
    await page.setViewportSize({ width: 3200, height: 2200 });
    const hardFailures: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        text.includes('GPU move commit failed') ||
        text.includes('initial placement abort') ||
        text.includes('Failed to anchor floating move') ||
        text.includes('incomplete tile snapshots')
      ) {
        hardFailures.push(text);
      }
    });
    page.on('pageerror', (error) => hardFailures.push(error.message));

    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await createThreeLayerDocument(page);
    await setActiveLayerByName(page, 'move-target');

    const basePath: readonly LogicalPoint[] = [
      { x: 510, y: 510 },
      { x: 514, y: 510 },
      { x: 514, y: 514 },
      { x: 510, y: 514 },
      { x: 510, y: 510 },
    ];
    const startCenter = { x: 512, y: 512 };
    const moveDelta = { dx: 512, dy: 0 };
    await drawLasso(page, basePath);
    await fillLayer(page, RED_HEX);
    await page.waitForTimeout(300);
    const initialHistoryStrokeCount = await getHistoryStrokeEntryCount(page);

    await page.keyboard.press('v');
    const metrics = await getMetrics(page);
    const from = logicalToClient(metrics, startCenter);
    const to = logicalToClient(metrics, { x: startCenter.x + moveDelta.dx, y: startCenter.y });
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 6 });
    await expect
      .poll(
        async () => {
          const pixel = await samplePresentedPixel(page, {
            x: startCenter.x + moveDelta.dx,
            y: startCenter.y,
          });
          return pixelMatches(pixel, RED);
        },
        { timeout: 10000 }
      )
      .toBe(true);
    await page.mouse.up();
    await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);

    await page.keyboard.press('Control+D');
    await expect
      .poll(() => getHistoryStrokeEntryCount(page), { timeout: 10000 })
      .toBe(initialHistoryStrokeCount + 1);
    let samples = await sampleFlattenedPixels(page, [
      { label: 'source hole', ...startCenter },
      { label: 'moved tile-boundary content', x: startCenter.x + moveDelta.dx, y: startCenter.y },
    ]);
    expectPixel(samples[0]!, BLUE, 'tile-boundary source hole');
    expectPixel(samples[1]!, RED, 'tile-boundary moved content');

    await undoOneStrokeEntry(page);
    samples = await sampleFlattenedPixels(page, [
      { label: 'restored source left tile', x: 511, y: 512 },
      { label: 'restored source right tile', x: 513, y: 512 },
      { label: 'cleared destination', x: startCenter.x + moveDelta.dx, y: startCenter.y },
    ]);
    expectPixel(samples[0]!, RED, 'tile-boundary undo restored source left tile');
    expectPixel(samples[1]!, RED, 'tile-boundary undo restored source right tile');
    expectPixel(samples[2]!, BLUE, 'tile-boundary undo cleared destination');
    expect(hardFailures).toEqual([]);
  });

  test('shows the first floating preview frame for repeated first-move sessions', async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(90000);
    await page.setViewportSize({ width: 3200, height: 2200 });
    const hardFailures: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        text.includes('GPU move commit failed') ||
        text.includes('initial placement abort') ||
        text.includes('Failed to anchor floating move')
      ) {
        hardFailures.push(text);
      }
    });
    page.on('pageerror', (error) => hardFailures.push(error.message));

    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await createThreeLayerDocument(page);
    await setActiveLayerByName(page, 'move-target');

    const basePath: readonly LogicalPoint[] = [
      { x: 600, y: 600 },
      { x: 680, y: 600 },
      { x: 680, y: 680 },
      { x: 600, y: 680 },
      { x: 600, y: 600 },
    ];
    const startCenter = { x: 640, y: 640 };
    const initialHistoryStrokeCount = await getHistoryStrokeEntryCount(page);

    for (let index = 0; index < 10; index += 1) {
      const offsetX = index * 96;
      if (index > 0) {
        await drawLasso(
          page,
          basePath.map((point) => ({ x: point.x + offsetX, y: point.y }))
        );
      } else {
        await drawLasso(page, basePath);
      }
      await fillLayer(page, RED_HEX);
      await page.waitForTimeout(150);
      await page.keyboard.press('v');
      const metrics = await getMetrics(page);
      const sourceCenter = { x: startCenter.x + offsetX, y: startCenter.y };
      const targetCenter = { x: sourceCenter.x + 48, y: sourceCenter.y + 12 };
      const from = logicalToClient(metrics, sourceCenter);
      const to = logicalToClient(metrics, targetCenter);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 1 });
      await expect
        .poll(async () => pixelMatches(await samplePresentedPixel(page, targetCenter), RED), {
          timeout: 10000,
        })
        .toBe(true);
      await page.mouse.up();
      await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);
      await page.keyboard.press('Control+D');
      await expect
        .poll(
          async () =>
            (await sampleFlattenedPixels(page, [{ label: 'anchored', ...targetCenter }]))[0],
          { timeout: 10000 }
        )
        .toEqual(expect.objectContaining(RED));
    }

    expect(hardFailures).toEqual([]);
  });
  test('anchors twelve independent floating sessions and undoes them one session at a time', async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(60000);
    await page.setViewportSize({ width: 3200, height: 2200 });
    const hardFailures: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (
        text.includes('GPU move commit failed') ||
        text.includes('initial placement abort') ||
        text.includes('Failed to anchor floating move')
      ) {
        hardFailures.push(text);
      }
    });
    page.on('pageerror', (error) => hardFailures.push(error.message));

    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await createThreeLayerDocument(page);
    await setActiveLayerByName(page, 'move-target');

    const basePath: readonly LogicalPoint[] = [
      { x: 600, y: 600 },
      { x: 680, y: 600 },
      { x: 680, y: 680 },
      { x: 600, y: 680 },
      { x: 600, y: 600 },
    ];
    const startCenter = { x: 640, y: 640 };
    await drawLasso(page, basePath);
    await fillLayer(page, RED_HEX);
    await page.waitForTimeout(300);

    const initialHistoryStrokeCount = await getHistoryStrokeEntryCount(page);
    const centers: LogicalPoint[] = [startCenter];
    let totalDx = 0;
    let totalDy = 0;

    for (let sessionIndex = 0; sessionIndex < 12; sessionIndex += 1) {
      if (sessionIndex > 0) {
        await drawLasso(
          page,
          basePath.map((point) => ({ x: point.x + totalDx, y: point.y + totalDy }))
        );
        await expect
          .poll(async () => (await getHistoryUndoSnapshot(page)).latestType, { timeout: 10000 })
          .toBe('selection');
      }
      await page.keyboard.press('v');
      const metrics = await getMetrics(page);
      const delta = { dx: 96, dy: sessionIndex % 2 === 0 ? 16 : -16 };
      const from = logicalToClient(metrics, {
        x: startCenter.x + totalDx,
        y: startCenter.y + totalDy,
      });
      const to = logicalToClient(metrics, {
        x: startCenter.x + totalDx + delta.dx,
        y: startCenter.y + totalDy + delta.dy,
      });
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      await page.mouse.up();
      totalDx += delta.dx;
      totalDy += delta.dy;
      centers.push({ x: startCenter.x + totalDx, y: startCenter.y + totalDy });

      await expect
        .poll(() => getSessionCleanupCount(page), { timeout: 10000 })
        .toBe(sessionIndex + 1);
      await expect.poll(() => hasFloatingMoveSession(page), { timeout: 7000 }).toBe(true);
      await page.keyboard.press('Control+D');
      await expect
        .poll(() => getHistoryStrokeEntryCount(page), { timeout: 10000 })
        .toBe(initialHistoryStrokeCount + sessionIndex + 1);

      const anchored = await sampleFlattenedPixels(page, [
        { label: 'previous center', ...centers[centers.length - 2]! },
        { label: 'current center', ...centers[centers.length - 1]! },
      ]);
      expectPixel(anchored[0]!, BLUE, `session ${sessionIndex + 1} previous center cleared`);
      expectPixel(anchored[1]!, RED, `session ${sessionIndex + 1} current center red`);
      expect(hardFailures).toEqual([]);
    }

    const stats = await getGpuHistoryStats(page);
    expect(stats.usedBytes).toBeLessThanOrEqual(stats.budgetBytes);
    const snapshotModes = await getHistorySnapshotModes(page);
    expect(snapshotModes).toContain('gpu');

    for (let undoIndex = 11; undoIndex >= 0; undoIndex -= 1) {
      await undoOneStrokeEntry(page);
      await expect
        .poll(
          async () => {
            const samples = await sampleFlattenedPixels(page, [
              { label: 'undone from', ...centers[undoIndex + 1]! },
              { label: 'restored to', ...centers[undoIndex]! },
            ]);
            return {
              clearsNewer: pixelMatches(samples[0]!, BLUE),
              restoresPrevious: pixelMatches(samples[1]!, RED),
            };
          },
          { timeout: 7000 }
        )
        .toEqual({ clearsNewer: true, restoresPrevious: true });
      if (undoIndex > 0) {
        await undoOneSelectionEntry(page);
      }
    }

    expect(hardFailures).toEqual([]);
  });
});
