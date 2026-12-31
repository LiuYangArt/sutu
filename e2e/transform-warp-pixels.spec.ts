import { test, expect } from '@playwright/test';

test.use({
  launchOptions: {
    channel: 'chromium',
    args: [
      '--enable-gpu',
      '--enable-unsafe-webgpu',
      ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
    ],
  },
});

test('default Warp cells preserve mirrored, folded, degenerate and cross-tile pixels', async ({
  page,
}) => {
  await page.goto('/app');
  const results = await page.evaluate(async () => {
    const { GpuCanvasRenderer } = await import('/src/gpu/layers/GpuCanvasRenderer.ts');
    const { buildWarpGpuTransformParams } =
      await import('/src/components/Canvas/transformGpuBridge.ts');
    const { createDefaultWarpStateFromQuad } =
      await import('/src/components/Canvas/warpSurface.ts');
    const { buildWarpMesh } = await import('/src/components/Canvas/warpMesh.ts');
    const { transformSelectionMaskByCells } =
      await import('/src/gpu/layers/gpuCanvasRendererTransform.ts');
    const { splitImageBySelectionMask } =
      await import('/src/components/Canvas/freeTransform/freeTransformImageUtils.ts');
    const { renderWarpTransformedImage } = await import('/src/components/Canvas/warpRasterizer.ts');
    const { createLazySelectionImageData, createCompactSelectionMask } =
      await import('/src/stores/compactSelectionMask.ts');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('No hardware adapter');
    const device = await adapter.requestDevice();
    device.pushErrorScope('validation');
    const width = 1024,
      height = 320;
    const bounds = { x: 450, y: 104, width: 128, height: 96 };
    const image = new ImageData(width, height);
    const dense = new ImageData(width, height);
    const alpha = new Uint8Array(bounds.width * bounds.height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const selected = x >= 450 && x < 578 && y >= 104 && y < 200;
        const square = ((x >> 3) ^ (y >> 3)) & 1;
        image.data[i + (selected ? square : 2)] = 255;
        image.data[i + 3] = selected && square ? 128 : 255;
        if (selected) {
          const a = Math.min(255, Math.min(x - 449, 578 - x, y - 103, 200 - y) * 51);
          dense.data[i + 3] = a;
          alpha[(y - 104) * 128 + x - 450] = a;
        }
      }
    const mask = createLazySelectionImageData(
      createCompactSelectionMask(width, height, bounds, alpha)
    );
    const legacy = splitImageBySelectionMask(image, dense);
    const local = splitImageBySelectionMask(image, mask, bounds);
    function canvas(data: ImageData) {
      const el = document.createElement('canvas');
      el.width = data.width;
      el.height = data.height;
      el.getContext('2d')!.putImageData(data, 0, 0);
      return el;
    }
    const target = document.createElement('canvas');
    target.width = width;
    target.height = height;
    const renderer = new GpuCanvasRenderer(device, target, {
      tileSize: 512,
      width,
      height,
      layerFormat: 'rgba8unorm',
    });
    const source = canvas(image),
      base = canvas(legacy.baseImage),
      floating = canvas(local.floatingImage);
    const rows = [];
    for (const [name, points] of Object.entries({
      mirror: [
        [615, 100],
        [487, 100],
        [487, 196],
        [615, 196],
      ],
      fold: [
        [448, 85],
        [601, 215],
        [596, 91],
        [442, 214],
      ],
      degenerate: [
        [460, 108],
        [460, 108],
        [610, 222],
        [448, 220],
      ],
      boundary: [
        [462.25, 98.5],
        [589.75, 101.25],
        [605.25, 214.5],
        [443.25, 198.25],
      ],
    })) {
      const warp = createDefaultWarpStateFromQuad(points.map(([x, y]) => ({ x, y })));
      const options = { warp, sourceBounds: bounds, subdivisionsX: 8, subdivisionsY: 8 };
      const a = buildWarpMesh({ ...options, cacheBoundaries: false }),
        b = buildWarpMesh(options);
      if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('Changed grid: ' + name);
      const cpu = (split: typeof legacy, localized: boolean) =>
        renderWarpTransformedImage({
          ...options,
          sourceImage: split.floatingImage,
          baseImage: split.baseImage,
          sourceOrigin: localized ? bounds : undefined,
          selectionMask: null,
          selectionProfile: 'soft-irregular',
          precomputedMesh: localized ? b : a,
        });
      const oldCpu = cpu(legacy, false),
        newCpu = cpu(local, true);
      const cpuDiff = oldCpu.data.reduce((n, v, i) => n + Number(v !== newCpu.data[i]), 0);
      const params = buildWarpGpuTransformParams({
        ...options,
        layerId: 'old',
        sourceId: 'old-' + name,
        sourceCanvas: floating,
        sourceTextureOrigin: [450, 104],
        useSelectionMask: false,
        quality: 'commit',
        sourceEdgePaddingPx: 0,
        clampSourceSamplingToBounds: false,
        canvasWidth: width,
        canvasHeight: height,
      });
      if (!params || params.mesh) throw new Error('Expected default cell geometry');
      const original = transformSelectionMaskByCells({ selectionMask: dense, transform: params });
      const actual = transformSelectionMaskByCells({ selectionMask: mask, transform: params });
      const o = original.data,
        m = actual.data;
      let maskDiff = 0,
        covered = 0;
      for (let i = 3; i < o.length; i += 4) {
        maskDiff += Number(o[i] !== m[i]);
        covered += Number(m[i] > 0);
      }
      const fresh = {
        ...params,
        layerId: 'new',
        sourceId: 'new-' + name,
        sourceCanvas: null,
        ownedGpuSource: true,
        moveSourceSelectionAndHole: true,
        preserveExistingBase: true,
      };
      renderer.setSelectionMask(mask);
      renderer.syncLayerFromCanvas('new', source, rows.length + 1);
      renderer.syncLayerFromCanvas('old', base, rows.length + 1);
      if (!renderer.ensureTransformSource(fresh)) throw new Error('GPU source missing');
      renderer.commitTransform({ layerId: 'old', transform: params, baseLayerCanvas: base });
      const tiles = renderer.commitTransform({ layerId: 'new', transform: fresh });
      const oldPixels = await renderer.readbackLayerExport({ layerId: 'old' });
      const newPixels = await renderer.readbackLayerExport({ layerId: 'new' });
      let max = 0,
        changed = 0,
        atSeam = 0;
      for (let i = 0; i < oldPixels.data.length; i++) {
        max = Math.max(max, Math.abs(oldPixels.data[i]! - newPixels.data[i]!));
        if (image.data[i] !== newPixels.data[i]) {
          changed++;
          if ([511, 512].includes((i >> 2) % width)) atSeam++;
        }
      }
      rows.push({
        name,
        cells: params.cells.length,
        tiles: tiles.length,
        cpuDiff,
        maskDiff,
        covered,
        max,
        changed,
        atSeam,
      });
      renderer.releaseTransformSources();
    }
    const validation = await device.popErrorScope();
    device.destroy();
    if (validation) throw new Error(validation.message);
    return rows;
  });
  console.info(JSON.stringify(results));
  for (const r of results) {
    expect(r.tiles).toBe(2);
    expect(r.atSeam).toBeGreaterThan(0);
    expect(r.covered).toBeGreaterThan(0);
    expect(r.changed).toBeGreaterThan(0);
    expect(r.maskDiff).toBe(0);
    expect(r.cpuDiff).toBe(0);
    expect(r.max).toBeLessThanOrEqual(1);
    if (r.name === 'degenerate') expect(r.cells).toBeLessThan(128);
  }
});

for (const scenario of ['GPU recovery', 'empty group member']) {
  test(
    scenario + ' preserves original pixels on Escape, then commits and exports the latest edit',
    async ({ page }) => {
      await page.goto('/app');
      await page.waitForLoadState('networkidle');
      const open = page.getByRole('button', { name: 'Open Web' });
      if (await open.isVisible()) await open.click();
      await expect(page.getByTestId('main-canvas')).toBeVisible();
      await page.evaluate(() => {
        window.__canvasResize!({
          width: 896,
          height: 320,
          anchor: 'top-left',
          extensionColor: '#ffffff',
          scaleContent: false,
          resampleMode: 'nearest',
        });
      });
      await expect
        .poll(() =>
          page.getByTestId('main-canvas').evaluate((el) => (el as HTMLCanvasElement).width)
        )
        .toBe(896);
      await page.evaluate(() => window.__canvasFillLayer!('#2060cc'));
      await page.waitForTimeout(150);
      const id = await page.evaluate(async () => {
        const { useSelectionStore } = await import('/src/stores/selection.ts');
        const masks = await import('/src/stores/compactSelectionMask.ts');
        const bounds = { x: 48, y: 64, width: 128, height: 96 };
        const compact = masks.createCompactSelectionMask(
          896,
          320,
          bounds,
          new Uint8Array(128 * 96).fill(255)
        );
        useSelectionStore
          .getState()
          .applySnapshot({
            hasSelection: true,
            selectionMask: masks.createLazySelectionImageData(compact),
            compactSelectionMask: compact,
            bounds,
            selectionPath: [],
            selectionMaskPending: false,
            marchingAntsOutline: null,
          });
        window.__canvasFillLayer!('#e83020');
        return (await import('/src/stores/document.ts')).useDocumentStore.getState().activeLayerId;
      });
      await page.waitForTimeout(200);
      if (scenario === 'empty group member') {
        await page.getByRole('button', { name: 'New Layer', exact: true }).click();
        await page.waitForTimeout(100);
        await page.evaluate(async () => {
          const doc = (await import('/src/stores/document.ts')).useDocumentStore.getState();
          doc.setLayerSelection(
            doc.layers.map((l) => l.id),
            doc.activeLayerId
          );
        });
      }
      await page.evaluate(async () => {
        Object.assign(window, { __gpuTransformTiming: true });
        if (!(await import('/src/stores/selection.ts')).useSelectionStore.getState().hasSelection)
          throw new Error('Missing test selection');
      });
      const sample = () =>
        page.evaluate(async (layerId) => {
          const pixels = await window.__getLayerImageDataRaw!(layerId);
          if (!pixels) throw new Error('Missing raw layer');
          return [100, 350, 650].map((x) =>
            Array.from(pixels.data.subarray((100 * 896 + x) * 4, (100 * 896 + x) * 4 + 4))
          );
        }, id);
      const red = [232, 48, 32, 255],
        blue = [32, 96, 204, 255],
        empty = [0, 0, 0, 0];
      const baseline = await sample();
      expect(baseline).toEqual([red, blue, blue]);
      const depth = () =>
        page.evaluate(
          async () =>
            (await import('/src/stores/history.ts')).useHistoryStore.getState().undoStack.length
        );
      const initial = await depth();
      const toolbar = page.getByTestId('transform-toolbar');
      const begin = async () => {
        await page.evaluate(() => window.__gpuTransformDiagReset!());
        expect(await page.evaluate(() => window.__canvasOpenFreeTransform!())).toBe(true);
        await expect(toolbar).toBeVisible();
      };
      const move = async (x: number) =>
        page.evaluate(async (x) => {
          const state = (
            await import('/src/stores/transformToolbar.ts')
          ).useTransformToolbarStore.getState();
          state.onUpdateProperties({ x });
        }, x);
      if (scenario === 'GPU recovery') {
        await page.evaluate(async () => {
          const { GpuCanvasRenderer } = await import('/src/gpu/layers/GpuCanvasRenderer.ts');
          const original = GpuCanvasRenderer.prototype.ensureTransformSource;
          GpuCanvasRenderer.prototype.ensureTransformSource = function () {
            GpuCanvasRenderer.prototype.ensureTransformSource = original;
            return false;
          };
        });
      }
      await begin();
      await move(280);
      await move(320);
      expect(
        await page.evaluate(() =>
          window.__gpuTransformDiagEvents!().some((e) => e.event === 'applyPreviewCpu:success')
        )
      ).toBe(true);
      await page.keyboard.press('Escape');
      await expect(toolbar).toBeHidden();
      expect(await sample()).toEqual(baseline);
      expect(await depth()).toBe(initial);
      for (let attempt = 0; attempt < 2; attempt++) {
        await begin();
        await page.keyboard.press('Enter');
        await expect(toolbar).toBeHidden();
        expect(await depth()).toBe(initial);
      }
      await begin();
      await move(600);
      await page.keyboard.press('Enter');
      await expect(toolbar).toBeHidden();
      const firstExport = await sample();
      expect(firstExport).toEqual([empty, blue, red]);
      const history = await page.evaluate(async () => {
        const e = (await import('/src/stores/history.ts')).useHistoryStore
          .getState()
          .undoStack.at(-1);
        return {
          count: e.layers.length,
          type: e.type,
          mode: e.snapshotMode ?? 'cpu',
          gpuOnly: e.layers.every((l) => l.gpuOnly),
        };
      });
      expect(history).toEqual(
        scenario === 'GPU recovery'
          ? { count: 1, type: 'transform', mode: 'gpu', gpuOnly: true }
          : { count: 2, type: 'transform', mode: 'cpu', gpuOnly: false }
      );
      expect(await depth()).toBe(initial + 1);
      if (scenario === 'GPU recovery') {
        await begin();
        await move(300);
        await page.keyboard.press('Enter');
        await expect(toolbar).toBeHidden();
        expect(await sample()).toEqual([empty, red, empty]);
        await page.getByTestId('undo-btn').click();
        await expect.poll(sample).toEqual(firstExport);
      }
      await page.getByTestId('undo-btn').click();
      await expect.poll(sample).toEqual(baseline);
      await page.getByTestId('redo-btn').click();
      await expect.poll(sample).toEqual(firstExport);
    }
  );
}
