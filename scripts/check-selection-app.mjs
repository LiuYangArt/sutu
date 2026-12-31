import { createServer } from 'vite';
import { chromium } from '@playwright/test';
const v = await createServer({
  server: { host: '127.0.0.1', port: 19437, strictPort: true, watch: null, hmr: false },
  logLevel: 'error',
});
async function checkStroke(p) {
  const box = await p.getByTestId('main-canvas').boundingBox();
  await p.keyboard.press('b');
  console.log(
    'pilot',
    await p.evaluate(() => {
      window.id = d.getState().activeLayerId;
      window.requests = [];
      const original = G.prototype.commitSelectionClear;
      G.prototype.commitSelectionClear = function (r) {
        requests.push([...(r.pending ?? [])]);
        return original.call(this, r);
      };
      window.__gpuBrushNoReadbackPilotSet(true);
      return window.__gpuBrushNoReadbackPilot();
    })
  );
  await p.mouse.move(box.x + (box.width * 200) / 6000, box.y + (box.height * 500) / 6000);
  await p.mouse.down();
  await p.mouse.move(box.x + (box.width * 1500) / 6000, box.y + (box.height * 500) / 6000, {
    steps: 30,
  });
  await p.mouse.up();
  await p.evaluate(async () => {
    const a = s.getState();
    a.beginSelection({ x: 100, y: 100 });
    a.updateCreationRect({ x: 100, y: 100 }, { x: 900, y: 900 });
    await a.commitSelection(6000, 6000, 0);
  });
  await p.keyboard.press('Delete');
  console.log(
    'stroke',
    await p.evaluate(async () => {
      await window.__getLayerTileRgbaPayloads(id, []);
      const im = await window.__getLayerImageDataRaw(id);
      const alpha = (x) => {
        let m = 0;
        for (let y = 470; y < 530; y++) m = Math.max(m, im.data[(y * 6000 + x) * 4 + 3]);
        return m;
      };
      window.probe = async () => {
        await window.__getLayerTileRgbaPayloads(id, []);
        let v = [];
        for (const x of [500, 1200]) v.push((await gpu.sampleLayerPixel(id, x, 500))[3]);
        return v;
      };
      const values = await probe();
      if (
        !requests[0]?.length ||
        alpha(500) !== 0 ||
        !alpha(1200) ||
        values[0] !== 0 ||
        values[1] !== alpha(1200)
      )
        throw Error('Pending stroke read mismatch');
      const png = await window.__getLayerImagePng(id, 'recovery');
      const bitmap = await createImageBitmap(new Blob([png.bytes], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(2, 1).getContext('2d');
      for (const [i, x] of [500, 1200].entries()) ctx.drawImage(bitmap, x, 500, 1, 1, i, 0, 1, 1);
      bitmap.close();
      const data = ctx.getImageData(0, 0, 2, 1).data;
      if (data[3] || data[7] !== values[1]) throw Error('Recovery PNG mismatch');
      return [
        png.source,
        requests,
        stats(),
        h.getState().undoStack.map((e) => [e.type, e.snapshotMode]),
        alpha(500),
        alpha(1200),
        await probe(),
      ];
    })
  );
  for (const k of ['Control+z', 'Control+y']) {
    await p.keyboard.press(k);
    const v = await p.evaluate(() => probe());
    if (!v[1] || !!v[0] !== k.endsWith('z')) throw Error(k);
    console.log(k, v);
  }
  console.log(
    'alpha',
    await p.evaluate(async () => {
      const status = await window.__canvasLoadLayerAlphaSelection(id);
      const a = s.getState();
      if (!a.hasSelection || a.bounds.x !== 900) throw Error('Layer alpha mismatch');
      return [status, a.bounds, a.hasSelection];
    })
  );
  await p.keyboard.press('Control+a');
  await p.keyboard.press('Delete');
  const cleared = await p.evaluate(() => probe());
  if (cleared.some(Boolean)) throw Error('Sparse clear');
  await p.keyboard.press('Control+z');
  const restored = await p.evaluate(() => probe());
  if (restored[0] || !restored[1]) throw Error('Sparse undo');
  const cpu = await p.evaluate(async () => {
    const t = (await import('/src/stores/settings.ts')).useSettingsStore;
    t.getState().setRenderMode('cpu');
    await new Promise((r) => setTimeout(r, 800));
    const ctx = layers.getLayer(id).ctx;
    return [ctx.getImageData(500, 500, 1, 1).data[3], ctx.getImageData(1200, 500, 1, 1).data[3]];
  });
  if (cpu.join() !== restored.join()) throw Error('CPU mismatch');
  for (const key of ['Control+y', 'Control+z']) {
    await p.keyboard.press(key);
    const value = await p.evaluate(async () => {
      await window.__getLayerTileRgbaPayloads(id, []);
      return layers.getLayer(id).ctx.getImageData(1200, 500, 1, 1).data[3];
    });
    if (value !== (key.endsWith('z') ? cpu[1] : 0)) throw Error('CPU replay ' + key + ' ' + value);
  }
  console.log('PASS stroke, PNG, alpha, sparse full, CPU', cpu);
}
async function checkRectangles(p) {
  for (const [x, y, count] of [
    [512, 512, 4],
    [500, 512, 6],
    [500, 500, 9],
    [512, 512, 0],
  ]) {
    await p.evaluate(
      async ([x, y, count]) => {
        window.id = d.getState().activeLayerId;
        if (!count)
          (await import('/src/stores/tool.ts')).useToolStore.setState({ currentTool: 'select' });
        const a = s.getState();
        a.beginSelection({ x, y });
        a.updateCreationRect({ x, y }, { x: x + 1000, y: y + 1000 });
        await a.commitSelection(6000, 6000, 0);
      },
      [x, y, count]
    );
    await p.waitForTimeout(300);
    const start = await p.evaluate(() => gpu.getLayerStackCacheStats().composedCacheMisses);
    for (const key of ['Delete', 'Control+z', 'Control+y', 'Control+z']) {
      await p.keyboard.press(key);
      const misses = await p.evaluate(
        async ([key, x, y, count]) => {
          await window.__getLayerTileRgbaPayloads(id, []);
          const undo = key.endsWith('z');
          const item = (undo ? h.getState().redoStack : h.getState().undoStack).at(-1);
          if (
            !item?.entryId?.startsWith('clear-selection-') ||
            item.snapshotMode !== (count ? 'gpu' : 'cpu')
          )
            throw Error('history ' + key + ' ' + JSON.stringify(stats()));
          for (const [a, b, expected] of [
            [x - 1, y, 255],
            [x, y, undo ? 255 : 0],
            [x + 999, y + 999, undo ? 255 : 0],
            [x + 1000, y + 999, 255],
          ]) {
            if ((await gpu.sampleLayerPixel(id, a, b))[3] !== expected)
              throw Error('edge ' + key + ' ' + a + ',' + b);
          }
          return gpu.getLayerStackCacheStats().composedCacheMisses;
        },
        [key, x, y, count]
      );
      if (key === 'Delete') console.log('D1 tiles, composed cache misses', count, misses - start);
    }
  }
  console.log('PASS D1/D4 immediate replay and policy', await p.evaluate(() => stats()));
}
let b;
try {
  await v.listen();
  b = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
  const p = await b.newPage();
  p.on('console', (m) => {
    if (m.type() === 'error') console.log(m.text().slice(0, 110));
  });
  p.on('pageerror', (e) => {
    console.error(e);
    process.exitCode = 1;
  });
  await p.goto('http://127.0.0.1:19437/app');
  await p.getByTestId('main-canvas').waitFor({ timeout: 30000 });
  await p.waitForFunction(() => !!window.__getFlattenedImage);
  await p.waitForTimeout(1000);
  await p.evaluate(async () => {
    window.d = (await import('/src/stores/document.ts')).useDocumentStore;
    window.h = (await import('/src/stores/history.ts')).useHistoryStore;
    window.s = (await import('/src/stores/selection.ts')).useSelectionStore;
    window.stats = (
      await import('/src/components/Canvas/canvasRuntime/useCanvasGpuSelectionClear.ts')
    ).clearStats;
    window.G = (await import('/src/gpu/layers/GpuCanvasRenderer.ts')).GpuCanvasRenderer;
    for (const key of [
      'renderLayerStackFrame',
      'commitSelectionClear',
      'readbackTilesToLayer',
      'syncLayerFromCanvas',
    ]) {
      const fn = G.prototype[key];
      G.prototype[key] = function (...args) {
        window.gpu = this;
        return fn.apply(this, args);
      };
    }
    window.masks = await import('/src/stores/compactSelectionMask.ts');
    window.L = (await import('/src/utils/layerRenderer.ts')).LayerRenderer;
    const get = L.prototype.getLayer;
    L.prototype.getLayer = function (...a) {
      window.layers = this;
      return get.apply(this, a);
    };
    d.getState().initDocument({ width: 6000, height: 6000, dpi: 300 });
    for (let i = 0; i < 2; i++) d.getState().addLayer({ type: 'raster', name: 'test' + i });
  });
  await p.waitForTimeout(1200);
  await p.locator('.canvas-container').first().focus();
  if (process.argv[2] === 'stroke') await checkStroke(p);
  else {
    await p.evaluate(async () => await window.__canvasFillLayer('#000000'));
    await p.waitForTimeout(900);
    if (process.argv[2] === 'rect') await checkRectangles(p);
    else {
      await p.evaluate(async () => {
        window.id = d.getState().activeLayerId;
        const selection = s.getState();
        selection.beginSelection();
        for (let i = 0; i <= 120; i++) {
          const t = (i * Math.PI) / 60;
          selection.addCreationPoint({
            x: 1250 + 750 * Math.cos(t),
            y: 1250 + 750 * Math.sin(t),
            type: 'freehand',
          });
        }
        await selection.commitSelection(6000, 6000, 24);
      });
      await p.waitForFunction(
        () => s.getState().hasSelection && !s.getState().selectionMaskPending
      );
      await p.waitForTimeout(300);
      for (const delay of [120, 0]) {
        await p.evaluate(() => h.getState().clear());
        for (let j = 0; j < 3; j++) {
          if (delay && j) await p.waitForTimeout(delay);
          await p.keyboard.press('Delete');
        }
        await p.evaluate(() => window.__getLayerTileRgbaPayloads(id, []));
        const point = await p.evaluate(async () => {
          if (h.getState().undoStack.length !== 3 || !s.getState().hasSelection)
            throw Error('history');
          const data = layers.getLayer(id).ctx.getImageData(400, 1250, 200, 1).data;
          const idx = data.findIndex((v, i) => i % 4 === 3 && v > 25 && v < 150);
          if (idx < 0) throw Error('missing feather');
          return 400 + (idx >> 2);
        });
        const values = [];
        for (const key of [
          '',
          ...Array(3).fill('Control+z'),
          ...Array(3).fill('Control+y'),
          ...Array(3).fill('Control+z'),
        ]) {
          if (key) await p.keyboard.press(key);
          values.push(
            await p.evaluate(async (x) => {
              await window.__getLayerTileRgbaPayloads(id, []);
              const a = layers.getLayer(id).ctx.getImageData(x, 1250, 1, 1).data[3];
              const pixel = await gpu.sampleLayerPixel(id, x, 1250);
              if (pixel[3] !== a) throw Error('display mismatch ' + a + ' vs ' + pixel);
              return a;
            }, point)
          );
        }
        if (
          values[3] !== 255 ||
          values[0] >= values[1] ||
          values[1] >= values[2] ||
          values.some((v, i) => v !== values[3 - Math.abs(3 - (i % 6))])
        )
          throw Error('roundtrip ' + values);
        console.log('D2', delay, point, values, await p.evaluate(() => stats()));
      }
      await p.keyboard.press('Control+a');
      await p.waitForTimeout(250);
      await p.evaluate(() => {
        if (
          !masks.getCompactSelectionMaskFromImageData(s.getState().selectionMask)?.isFullCanvasSolid
        )
          throw Error('Ctrl+A');
        h.getState().clear();
      });
      for (const key of ['Delete', 'Control+z']) {
        await p.keyboard.press(key);
        console.log(
          'D4',
          key,
          await p.evaluate(async (key) => {
            await window.__getLayerTileRgbaPayloads(id, []);
            const a = layers.getLayer(id).ctx.getImageData(5999, 5999, 1, 1).data[3];
            if (
              a !== (key === 'Delete' ? 0 : 255) ||
              masks.hasMaterializedSelectionImageData(s.getState().selectionMask)
            )
              throw Error('full');
            return [a, stats(), h.getState().undoStack[0]?.snapshotMode];
          }, key)
        );
      }
      await p.evaluate(() => {
        s.getState().deselectAll();
        d.getState().toggleLayerLock(id);
      });
      await p.waitForTimeout(150);
      await p.evaluate(async () => {
        const a = s.getState();
        a.beginSelection({ x: 10, y: 10 });
        a.updateCreationRect({ x: 10, y: 10 }, { x: 200, y: 200 });
        await a.commitSelection(6000, 6000, 0);
        h.getState().clear();
      });
      await p.keyboard.press('Delete');
      await p.evaluate(async () => {
        await window.__getLayerTileRgbaPayloads(id, []);
        if (h.getState().undoStack.length) throw Error('lock');
        d.getState().toggleLayerLock(id);
        d.getState().toggleLayerVisibility(id);
      });
      await p.waitForTimeout(250);
      await p.keyboard.press('Delete');
      await p.evaluate(async () => {
        await window.__getLayerTileRgbaPayloads(id, []);
        if (layers.getLayer(id).ctx.getImageData(50, 50, 1, 1).data[3]) throw Error('hidden');
        d.getState().toggleLayerVisibility(id);
      });
      await p.waitForTimeout(500);
      console.log(
        'D5',
        await p.evaluate(async () => {
          let color = await gpu.sampleLayerPixel(id, 50, 50);
          if (color[3]) throw Error('reshow');
          return [color, stats()];
        })
      );
    }
  }
} finally {
  await b?.close();
  await v.close();
}
