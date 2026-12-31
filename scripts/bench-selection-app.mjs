import { createServer } from 'vite';
import { chromium } from '@playwright/test';
const v = await createServer({
  server: { host: '127.0.0.1', port: 19437, strictPort: true, watch: null, hmr: false },
  logLevel: 'error',
});
let b;
try {
  await v.listen();
  b = await chromium.launch({ channel: 'chrome', args: ['--enable-gpu'] });
  const p = await b.newPage();
  p.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 160));
  });
  p.on('pageerror', (e) => console.log(e.message.slice(0, 130)));
  await p.addInitScript(() => {
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Delete')
          window.row = {
            start: performance.now(),
            read: 0,
            sync: 0,
            snapshot: 0,
            upload: 0,
            tiles: 0,
            completed: 0,
          };
      },
      true
    );
  });
  await p.goto('http://127.0.0.1:19437/app');
  await p.getByTestId('main-canvas').waitFor({ timeout: 30000 });
  await p.waitForFunction(() => !!window.__getFlattenedImage);
  await p.waitForTimeout(1000);
  await p.evaluate(
    async (n) => {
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
      d.getState().initDocument({ width: n, height: n, dpi: 300 });
      for (let i = 0; i < 2; i++) d.getState().addLayer({ type: 'raster', name: 'test' + i });
    },
    Number(process.argv[2] || 6000)
  );
  await p.waitForTimeout(1200);
  await p.locator('.canvas-container').first().focus();
  await p.evaluate(async () => await window.__canvasFillLayer('#000000'));
  await p.waitForTimeout(900);

  console.log(
    'environment',
    b.version(),
    await p.evaluate(async () => {
      const { LayerRenderer } = await import('/src/utils/layerRenderer.ts');
      const { GpuLayerStore } = await import('/src/gpu/layers/GpuLayerStore.ts');
      const { useViewportStore } = await import('/src/stores/viewport.ts');
      const { useToolStore } = await import('/src/stores/tool.ts');
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter || adapter.info.isFallbackAdapter || !window.gpu)
        throw Error('Hardware WebGPU required');
      window.layerId = d.getState().activeLayerId;
      window.longest = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.longest = Math.max(window.longest, e.duration);
      }).observe({ type: 'longtask' });
      let frame = false;
      const wrap = (proto, name, handler) => {
        const orig = proto[name];
        if (!orig) throw Error(name);
        proto[name] = function (...args) {
          return handler(orig.bind(this), args);
        };
      };
      wrap(G.prototype, 'commitSelectionClear', (fn, args) => {
        const res = fn(...args);
        if (window.row && typeof res !== 'string') {
          row.tiles = res.coords.length;
          row.mask = res.uploadBytes;
          row.history = res.expectedBytes;
        }
        return res;
      });
      wrap(G.prototype, 'renderLayerStackFrame', (fn, args) => {
        frame = true;
        try {
          return fn(...args);
        } finally {
          frame = false;
        }
      });
      wrap(GPUQueue.prototype, 'submit', (fn, args) => {
        const r = fn(...args);
        if (frame && window.row?.tiles && !row.submit) row.submit = performance.now() - row.start;
        return r;
      });
      wrap(G.prototype, 'readbackTilesToLayer', (fn, [arg]) => {
        const sample = window.row;
        if (sample) {
          if (!sample.submit) sample.read++;
          const next = arg.onTileWritten;
          arg = {
            ...arg,
            onTileWritten: (c) => {
              next?.(c);
              if (++sample.completed === sample.tiles)
                sample.sync = performance.now() - sample.start;
            },
          };
        }
        return fn(arg);
      });
      for (const [cls, key, prop] of [
        [LayerRenderer, 'getLayerImageData', 'snapshot'],
        [GpuLayerStore, 'uploadLayerFromCanvas', 'upload'],
      ]) {
        wrap(cls.prototype, key, (fn, args) => {
          if (window.row && !row.submit) row[prop]++;
          return fn(...args);
        });
      }
      return [
        adapter.info.vendor,
        adapter.info.architecture,
        d.getState().width,
        innerWidth,
        innerHeight,
        useViewportStore.getState().scale,
        useToolStore.getState().currentTool,
        window.__gpuStrokeHistoryStats().budgetBytes,
      ];
    })
  );
  for (const [x, y, count] of [
    [512, 512, 4],
    [500, 512, 6],
    [500, 500, 9],
  ]) {
    await p.evaluate(
      async ([x, y]) => {
        let a = s.getState();
        a.beginSelection({ x, y });
        a.updateCreationRect({ x, y }, { x: x + 1000, y: y + 1000 });
        let n = d.getState().width;
        await a.commitSelection(n, n, 0);
      },
      [x, y]
    );
    await p.waitForTimeout(350);
    const samples = [];
    for (let i = -5; i < 30; i++) {
      await p.evaluate(() => {
        h.getState().clear();
        if (window.__gpuStrokeHistoryStats().usedBytes) throw Error('history not reset');
      });
      await p.keyboard.press('Delete');
      await p
        .waitForFunction(() => window.row?.sync, {}, { timeout: 5000 })
        .catch(async (e) => {
          console.log(await p.evaluate(() => [window.row, stats()]));
          throw e;
        });
      const item = await p.evaluate(async () => {
        const r = window.row;
        window.row = null;
        const inside = await gpu.sampleLayerPixel(layerId, 600, 600),
          outside = await gpu.sampleLayerPixel(layerId, 300, 300);
        if (
          inside[3] !== 0 ||
          outside[3] !== 255 ||
          h.getState().undoStack[0]?.snapshotMode !== 'gpu'
        )
          throw Error('wrong Delete');
        return r;
      });
      if (!item.submit || item.tiles !== count || item.read || item.snapshot || item.upload)
        throw Error(JSON.stringify(item));
      if (i >= 0) samples.push(item);
      else if (i === -5) console.log('first', JSON.stringify(item));
      await p.keyboard.press('Control+z');
      await p.evaluate(async () => {
        await window.__getLayerTileRgbaPayloads(layerId, [{ x: 2, y: 2 }]);
        if ((await gpu.sampleLayerPixel(layerId, 600, 600))[3] !== 255) throw Error('undo');
      });
    }
    const result = {};
    for (const k of ['submit', 'sync', 'history', 'mask', 'read', 'upload', 'snapshot']) {
      const vals = samples.map((a) => a[k]).sort((a, b) => a - b);
      result[k] = [vals[14], vals[28], vals[29]];
    }
    console.log(
      JSON.stringify({ x, y, count, result, longest: await p.evaluate(() => window.longest) })
    );
  }
} finally {
  await b?.close();
  await v.close();
}
