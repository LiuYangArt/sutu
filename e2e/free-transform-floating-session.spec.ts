import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

test.use({
  launchOptions: {
    channel: 'chromium',
    args: [
      '--enable-unsafe-webgpu',
      '--enable-gpu',
      ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
    ],
  },
});

type LogicalPoint = { x: number; y: number };
type RgbaPixel = { r: number; g: number; b: number; a: number };

const BLUE = { r: 74, g: 128, b: 200, a: 255 } as const;
const RED = { r: 225, g: 58, b: 58, a: 255 } as const;
const TRANSPARENT = { r: 0, g: 0, b: 0, a: 0 } as const;

async function waitForAppReady(page: Page): Promise<void> {
  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  const openWebButton = page.getByRole('button', { name: 'Open Web' });
  if (await openWebButton.isVisible().catch(() => false)) await openWebButton.click();
  await expect(page.getByTestId('main-canvas')).toBeVisible({ timeout: 10000 });
}

async function canvasPoint(page: Page, point: LogicalPoint): Promise<LogicalPoint> {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Main canvas is unavailable');
  const size = await canvas.evaluate((element) => ({
    width: (element as HTMLCanvasElement).width,
    height: (element as HTMLCanvasElement).height,
  }));
  return {
    x: box.x + (point.x / size.width) * box.width,
    y: box.y + (point.y / size.height) * box.height,
  };
}

async function prepareScene(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as Window & {
      __canvasResize?: (options: {
        width: number;
        height: number;
        anchor: 'top-left';
        scaleContent: boolean;
        extensionColor: string;
        resampleMode: 'nearest';
      }) => void;
      __canvasFillLayer?: (color: string) => void;
    };
    if (!win.__canvasResize || !win.__canvasFillLayer) {
      throw new Error('Canvas E2E helpers are unavailable');
    }
    win.__canvasResize({
      width: 240,
      height: 180,
      anchor: 'top-left',
      scaleContent: false,
      extensionColor: '#ffffff',
      resampleMode: 'nearest',
    });
    win.__canvasFillLayer('#4a80c8');
  });
  await page.keyboard.press('s');
  const points = [
    { x: 40, y: 35 },
    { x: 90, y: 35 },
    { x: 90, y: 80 },
    { x: 40, y: 80 },
    { x: 40, y: 35 },
  ];
  const first = await canvasPoint(page, points[0]!);
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  for (const point of points.slice(1)) {
    const client = await canvasPoint(page, point);
    await page.mouse.move(client.x, client.y, { steps: 3 });
  }
  await page.mouse.up();
  await page.waitForTimeout(100);
  await page.evaluate(() => {
    const win = window as Window & { __canvasFillLayer?: (color: string) => void };
    if (!win.__canvasFillLayer) throw new Error('Canvas fill helper is unavailable');
    win.__canvasFillLayer('#e13a3a');
  });
  await page.waitForTimeout(100);
}

async function moveSelection(page: Page, continued = false): Promise<void> {
  await page.keyboard.press('v');
  const from = await canvasPoint(page, continued ? { x: 96, y: 64 } : { x: 62, y: 52 });
  const to = await canvasPoint(page, continued ? { x: 130, y: 76 } : { x: 96, y: 64 });
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(100);
}

async function nudgeTransformWidth(page: Page): Promise<void> {
  const widthInput = page.getByTestId('transform-toolbar').locator('.transform-value-input').nth(2);
  const currentWidth = Number.parseFloat(await widthInput.inputValue());
  await widthInput.fill(String(currentWidth + 8));
  await widthInput.press('Enter');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

async function screenshotPresented(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const target = page
    .locator('[data-testid="gpu-canvas"]:visible, [data-testid="main-canvas"]:visible')
    .first();
  const bytes = await target.screenshot();
  const directory = path.resolve('artifacts/free-transform-floating-session');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${name}.png`), bytes);
  await testInfo.attach(`${name}.png`, { body: bytes, contentType: 'image/png' });
}

async function historyTops(page: Page): Promise<{ undo: string | null; redo: string | null }> {
  return page.evaluate(async () => {
    const module = await import('/src/stores/history.ts');
    const state = module.useHistoryStore.getState();
    return {
      undo: state.undoStack.at(-1)?.type ?? null,
      redo: state.redoStack.at(-1)?.type ?? null,
    };
  });
}

async function samplePixel(
  page: Page,
  point: LogicalPoint,
  source: 'presented' | 'authoritative'
): Promise<RgbaPixel> {
  // A WebGPU swap chain can discard its pixels before toDataURL.
  const position = source === 'presented' ? await canvasPoint(page, point) : point;
  const screen =
    source === 'presented' ? (await page.screenshot({ scale: 'css' })).toString('base64') : null;
  return page.evaluate(
    async ({ point: requestedPoint, screen }) => {
      const win = window as Window & { __getFlattenedImage?: () => Promise<string | undefined> };
      const dataUrl = screen
        ? 'data:image/png;base64,' + screen
        : await win.__getFlattenedImage?.();
      if (!dataUrl)
        throw new Error(`Missing ${screen ? 'presented' : 'authoritative'} canvas image`);
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('2D context unavailable');
      context.drawImage(image, 0, 0);
      const sampleX = Math.round(requestedPoint.x);
      const sampleY = Math.round(requestedPoint.y);
      const data = context.getImageData(
        Math.max(0, Math.min(canvas.width - 1, sampleX)),
        Math.max(0, Math.min(canvas.height - 1, sampleY)),
        1,
        1
      ).data;
      return { r: data[0] ?? 0, g: data[1] ?? 0, b: data[2] ?? 0, a: data[3] ?? 0 };
    },
    { point: position, screen }
  );
}

function expectPixel(actual: RgbaPixel, expected: RgbaPixel): void {
  for (const channel of ['r', 'g', 'b', 'a'] as const) {
    expect(
      Math.abs(actual[channel] - expected[channel]),
      `${channel}: ${JSON.stringify(actual)}`
    ).toBeLessThanOrEqual(8);
  }
}

test.describe('Free Transform floating edit session', () => {
  test.beforeEach(async ({ page }) => {
    await waitForAppReady(page);
    await prepareScene(page);
  });

  test('Move to Transform owns the first presentation frame and applies atomically', async ({
    page,
  }, testInfo) => {
    await screenshotPresented(page, testInfo, 'before');
    expectPixel(await samplePixel(page, { x: 62, y: 52 }, 'authoritative'), RED);
    expectPixel(await samplePixel(page, { x: 96, y: 64 }, 'authoritative'), BLUE);
    await moveSelection(page);
    await page.keyboard.press('Control+t');
    await expect(page.getByTestId('transform-toolbar')).toBeVisible();
    await nudgeTransformWidth(page);
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    );
    await screenshotPresented(page, testInfo, 'first-frame');
    expectPixel(await samplePixel(page, { x: 112, y: 59 }, 'presented'), RED);

    await page.getByRole('button', { name: 'Commit' }).click();
    await expect(page.getByTestId('transform-toolbar')).not.toBeVisible();
    await expect.poll(async () => (await historyTops(page)).undo).toBe('transform');
    await screenshotPresented(page, testInfo, 'commit');
    expectPixel(await samplePixel(page, { x: 62, y: 52 }, 'authoritative'), TRANSPARENT);
    expectPixel(await samplePixel(page, { x: 96, y: 64 }, 'authoritative'), RED);
    await page.getByTestId('undo-btn').click();
    await expect.poll(async () => (await historyTops(page)).redo).toBe('transform');
    await screenshotPresented(page, testInfo, 'undo');
    expectPixel(await samplePixel(page, { x: 62, y: 52 }, 'authoritative'), RED);
    expectPixel(await samplePixel(page, { x: 96, y: 64 }, 'authoritative'), BLUE);
    await page.getByTestId('redo-btn').click();
    await expect.poll(async () => (await historyTops(page)).undo).toBe('transform');
    await screenshotPresented(page, testInfo, 'redo');
  });

  test('Transform cancel restores the pending Move session', async ({ page }) => {
    await moveSelection(page);
    const before = await page.evaluate(async () => {
      const module = await import('/src/stores/floatingSelectionSession.ts');
      const session = module.peekFloatingSelectionSession();
      if (!session) return null;
      const { sessionId, sourceId, historyEntryId, offsetX, offsetY, status, sourceBounds } =
        session;
      return { sessionId, sourceId, historyEntryId, offsetX, offsetY, status, sourceBounds };
    });
    await page.keyboard.press('Control+t');
    await expect(page.getByTestId('transform-toolbar')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByTestId('transform-toolbar')).not.toBeVisible();
    const after = await page.evaluate(async () => {
      const module = await import('/src/stores/floatingSelectionSession.ts');
      const session = module.peekFloatingSelectionSession();
      if (!session) return null;
      const { sessionId, sourceId, historyEntryId, offsetX, offsetY, status, sourceBounds } =
        session;
      return { sessionId, sourceId, historyEntryId, offsetX, offsetY, status, sourceBounds };
    });
    expect(after?.status).toBe('active');
    expect(before?.sourceId).toBeTruthy();
    await page.screenshot({ path: 'artifacts/free-transform-floating-session/cancel.png' });
    expect(after).toMatchObject({
      sessionId: before?.sessionId,
      sourceId: before?.sourceId,
      historyEntryId: before?.historyEntryId,
      offsetX: before?.offsetX,
      offsetY: before?.offsetY,
    });
    expectPixel(await samplePixel(page, { x: 112, y: 59 }, 'presented'), RED);
    await moveSelection(page, true);
    expectPixel(await samplePixel(page, { x: 130, y: 76 }, 'presented'), RED);
  });
});
