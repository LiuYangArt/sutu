import { expect, test, type Page } from '@playwright/test';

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
  await page.goto('/');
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
  await page.evaluate((fillColor) => {
    const win = window as Window & { __canvasFillLayer?: (color: string) => void };
    win.__canvasFillLayer?.(fillColor);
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

async function sampleFlattenedPixels(
  page: Page,
  points: readonly LabeledPoint[]
): Promise<SampledPixel[]> {
  return page.evaluate(async (requestedPoints) => {
    const win = window as Window & { __getFlattenedImageDataRaw?: () => Promise<ImageData> };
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
    const source = gpu && window.getComputedStyle(gpu).display !== 'none' ? gpu : main;
    if (!source) throw new Error('Presented canvas is unavailable');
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
    const x = Math.max(0, Math.min(canvas.width - 1, Math.round(requestedPoint.x)));
    const y = Math.max(0, Math.min(canvas.height - 1, Math.round(requestedPoint.y)));
    const pixel = ctx.getImageData(x, y, 1, 1).data;
    return { r: pixel[0] ?? 0, g: pixel[1] ?? 0, b: pixel[2] ?? 0, a: pixel[3] ?? 0 };
  }, point);
}

test.describe('Floating Selection Move On Large Canvas', () => {
  test('commits ten repeated floating moves with preview alignment and budget fallback safety', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 3200, height: 2200 });
    const hardFailures: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('GPU move commit failed')) hardFailures.push(text);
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
      if (index === 1) {
        const currentDx = totalDx + delta.dx;
        const currentDy = totalDy + delta.dy;
        const [duringContent, oldProbe] = await Promise.all([
          samplePresentedPixel(page, {
            x: startCenter.x + currentDx,
            y: startCenter.y + currentDy,
          }),
          samplePresentedPixel(page, stablePreviewProbe),
        ]);
        expectPixel(duringContent, RED, 'gesture 2 preview content at ants offset');
        expectPixel(oldProbe, BLUE, 'gesture 2 preview old destination restored');
      }
      await page.mouse.up();
      totalDx += delta.dx;
      totalDy += delta.dy;

      await expect.poll(() => getSessionCleanupCount(page), { timeout: 7000 }).toBe(index + 1);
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
});
