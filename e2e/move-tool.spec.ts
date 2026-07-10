import { test, expect, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function getVisibleRenderDataUrl(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
    const main = document.querySelector('[data-testid="main-canvas"]') as HTMLCanvasElement | null;
    if (!main) return undefined;
    const source =
      gpu && window.getComputedStyle(gpu).display !== 'none' && gpu.width > 0 && gpu.height > 0
        ? gpu
        : main;
    return source.toDataURL('image/png');
  });
}

async function waitForAppReady(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const openWebButton = page.getByRole('button', { name: 'Open Web' });
  if (await openWebButton.isVisible().catch(() => false)) {
    await openWebButton.click();
  }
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

async function writeIssue237Artifacts(
  page: Page,
  testInfo: {
    attach: (
      name: string,
      options: { body?: string | Buffer; path?: string; contentType?: string }
    ) => Promise<void>;
  },
  previewDataUrl: string | undefined
): Promise<unknown> {
  const artifactDir = path.resolve('artifacts/issue-237');
  await mkdir(artifactDir, { recursive: true });
  const committedDataUrl = await getVisibleRenderDataUrl(page);
  const summary = await page.evaluate(() => {
    const win = window as Window & { __moveSelectionPerfDiagSnapshot?: () => unknown };
    return win.__moveSelectionPerfDiagSnapshot?.();
  });
  const diff = await diffRenderDataUrls(page, previewDataUrl, committedDataUrl);
  await writeFile(
    path.join(artifactDir, 'baseline-current.json'),
    JSON.stringify(summary, null, 2)
  );
  await writeFile(path.join(artifactDir, 'diff.json'), JSON.stringify(diff, null, 2));
  const phases =
    (
      summary as
        | { phases?: Record<string, { p95Ms?: number; bytes?: number; count?: number }> }
        | undefined
    )?.phases ?? {};
  const summaryMarkdown = [
    '# Issue 237 Baseline Current',
    '',
    '| Phase | Count | P95 ms | Bytes |',
    '| --- | ---: | ---: | ---: |',
    ...Object.entries(phases).map(
      ([name, phase]) =>
        '| ' +
        name +
        ' | ' +
        (phase.count ?? 0) +
        ' | ' +
        (phase.p95Ms ?? 0) +
        ' | ' +
        (phase.bytes ?? 0) +
        ' |'
    ),
    '',
  ].join('\n');
  await writeFile(path.join(artifactDir, 'baseline-current-summary.md'), summaryMarkdown);
  const previewBytes = dataUrlToBytes(previewDataUrl);
  const committedBytes = dataUrlToBytes(committedDataUrl);
  if (previewBytes) await writeFile(path.join(artifactDir, 'preview.png'), previewBytes);
  if (committedBytes) await writeFile(path.join(artifactDir, 'committed.png'), committedBytes);
  await testInfo.attach('issue-237-baseline-current.json', {
    body: JSON.stringify(summary, null, 2),
    contentType: 'application/json',
  });
  return summary;
}

async function resizeDocumentForIssue237Baseline(page: Page): Promise<void> {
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
    };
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

  await page.evaluate(() => {
    const win = window as Window & { __canvasFillLayer?: (color: string) => void };
    win.__canvasFillLayer?.('#6a90c0');
  });
  await newLayerBtn.click();
  await page.evaluate(() => {
    const win = window as Window & { __canvasClearLayer?: () => void };
    win.__canvasClearLayer?.();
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

test.describe('Move Tool', () => {
  test.beforeEach(async ({ page }) => {
    await waitForAppReady(page);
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
    await page.evaluate(() => {
      const win = window as Window & { __canvasFillLayer?: (color: string) => void };
      win.__canvasFillLayer?.('#6a90c0');
    });
    const point = await prepareBlendMoveScene(page);
    await page.keyboard.press('v');

    const beforeDrag = await getVisibleRenderDataUrl(page);
    expect(beforeDrag).toBeTruthy();

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 40, point.y + 20, { steps: 1 });

    await expect
      .poll(
        async () => {
          const current = await getVisibleRenderDataUrl(page);
          return !!beforeDrag && !!current && current !== beforeDrag;
        },
        { timeout: 3000 }
      )
      .toBe(true);

    const previewDataUrl = await getVisibleRenderDataUrl(page);
    await page.mouse.up();
    const perfSnapshot = await writeIssue237Artifacts(page, testInfo, previewDataUrl);
    expect(perfSnapshot).toBeTruthy();
  });

  test('blend mode preview matches committed result while moving', async ({ page }) => {
    const point = await prepareBlendMoveScene(page);
    await page.keyboard.press('v');

    const beforeDrag = await getVisibleRenderDataUrl(page);
    expect(beforeDrag).toBeTruthy();

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 52, point.y + 24, { steps: 2 });
    await page.waitForTimeout(32);
    const draggingImage = await getVisibleRenderDataUrl(page);
    expect(draggingImage).toBeTruthy();
    expect(draggingImage).not.toBe(beforeDrag);

    await page.mouse.up();
    await expect
      .poll(
        async () => {
          const committedImage = await getVisibleRenderDataUrl(page);
          return !!draggingImage && committedImage === draggingImage;
        },
        { timeout: 420 }
      )
      .toBe(true);
  });

  test('continuous drag + undo/redo + tool-switch cancel keeps image stable', async ({ page }) => {
    const point = await prepareBlendMoveScene(page);
    await page.keyboard.press('v');

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 36, point.y + 22, { steps: 3 });
    await page.mouse.up();
    await page.waitForTimeout(64);
    const movedImage = await getVisibleRenderDataUrl(page);
    expect(movedImage).toBeTruthy();

    const undoBtn = page.getByTestId('undo-btn');
    const redoBtn = page.getByTestId('redo-btn');
    if (!(await undoBtn.isVisible().catch(() => false))) {
      test.skip();
      return;
    }

    await undoBtn.click();
    await page.waitForTimeout(64);
    const undoImage = await getVisibleRenderDataUrl(page);
    expect(undoImage).toBeTruthy();
    expect(undoImage).not.toBe(movedImage);

    await redoBtn.click();
    await page.waitForTimeout(64);
    const redoImage = await getVisibleRenderDataUrl(page);
    expect(redoImage).toBe(movedImage);

    await page.keyboard.press('v');
    await page.mouse.move(point.x + 36, point.y + 22);
    await page.mouse.down();
    await page.mouse.move(point.x + 68, point.y + 38, { steps: 2 });
    await page.keyboard.press('b');
    await page.mouse.up();
    await page.waitForTimeout(64);

    const cancelImage = await getVisibleRenderDataUrl(page);
    expect(cancelImage).toBe(movedImage);
  });
});
