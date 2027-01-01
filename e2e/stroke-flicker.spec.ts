import { test, expect } from '@playwright/test';

const chaosSeed = Number.parseInt(process.env.SUTU_E2E_SEED ?? '20260717', 10) >>> 0;

function createSeededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stroke Reliability Tests
 * Verifies that strokes are rendered correctly and no flicker occurs
 */
test.describe('Stroke Flicker Tests', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/app');
    await page.waitForLoadState('networkidle');
    await page.waitForSelector('[data-testid="main-canvas"]', { state: 'visible', timeout: 10000 });
  });

  test('should not drop strokes in grid test (10x10)', async ({ page }) => {
    const canvas = page.getByTestId('main-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const rows = 10;
    const cols = 10;
    const spacing = 30;
    const points: Array<{ x: number; y: number }> = [];
    // A GPU canvas does not mirror each stroke into the hidden 2D canvas.
    // Compare committed pixels against the untouched background at the actual zoom.
    const sampleGrid = () =>
      page.evaluate(
        async ({ rows, cols, spacing, width, height }) => {
          const read = (window as Window & {
            __getFlattenedImageDataRaw?: () => Promise<ImageData | null>;
          }).__getFlattenedImageDataRaw;
          const image = await read?.();
          if (!image) throw new Error('Missing GPU composite for stroke verification');
          return Array.from({ length: rows * cols }, (_, i) => {
            const x = Math.floor(((50 + (i % cols) * spacing) * image.width) / width);
            const y = Math.floor(((50 + Math.floor(i / cols) * spacing) * image.height) / height);
            const index = (y * image.width + x) * 4;
            return Array.from(image.data.subarray(index, index + 4));
          });
        },
        { rows, cols, spacing, width: box.width, height: box.height }
      );
    const before = await sampleGrid();

    // Draw a grid of taps
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = box.x + 50 + c * spacing;
        const y = box.y + 50 + r * spacing;
        points.push({ x, y });

        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.waitForTimeout(5);
        await page.mouse.up();
        await page.waitForTimeout(15);
      }
    }

    // Wait for rendering to complete
    await page.waitForTimeout(500);

    const after = await sampleGrid();
    const missing = points.filter((_, i) =>
      after[i]!.every((channel, k) => Math.abs(channel - before[i]![k]!) <= 10)
    );
    console.log(`Grid Test: ${points.length - missing.length}/${points.length} points found`);
    expect(missing).toEqual([]);
  });

  test('should handle rapid taps (100x) without crash', async ({ page }) => {
    const canvas = page.getByTestId('main-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text());
      }
    });

    // Rapid fire taps
    for (let i = 0; i < 100; i++) {
      const x = box.x + 50 + (i % 20) * 15;
      const y = box.y + 100 + Math.floor(i / 20) * 30;

      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(1); // Very short press
      await page.mouse.up();
      await page.waitForTimeout(5); // Very short interval
    }

    // Wait and verify no crash
    await page.waitForTimeout(500);
    await expect(canvas).toBeVisible();

    // Filter out expected errors
    const criticalErrors = errors.filter(
      (err) => !err.includes('__TAURI__') && !err.includes('window.__TAURI_INTERNALS__')
    );

    expect(criticalErrors).toHaveLength(0);
  });

  test('should handle stroke start/end stress (50x short strokes)', async ({ page }) => {
    const canvas = page.getByTestId('main-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    // Draw 50 very short strokes quickly
    for (let i = 0; i < 50; i++) {
      const startX = box.x + 100 + (i % 10) * 30;
      const startY = box.y + 100 + Math.floor(i / 10) * 40;

      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX + 20, startY + 10, { steps: 3 });
      await page.mouse.up();
      await page.waitForTimeout(10);
    }

    // Wait and verify canvas is still functional
    await page.waitForTimeout(500);
    await expect(canvas).toBeVisible();
  });

  test('should handle interleaved rapid pen up/down', async ({ page }) => {
    const canvas = page.getByTestId('main-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    // Simulate rapid pen lift/touch at same position (tablet behavior)
    for (let i = 0; i < 30; i++) {
      await page.mouse.move(x + i, y);
      await page.mouse.down();
      await page.waitForTimeout(2);
      await page.mouse.up();
      await page.waitForTimeout(2);
    }

    await page.waitForTimeout(300);
    await expect(canvas).toBeVisible();
  });
});

test.describe('Stroke Chaos Tests', () => {
  test('should survive 5 seconds of random input', async ({ page }) => {
    test.slow(); // Mark as potentially slow test

    await page.goto('/app');
    await page.waitForLoadState('networkidle');

    const canvas = page.getByTestId('main-canvas');
    await canvas.waitFor({ state: 'visible', timeout: 10000 });
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const errors: string[] = [];
    page.on('pageerror', (err) => {
      errors.push(err.message);
    });

    // 5 seconds of random input
    const random = createSeededRandom(chaosSeed);
    const maxActions = Number.parseInt(process.env.SUTU_E2E_CHAOS_ACTIONS ?? '250', 10);
    let actions = 0;

    while (actions < maxActions) {
      const x = box.x + 50 + random() * (box.width - 100);
      const y = box.y + 50 + random() * (box.height - 100);
      const isStroke = random() > 0.5;

      if (isStroke) {
        const endX = x + (random() - 0.5) * 100;
        const endY = y + (random() - 0.5) * 100;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(endX, endY, { steps: 5 });
        await page.mouse.up();
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.waitForTimeout(1 + random() * 10);
        await page.mouse.up();
      }

      actions++;
      await page.waitForTimeout(5 + random() * 20);
    }

    console.log(`Chaos test completed: seed=${chaosSeed} actions=${actions}`);

    // Verify no crashes
    await expect(canvas).toBeVisible();
    expect(errors).toHaveLength(0);
  });
});
