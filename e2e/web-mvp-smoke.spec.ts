import { expect, test, type Page } from '@playwright/test';

type SampledPixel = {
  r: number;
  g: number;
  b: number;
  a: number;
};

type RatioPoint = {
  x: number;
  y: number;
};

type ClientPoint = {
  x: number;
  y: number;
};

type CanvasMetrics = {
  box: { x: number; y: number; width: number; height: number };
  canvasWidth: number;
  canvasHeight: number;
};

const NON_BLOCKING_ERROR_PATTERNS = [/__TAURI__/, /window\.__TAURI_INTERNALS__/];

function filterCriticalErrors(errors: string[]): string[] {
  return errors.filter(
    (error) => !NON_BLOCKING_ERROR_PATTERNS.some((pattern) => pattern.test(error))
  );
}

function pixelDistance(left: SampledPixel, right: SampledPixel): number {
  return Math.abs(left.r - right.r) + Math.abs(left.g - right.g) + Math.abs(left.b - right.b);
}

function collectRuntimeErrors(page: Page): string[] {
  const errors: string[] = [];

  page.on('console', (message) => {
    if (message.type() === 'error') {
      errors.push(message.text());
    }
  });

  page.on('pageerror', (error) => {
    errors.push(error.message);
  });

  return errors;
}

function getCanvasClientPoint(metrics: CanvasMetrics, ratioPoint: RatioPoint): ClientPoint {
  return {
    x: metrics.box.x + metrics.box.width * ratioPoint.x,
    y: metrics.box.y + metrics.box.height * ratioPoint.y,
  };
}

async function waitForWebAppReady(page: Page): Promise<string[]> {
  const errors = collectRuntimeErrors(page);

  await page.goto('/app');
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('main-canvas')).toBeVisible({ timeout: 10000 });
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const win = window as Window & {
            __getFlattenedImage?: () => Promise<string | undefined>;
          };
          return typeof win.__getFlattenedImage === 'function';
        }),
      { timeout: 10000 }
    )
    .toBe(true);

  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="main-canvas"]');
          return Boolean(canvas && canvas.width > 0 && canvas.height > 0);
        }),
      { timeout: 10000 }
    )
    .toBe(true);

  await page.locator('.canvas-container').focus();

  return errors;
}

async function getCanvasMetrics(page: Page): Promise<CanvasMetrics> {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) {
    throw new Error('Main canvas not found');
  }

  const { width, height } = await canvas.evaluate((element) => {
    const htmlCanvas = element as HTMLCanvasElement;
    return {
      width: htmlCanvas.width,
      height: htmlCanvas.height,
    };
  });

  return {
    box,
    canvasWidth: width,
    canvasHeight: height,
  };
}

async function drawStroke(
  page: Page,
  metrics: CanvasMetrics,
  startRatio: RatioPoint,
  endRatio: RatioPoint,
  steps: number = 24
): Promise<void> {
  const startPoint = getCanvasClientPoint(metrics, startRatio);
  const endPoint = getCanvasClientPoint(metrics, endRatio);

  await page.mouse.move(startPoint.x, startPoint.y);
  await page.mouse.down();
  await page.mouse.move(endPoint.x, endPoint.y, { steps });
  await page.mouse.up();
}

async function getFlattenedImage(page: Page): Promise<string> {
  const dataUrl = await page.evaluate(async () => {
    const win = window as Window & {
      __getFlattenedImage?: () => Promise<string | undefined>;
    };
    return (await win.__getFlattenedImage?.()) ?? null;
  });

  if (!dataUrl) {
    throw new Error('Flattened image is unavailable');
  }

  return dataUrl;
}

async function sampleFlattenedPixel(
  page: Page,
  point: ClientPoint,
  radius: number = 2
): Promise<SampledPixel> {
  return page.evaluate(
    async ({ point: targetPoint, radius: sampleRadius }) => {
      const win = window as Window & {
        __getFlattenedImage?: () => Promise<string | undefined>;
      };
      const dataUrl = await win.__getFlattenedImage?.();
      if (!dataUrl) {
        throw new Error('Flattened image is unavailable');
      }

      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const nextImage = new Image();
        nextImage.onload = () => resolve(nextImage);
        nextImage.onerror = () => reject(new Error('Failed to decode flattened image'));
        nextImage.src = dataUrl;
      });

      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('Canvas 2D context is unavailable');
      }

      context.drawImage(image, 0, 0);

      let totalR = 0;
      let totalG = 0;
      let totalB = 0;
      let totalA = 0;
      let totalCount = 0;

      for (let offsetY = -sampleRadius; offsetY <= sampleRadius; offsetY += 1) {
        for (let offsetX = -sampleRadius; offsetX <= sampleRadius; offsetX += 1) {
          const x = Math.min(Math.max(0, targetPoint.x + offsetX), image.width - 1);
          const y = Math.min(Math.max(0, targetPoint.y + offsetY), image.height - 1);
          const [r, g, b, a] = context.getImageData(x, y, 1, 1).data;
          totalR += r;
          totalG += g;
          totalB += b;
          totalA += a;
          totalCount += 1;
        }
      }

      return {
        r: Math.round(totalR / totalCount),
        g: Math.round(totalG / totalCount),
        b: Math.round(totalB / totalCount),
        a: Math.round(totalA / totalCount),
      };
    },
    { point, radius }
  );
}

async function getViewportTransform(page: Page): Promise<string> {
  const viewport = page.locator('.canvas-viewport').first();
  await expect(viewport).toHaveCount(1);
  return viewport.evaluate((element) => (element as HTMLElement).style.transform);
}

test.describe('Web MVP smoke baseline', () => {
  test('loads /app without blocking runtime errors', async ({ page }) => {
    const errors = await waitForWebAppReady(page);

    await expect(page.locator('.toolbar')).toBeVisible();
    expect(filterCriticalErrors(errors)).toEqual([]);
  });

  test('supports continuous drawing and eraser recovery', async ({ page }) => {
    await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);
    const checkpoint = {
      x: Math.round(metrics.canvasWidth * 0.46),
      y: Math.round(metrics.canvasHeight * 0.46),
    };

    const baselinePixel = await sampleFlattenedPixel(page, checkpoint, 3);
    const baselineImage = await getFlattenedImage(page);

    await page.keyboard.press('B');
    await drawStroke(page, metrics, { x: 0.18, y: 0.28 }, { x: 0.74, y: 0.64 }, 28);
    await drawStroke(page, metrics, { x: 0.22, y: 0.38 }, { x: 0.78, y: 0.42 }, 28);

    const drawnImage = await getFlattenedImage(page);
    const drawnPixel = await sampleFlattenedPixel(page, checkpoint, 3);

    expect(drawnImage).not.toBe(baselineImage);
    expect(pixelDistance(drawnPixel, baselinePixel)).toBeGreaterThan(45);

    await page.keyboard.press('E');
    await drawStroke(page, metrics, { x: 0.34, y: 0.46 }, { x: 0.58, y: 0.46 }, 12);

    const erasedImage = await getFlattenedImage(page);
    const erasedPixel = await sampleFlattenedPixel(page, checkpoint, 3);

    expect(erasedImage).not.toBe(drawnImage);
    expect(pixelDistance(erasedPixel, baselinePixel)).toBeLessThan(
      pixelDistance(drawnPixel, baselinePixel)
    );
  });

  test('one stroke creates one history entry and undo/redo restores pixels', async ({ page }) => {
    await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);
    const depth = () =>
      page.evaluate(async () => {
        const path = '/src/stores/history.ts';
        const { useHistoryStore } = await import(path);
        const state = useHistoryStore.getState();
        return [state.undoStack.length, state.redoStack.length];
      });
    const [initial] = await depth();
    const before = await getFlattenedImage(page);
    await page.keyboard.press('B');
    await drawStroke(page, metrics, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.7 }, 28);
    await expect.poll(depth).toEqual([initial + 1, 0]);
    const after = await getFlattenedImage(page);
    expect(after === before).toBe(false);
    const label = await page.getByTestId('undo-btn').getAttribute('title');
    const mod = label?.includes('Cmd+') ? 'Meta' : 'Control';
    await page.getByTestId('undo-btn').click();
    await expect.poll(depth).toEqual([initial, 1]);
    await expect.poll(async () => (await getFlattenedImage(page)) === before).toBe(true);
    await page.getByTestId('redo-btn').click();
    await expect.poll(depth).toEqual([initial + 1, 0]);
    await expect.poll(async () => (await getFlattenedImage(page)) === after).toBe(true);
    await page.locator('.canvas-container').focus();
    await page.keyboard.press(mod + '+z');
    await expect.poll(depth).toEqual([initial, 1]);
    await page.keyboard.press(mod + '+Shift+z');
    await expect.poll(depth).toEqual([initial + 1, 0]);
    await expect.poll(async () => (await getFlattenedImage(page)) === after).toBe(true);
  });

  test('select all and Delete publish one reversible pixel edit', async ({ page }) => {
    await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);
    const before = await getFlattenedImage(page);
    await page.keyboard.press('B');
    await drawStroke(page, metrics, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.7 }, 28);
    await expect.poll(async () => (await getFlattenedImage(page)) !== before).toBe(true);
    const painted = await getFlattenedImage(page);
    const depth = () =>
      page.evaluate(async () => {
        const path = '/src/stores/history.ts';
        const { useHistoryStore } = await import(path);
        return useHistoryStore.getState().undoStack.length;
      });
    const label = await page.getByTestId('undo-btn').getAttribute('title');
    await page.locator('.canvas-container').focus();
    await page.keyboard.press((label?.includes('Cmd+') ? 'Meta' : 'Control') + '+a');
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const path = '/src/stores/selection.ts';
          return (await import(path)).useSelectionStore.getState().hasSelection;
        })
      )
      .toBe(true);
    const initial = await depth();
    await page.keyboard.press('Delete');
    await expect.poll(depth).toBe(initial + 1);
    const isClear = () =>
      page.evaluate(async () => {
        const doc = '/src/stores/document.ts',
          history = '/src/stores/history.ts';
        const id = (await import(doc)).useDocumentStore.getState().activeLayerId;
        const entry = (await import(history)).useHistoryStore.getState().undoStack.at(-1);
        if (!entry?.entryId?.startsWith('clear-selection-') || entry.layerId !== id) return false;
        const image = new Image();
        image.src = await (
          window as Window & { __getLayerImageData: (id: string) => Promise<string> }
        ).__getLayerImageData(id);
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        return ctx
          .getImageData(0, 0, image.width, image.height)
          .data.every((v, i) => i % 4 !== 3 || v === 0);
      });
    await expect.poll(isClear).toBe(true);
    const cleared = await getFlattenedImage(page);
    expect(cleared === painted).toBe(false);
    await page.getByTestId('undo-btn').click();
    await expect.poll(async () => (await getFlattenedImage(page)) === painted).toBe(true);
    await page.getByTestId('redo-btn').click();
    await expect.poll(isClear).toBe(true);
    await expect.poll(async () => (await getFlattenedImage(page)) === cleared).toBe(true);
  });

  test('natural idle autosave waits for pen up and writes a recoverable draft', async ({
    page,
  }) => {
    await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);
    await page.evaluate(async () => {
      const path = '/src/stores/settings.ts';
      const { useSettingsStore } = await import(path);
      useSettingsStore.setState({
        general: {
          ...useSettingsStore.getState().general,
          enableContinuousWebDraftAutosave: true,
          webDraftAutosaveIntervalSeconds: 1,
        },
      });
    });
    const read = () =>
      page.evaluate(async () => {
        const path = '/src/stores/webCanvasDraftPersistence.ts';
        const result = await (await import(path)).loadPersistedWebCanvasDraft();
        return (
          result.kind === 'success' &&
          result.draft.width > 0 &&
          result.draft.snapshot.layers.length > 0
        );
      });
    await page.keyboard.press('B');
    await drawStroke(page, metrics, { x: 0.3, y: 0.3 }, { x: 0.5, y: 0.5 }, 12);
    await page.mouse.down();
    const point = getCanvasClientPoint(metrics, { x: 0.7, y: 0.7 });
    await page.mouse.move(point.x, point.y, { steps: 10 });
    await page.waitForTimeout(1900);
    expect(await read()).toBe(false);
    await page.mouse.up();
    await expect.poll(read, { timeout: 10000 }).toBe(true);
  });

  test('supports zoom and pan viewport interaction', async ({ page }) => {
    await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);
    const panStartPoint = getCanvasClientPoint(metrics, { x: 0.5, y: 0.5 });
    const panEndPoint = getCanvasClientPoint(metrics, { x: 0.62, y: 0.58 });

    const initialTransform = await getViewportTransform(page);
    const zoomInButton = page.locator('.toolbar-section.zoom-controls button').nth(2);
    const zoomLabel = page.locator('.toolbar-section.zoom-controls .zoom-level');
    const initialZoomLabel = (await zoomLabel.textContent())?.trim();

    await zoomInButton.click();

    await expect
      .poll(async () => (await zoomLabel.textContent())?.trim())
      .not.toBe(initialZoomLabel ?? '');

    const zoomedTransform = await getViewportTransform(page);
    expect(zoomedTransform).not.toBe(initialTransform);

    await page.keyboard.down('Space');
    await page.mouse.move(panStartPoint.x, panStartPoint.y);
    await page.mouse.down();
    await page.mouse.move(panEndPoint.x, panEndPoint.y, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.up('Space');

    await expect
      .poll(async () => {
        const currentTransform = await getViewportTransform(page);
        return currentTransform !== zoomedTransform;
      })
      .toBe(true);
  });

  test('exports PNG through the web fallback download path', async ({ page }) => {
    const errors = await waitForWebAppReady(page);
    const metrics = await getCanvasMetrics(page);

    await page.keyboard.press('B');
    await drawStroke(page, metrics, { x: 0.24, y: 0.24 }, { x: 0.68, y: 0.68 }, 24);

    await page.evaluate(() => {
      const win = window as Window & { __openQuickExportPanel?: () => void };
      win.__openQuickExportPanel?.();
    });

    const exportPanel = page.locator('.quick-export-panel');
    await expect(exportPanel).toBeVisible();

    const exportPathInput = exportPanel.locator('.quick-export-path-input');
    await exportPathInput.fill('web-mvp-smoke.png');
    await exportPathInput.blur();

    const downloadPromise = page.waitForEvent('download');
    await exportPanel.locator('.quick-export-run-btn').click();
    const download = await downloadPromise;

    expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toBe('web-mvp-smoke.png');
    expect(filterCriticalErrors(errors)).toEqual([]);
  });
});

test('layer panel commits opacity and blend mode through toolbar history', async ({ page }) => {
  await waitForWebAppReady(page);
  await page.locator('.layer-toolbar button').first().click();
  const slider = page.locator('.opacity-control input');
  const blend = page.locator('.blend-mode-trigger');
  await slider.press('ArrowLeft');
  await expect(slider).toHaveValue('99');
  await blend.click();
  await page.getByRole('option', { name: /multiply/i }).click();
  await expect(blend).toHaveText(/multiply/i);
  await page.getByTestId('undo-btn').click();
  await expect(blend).toHaveText(/normal/i);
  await expect(slider).toHaveValue('99');
  await page.getByTestId('undo-btn').click();
  await expect(slider).toHaveValue('100');
  await page.getByTestId('redo-btn').click();
  await expect(slider).toHaveValue('99');
  await page.getByTestId('redo-btn').click();
  await expect(blend).toHaveText(/multiply/i);
});

test('Alt+Backspace publishes one fill and toolbar undo restores pixels', async ({ page }) => {
  await waitForWebAppReady(page);
  const before = await getFlattenedImage(page);
  const state = () =>
    page.evaluate(async () => {
      const path = '/src/stores/history.ts';
      const stack = (await import(path)).useHistoryStore.getState().undoStack;
      return {
        depth: stack.length,
        fill: stack.at(-1)?.entryId?.startsWith('fill-layer-') === true,
      };
    });
  const initial = await state();
  await page.locator('.canvas-container').focus();
  await page.keyboard.press('Alt+Backspace');
  await expect.poll(state).toEqual({ depth: initial.depth + 1, fill: true });
  await expect.poll(async () => (await getFlattenedImage(page)) !== before).toBe(true);
  await page.getByTestId('undo-btn').click();
  await expect.poll(async () => (await getFlattenedImage(page)) === before).toBe(true);
  await expect.poll(state).toEqual(initial);
});
