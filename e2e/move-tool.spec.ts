import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

async function getPresentedRenderDataUrl(page: Page): Promise<string | undefined> {
  return page.evaluate(() => {
    const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
    if (gpu && window.getComputedStyle(gpu).display !== 'none') {
      return gpu.toDataURL('image/png');
    }
    const main = document.querySelector('[data-testid="main-canvas"]') as HTMLCanvasElement | null;
    return main?.toDataURL('image/png');
  });
}

async function getAuthoritativeRenderDataUrl(page: Page): Promise<string | undefined> {
  return page.evaluate(async () => {
    const win = window as Window & { __getFlattenedImage?: () => Promise<string | undefined> };
    const gpu = document.querySelector('[data-testid="gpu-canvas"]') as HTMLCanvasElement | null;
    if (gpu && window.getComputedStyle(gpu).display !== 'none') {
      return await win.__getFlattenedImage?.();
    }
    const main = document.querySelector('[data-testid="main-canvas"]') as HTMLCanvasElement | null;
    return main?.toDataURL('image/png');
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

function expectIssue237GpuGate(summary: Issue237PerfSnapshot): void {
  expect(summary.frame.backendCounts['gpu-translation']).toBeGreaterThan(0);
  expect(summary.frame.backendCounts['cpu-canvas'] ?? 0).toBe(0);
  expect(summary.eventCounts['base-build-start'] ?? 0).toBe(0);
  expect(summary.upload.base.bytes).toBe(0);
  expect(summary.upload.source.bytes).toBe(0);
  expect(summary.eventCounts['gpu-prepare-success'] ?? 0).toBe(1);
  expect(summary.eventCounts['history-capture-start'] ?? 0).toBe(1);
  expect(summary.phases['pointerdown-to-first-painted']?.p95Ms).toBeLessThan(50);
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
  expect(undoDiff.changedPixels).toBeGreaterThan(0);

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
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['commit-success'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
    const committedPresentedDataUrl = await getPresentedRenderDataUrl(page);
    const committedDataUrl = await getAuthoritativeRenderDataUrl(page);
    const commitChangedDiff = await diffRenderDataUrls(page, beforeDrag, committedDataUrl);
    expect(commitChangedDiff.changedPixels).toBeGreaterThan(0);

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

  test('blend mode preview matches committed result while moving', async ({ page }) => {
    const point = await prepareBlendMoveScene(page);
    await page.keyboard.press('v');

    const beforeDrag = await getPresentedRenderDataUrl(page);
    expect(beforeDrag).toBeTruthy();

    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 52, point.y + 24, { steps: 2 });
    await page.waitForTimeout(32);
    const draggingImage = await getPresentedRenderDataUrl(page);
    expect(draggingImage).toBeTruthy();
    expect(draggingImage).not.toBe(beforeDrag);

    await page.mouse.up();
    await expect
      .poll(
        async () => {
          const committedImage = await getPresentedRenderDataUrl(page);
          return !!draggingImage && committedImage === draggingImage;
        },
        { timeout: 420 }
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
      .poll(async () => (await getIssue237PerfSnapshot(page)).eventCounts['commit-success'] ?? 0, {
        timeout: 3000,
      })
      .toBe(1);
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
