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

const BLUE_HEX = '#4a80c8';
const RED_HEX = '#e13a3a';
const BLUE: RgbaPixel = { r: 74, g: 128, b: 200, a: 255 };
const RED: RgbaPixel = { r: 225, g: 58, b: 58, a: 255 };
const TRANSPARENT: RgbaPixel = { r: 0, g: 0, b: 0, a: 0 };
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

async function getCommitSuccessCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const win = window as Window & { __moveSelectionPerfDiagSnapshot?: () => any };
    return win.__moveSelectionPerfDiagSnapshot?.().eventCounts['commit-success'] ?? 0;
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
  test('commits eight repeated floating moves and restores every previous destination', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 3200, height: 2200 });
    const moveDiagBranches: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[move-diag] commit branch')) moveDiagBranches.push(text);
    });

    await waitForAppReady(page);
    await page.addStyleTag({
      content: '.right-panel { display: none !important; pointer-events: none !important; }',
    });
    await enableMoveDiag(page);
    await resizeLargeDocument(page);
    await fillLayer(page, BLUE_HEX);
    await page.waitForTimeout(300);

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

    await page.keyboard.press('v');
    const metrics = await getMetrics(page);
    const startCenter = { x: 1050, y: 950 };
    const step = { dx: 120, dy: 45 };
    let totalDx = 0;
    let totalDy = 0;

    for (let index = 0; index < 8; index += 1) {
      const from = logicalToClient(metrics, {
        x: startCenter.x + totalDx,
        y: startCenter.y + totalDy,
      });
      const to = logicalToClient(metrics, {
        x: startCenter.x + totalDx + step.dx,
        y: startCenter.y + totalDy + step.dy,
      });
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      if (index === 1) {
        const previewDuringGesture = await samplePresentedPixel(page, stablePreviewProbe);
        expectPixel(previewDuringGesture, BLUE, 'preview probe during second drag');
      }
      await page.mouse.up();
      totalDx += step.dx;
      totalDy += step.dy;

      await expect.poll(() => getCommitSuccessCount(page), { timeout: 5000 }).toBe(index + 1);
    }

    expect(moveDiagBranches).toHaveLength(8);

    const finalSamples = await sampleFlattenedPixels(page, [
      { label: 'initial source hole', x: 1050, y: 950 },
      { label: 'restored gesture 1 destination', x: 1540, y: 700 },
      { label: 'restored gesture 2 destination', x: 1540, y: 760 },
      { label: 'restored gesture 3 destination', x: 1540, y: 820 },
      { label: 'restored gesture 4 destination', x: 1540, y: 880 },
      { label: 'restored gesture 5 destination', x: 1540, y: 920 },
      { label: 'restored gesture 6 destination', x: 1540, y: 940 },
      { label: 'restored gesture 7 destination', x: 1540, y: 950 },
      { label: 'final moved content', x: startCenter.x + totalDx, y: startCenter.y + totalDy },
      { label: 'outside canvas background', x: 3600, y: 3600 },
    ]);

    const expectedByLabel: Record<string, RgbaPixel> = {
      'initial source hole': TRANSPARENT,
      'restored gesture 1 destination': BLUE,
      'restored gesture 2 destination': BLUE,
      'restored gesture 3 destination': BLUE,
      'restored gesture 4 destination': BLUE,
      'restored gesture 5 destination': BLUE,
      'restored gesture 6 destination': BLUE,
      'restored gesture 7 destination': BLUE,
      'final moved content': RED,
      'outside canvas background': BLUE,
    };

    for (const sample of finalSamples) {
      expectPixel(sample, expectedByLabel[sample.label]!, sample.label);
    }
  });
});
