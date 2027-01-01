import { expect, test } from '@playwright/test';

test.use({
  ...(process.env.SUTU_TRANSFORM_URL ? { baseURL: process.env.SUTU_TRANSFORM_URL } : {}),
  launchOptions: {
    channel: 'chromium',
    args: [
      '--enable-unsafe-webgpu',
      '--enable-gpu',
      '--enable-precise-memory-info',
      ...(process.platform === 'win32' ? ['--use-angle=d3d11'] : []),
    ],
  },
  trace: 'off',
  video: 'off',
});

for (const scenario of ['T1', 'T2', 'T3', 'T4-full', 'T4-sparse', 'T4-empty']) {
  test('large transform ' + scenario, async ({ page }) => {
    const rounds = Number(process.env.SUTU_ROUNDS ?? 1);
    test.setTimeout(120000 * rounds);

    await page.goto('/app');
    await page.waitForLoadState('networkidle');
    const open = page.getByRole('button', { name: 'Open Web' });
    if (await open.isVisible()) await open.click();
    await expect(page.getByTestId('main-canvas')).toBeVisible();
    const adapter = await page.evaluate(async () => {
      const gpu = await navigator.gpu.requestAdapter();
      if (!gpu) throw new Error('No GPU');
      window.__canvasResize!({
        width: 6000,
        height: 6000,
        anchor: 'top-left',
        scaleContent: false,
        extensionColor: '#ffffff',
        resampleMode: 'nearest',
      });
      return [gpu.info.vendor, gpu.info.architecture];
    });
    await expect
      .poll(() => page.getByTestId('main-canvas').evaluate((c) => (c as HTMLCanvasElement).width))
      .toBe(6000);
    if (scenario === 'T4-empty' || scenario === 'T4-sparse')
      await page.getByRole('button', { name: 'New Layer', exact: true }).click();
    await page.evaluate(
      async ({ scenario, legacy }) => {
        const { useViewportStore } = await import('/src/stores/viewport.ts');
        useViewportStore.getState().setScale(0.2);
        useViewportStore.getState().setOffset(100, 60);
        const { useSelectionStore } = await import('/src/stores/selection.ts');
        const masks = await import('/src/stores/compactSelectionMask.ts');
        const size = scenario === 'T2' ? 1500 : 1000;
        const bounds = { x: 501, y: 501, width: size, height: size };
        if (scenario !== 'T4-empty' && scenario !== 'T4-full') {
          const plane = new Uint8Array(size * size).fill(255);
          if (scenario === 'T2')
            for (let y = 0; y < size; y++)
              for (let x = 0; x < size; x++)
                plane[y * size + x] = Math.max(
                  0,
                  Math.min(255, Math.round(8 * (750 - Math.hypot(x - 750, y - 750))))
                );
          const compact = masks.createCompactSelectionMask(6000, 6000, bounds, plane);
          useSelectionStore.getState().applySnapshot({
            selectionPath: [],
            selectionMaskPending: false,
            hasSelection: true,
            selectionMask: masks.createLazySelectionImageData(compact),
            compactSelectionMask: compact,
            bounds,
            marchingAntsOutline: null,
          });
        }
        if (scenario !== 'T4-empty') window.__canvasFillLayer!('#e13a3a');
        // Finish the setup fill before measuring transform-only uploads.
        if (scenario !== 'T4-empty') {
          const history = (await import('/src/stores/history.ts')).useHistoryStore;
          const deadline = performance.now() + 10000;
          while (history.getState().undoStack.at(-1)?.type !== 'stroke') {
            if (performance.now() > deadline) throw new Error('Layer fill did not complete');
            await new Promise(requestAnimationFrame);
          }
          if (scenario === 'T4-sparse') useSelectionStore.getState().applySnapshot(null);
        }
        Object.assign(window, { __gpuTransformTiming: true, __disableReadOnlyTransform: legacy });
        window.__gpuTransformDiagReset!();
      },
      { scenario, legacy: !!process.env.SUTU_LEGACY }
    );
    await page.evaluate(() => {
      const counts = {
        uploads: 0,
        uploadBytes: 0,
        draws: 0,
        fullReads: 0,
        tileReads: 0,
        layerUploads: 0,
        layerBytes: 0,
        indexed: 0,
        vertices: 0,
      };
      Object.assign(window, { counts });
      const heap = () => Reflect.get(performance, 'memory')?.usedJSHeapSize ?? 0;
      const fresh = () => ({
        exportTiles: 0,
        exportBytes: 0,
        preCommitTiles: 0,
        preCommitBytes: 0,
        exportGpuAllocated: 0,
        phase: 'preview',
        gpuAllocated: 0,
        gpuPeak: 0,
        gpuLive: 0,
        unknownTextures: 0,
        jsStart: heap(),
        jsPeak: heap(),
        jsEnd: 0,
        readbacks: 0,
        readbackBytes: 0,
        readbackPadded: 0,
      });
      let stats = fresh();
      const sizes = new WeakMap<object, { owner: typeof stats; size: number }>();
      const allocate = (resource: object, size: number) => {
        sizes.set(resource, { owner: stats, size });
        stats.gpuAllocated += size;
        stats.gpuLive += size;
        stats.gpuPeak = Math.max(stats.gpuPeak, stats.gpuLive);
      };
      const release = (resource: object) => {
        const row = sizes.get(resource);
        if (row) {
          row.owner.gpuLive -= row.size;
          sizes.delete(resource);
        }
      };
      const buffer = GPUDevice.prototype.createBuffer,
        texture = GPUDevice.prototype.createTexture;
      GPUDevice.prototype.createBuffer = function (desc) {
        const result = buffer.call(this, desc);
        if (desc.label === 'Export Tile Readback') stats.exportGpuAllocated += result.size;
        allocate(result, result.size);
        return result;
      };
      GPUDevice.prototype.createTexture = function (desc) {
        const result = texture.call(this, desc);
        const bytes = (
          {
            rgba8unorm: 4,
            bgra8unorm: 4,
            rgba16float: 8,
            rgba32float: 16,
            r8uint: 1,
            r8unorm: 1,
            r32float: 4,
            rg16float: 4,
            rgba8uint: 4,
          } as Record<string, number>
        )[result.format];
        if (bytes && result.mipLevelCount === 1)
          allocate(
            result,
            result.width * result.height * result.depthOrArrayLayers * bytes * result.sampleCount
          );
        else stats.unknownTextures++;
        return result;
      };
      for (const proto of [GPUTexture.prototype, GPUBuffer.prototype]) {
        const destroy = proto.destroy;
        proto.destroy = function () {
          release(this);
          return destroy.call(this);
        };
      }
      const copyRead = GPUCommandEncoder.prototype.copyTextureToBuffer;
      GPUCommandEncoder.prototype.copyTextureToBuffer = function (src, dst, size) {
        if (src.texture.label === 'Layer Tile') {
          const [w, h] = Array.isArray(size) ? size : [size.width, size.height];
          if (dst.buffer.label === 'Export Tile Readback') {
            stats.exportTiles++;
            stats.exportBytes += w * h * 4;
          } else if (stats.phase === 'preview') {
            stats.preCommitTiles++;
            stats.preCommitBytes += w * h * 4;
          } else {
            stats.readbacks++;
            stats.readbackBytes += w * h * 4;
            stats.readbackPadded += dst.bytesPerRow * h;
          }
        }
        return copyRead.call(this, src, dst, size);
      };
      Object.assign(window, {
        startAllocationSample() {
          stats = fresh();
          const sample = stats;
          const tick = () => {
            if (sample === stats && !sample.jsEnd) {
              sample.jsPeak = Math.max(sample.jsPeak, heap());
              requestAnimationFrame(tick);
            }
          };
          tick();
        },
        beginCommitSample() {
          stats.phase = 'commit';
        },
        stopAllocationSample() {
          stats.jsEnd = heap();
          stats.jsPeak = Math.max(stats.jsEnd, stats.jsPeak);
          return stats;
        },
      });
      const write = GPUQueue.prototype.writeTexture;
      GPUQueue.prototype.writeTexture = function (dst, data, layout, size) {
        if (dst.texture.label === 'Layer Tile') {
          counts.layerUploads++;
          counts.layerBytes += data.byteLength;
        }
        if (dst.texture.label === 'Selection Mask') {
          counts.uploads++;
          counts.uploadBytes += (layout.bytesPerRow ?? 0) * dst.texture.height;
        }
        return write.call(this, dst, data, layout, size);
      };
      const copy = GPUQueue.prototype.copyExternalImageToTexture;
      GPUQueue.prototype.copyExternalImageToTexture = function (src, dst, size) {
        if (dst.texture.label === 'Layer Tile') {
          counts.layerUploads++;
          counts.layerBytes += 4 * dst.texture.width * dst.texture.height;
        }
        return copy.call(this, src, dst, size);
      };
      const indexed = GPURenderPassEncoder.prototype.drawIndexed;
      GPURenderPassEncoder.prototype.drawIndexed = function (...args) {
        counts.indexed++;
        counts.vertices += args[0];
        return indexed.apply(this, args);
      };
      const draw = GPURenderPassEncoder.prototype.draw;
      GPURenderPassEncoder.prototype.draw = function (...args) {
        counts.draws++;
        return draw.apply(this, args);
      };
      const read = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function (...args) {
        if (args[2] === 512 && args[3] === 512) counts.tileReads++;
        if (args[2] === 6000 && args[3] === 6000) counts.fullReads++;
        return read.apply(this, args);
      };
    });
    if (process.env.SUTU_MASK)
      await page.evaluate(() => Reflect.set(window, '__compareGpuTransformMask', true));
    if (process.env.SUTU_MESH)
      await page.evaluate(() => Object.assign(window, { __experimentalWarpMesh: true }) && true);
    const drag = async (x: number, y: number, dx: number, dy: number) => {
      const box = (await page.getByTestId('main-canvas').boundingBox())!;
      const px = box.x + (x * box.width) / 6000,
        py = box.y + (y * box.height) / 6000;
      await page.mouse.move(px, py);
      await page.mouse.down();
      await page.evaluate(() => {
        const frames: number[] = [];
        const tick = (t: number) => {
          frames.push(t);
          if (t - frames[0]! < 3000) requestAnimationFrame(tick);
        };
        Object.assign(window, { frames });
        requestAnimationFrame(tick);
      });
      const start = Date.now();
      for (let i = 1; i <= 180; i++) {
        const wait = start + (3000 * i) / 180 - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        await page.mouse.move(
          px + (((dx * box.width) / 6000) * i) / 180,
          py + (((dy * box.height) / 6000) * i) / 180
        );
      }
      await page.mouse.up();
      return page.evaluate(() => Reflect.get(window, 'frames') as number[]);
    };
    for (let round = 0; round < rounds; round++) {
      await page.evaluate(() => window.__gpuTransformDiagReset!());
      if (scenario === 'T3') {
        await page.keyboard.press('b');
        const box = (await page.getByTestId('main-canvas').boundingBox())!;
        await page.mouse.move(box.x + box.width / 6, box.y + box.height / 6);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 5, box.y + box.height / 5, { steps: 10 });
        await page.mouse.up();
      } else await page.waitForTimeout(350);
      await page.evaluate(() =>
        Object.assign(Reflect.get(window, 'counts'), {
          uploads: 0,
          uploadBytes: 0,
          draws: 0,
          fullReads: 0,
          tileReads: 0,
          layerUploads: 0,
          layerBytes: 0,
          indexed: 0,
          vertices: 0,
        })
      );
      await page.evaluate(() => Reflect.get(window, 'startAllocationSample')());
      const opened = await page.evaluate(async () => await window.__canvasOpenFreeTransform!());
      if (!opened && scenario !== 'T4-empty')
        throw new Error(
          JSON.stringify(await page.evaluate(() => window.__gpuTransformDiagEvents!()))
        );
      const toolbar = page.getByTestId('transform-toolbar');
      if (scenario === 'T4-empty') {
        await expect
          .poll(() =>
            page.evaluate(() =>
              window.__gpuTransformDiagEvents!().some(
                (e) => e.event === 'openSession:fail' && e.payload.reason === 'empty-source-bounds'
              )
            )
          )
          .toBe(true);
        continue;
      }
      await expect(toolbar).toBeVisible({ timeout: 15000 });
      const initial = await page.evaluate(() => window.__gpuTransformDiagEvents!());
      if (scenario.startsWith('T4'))
        expect(
          initial.find((e) => e.event === 'openSession:created')?.payload.sourceBounds
        ).toEqual(
          scenario === 'T4-sparse'
            ? { x: 501, y: 501, width: 1000, height: 1000 }
            : { x: 0, y: 0, width: 6000, height: 6000 }
        );
      if (scenario === 'T3' && !process.env.SUTU_LEGACY)
        expect(
          initial.some((e) => e.event === 'openSession:pending-gpu-source'),
          JSON.stringify(initial.slice(0, 6))
        ).toBe(true);
      let frames: number[];
      if (scenario === 'T2') {
        await page.evaluate(async () =>
          (await import('/src/stores/transformToolbar.ts')).useTransformToolbarStore
            .getState()
            .onSetModeLock('warp')
        );
        await page.waitForTimeout(100);
        const box = (await page.getByTestId('main-canvas').boundingBox())!;
        for (const [x, y, dx, dy] of [
          [1001, 501, 100, 300],
          [780, 820, 72, 130],
          [1600, 860, -76, 125],
          [850, 1650, -80, -90],
          [1620, 1630, -105, -108],
        ]) {
          const px = box.x + (x * box.width) / 6000,
            py = box.y + (y * box.height) / 6000;
          await page.mouse.move(px, py);
          await page.mouse.down();
          await page.mouse.move(px + dx * 0.2, py + dy * 0.2, { steps: 8 });
          await page.mouse.up();
        }
        frames = await drag(1150, 1100, 160, 85);
        const handles = await page.evaluate(() =>
          window.__gpuTransformDiagEvents!()
            .filter((e) => e.event === 'handlePointerDown:captured')
            .map((e) => e.payload.handle)
        );
        console.info('handles', handles);
        expect(handles.filter((h) => h === 'warp-soft-body')).toHaveLength(5);
        expect(handles.some((h) => h === 'warp-handle-tl-out')).toBe(true);
        if (process.env.SUTU_MESH_COMPARE) {
          const capture = async (mesh: boolean) => {
            await page.evaluate(async (mesh) => {
              Reflect.set(window, '__experimentalWarpMesh', mesh);
              const state = (
                await import('/src/stores/transformToolbar.ts')
              ).useTransformToolbarStore.getState();
              state.onUpdateProperties({ x: state.displayBounds!.x });
              await new Promise(requestAnimationFrame);
            }, mesh);
            return (
              await page.screenshot({
                clip: {
                  x: Math.round(box.x + 74),
                  y: Math.round(box.y + 74),
                  width: 360,
                  height: 360,
                },
                style: '.selection-overlay,.transform-overlay-svg{visibility:hidden!important}',
              })
            ).toString('base64');
          };
          const old = await capture(false),
            mesh = await capture(true);
          const stats = await page.evaluate(
            async ({ old, mesh }) => {
              const pixels = async (src: string) => {
                const image = new Image();
                image.src = 'data:image/png;base64,' + src;
                await image.decode();
                const canvas = document.createElement('canvas');
                canvas.width = 360;
                canvas.height = 360;
                const ctx = canvas.getContext('2d')!;
                ctx.drawImage(image, 0, 0);
                return ctx.getImageData(0, 0, 360, 360).data;
              };
              const a = await pixels(old),
                b = await pixels(mesh);
              let max = 0,
                over = 0,
                red = 0;
              for (let i = 0; i < a.length; i += 4) {
                const diff = Math.max(...[0, 1, 2, 3].map((k) => Math.abs(a[i + k]! - b[i + k]!)));
                if (a[i]! > 180 && a[i + 1]! < 120) red++;
                max = Math.max(max, diff);
                if (diff > 1) over++;
              }
              return { max, over, red };
            },
            { old, mesh }
          );
          expect(stats.red).toBeGreaterThan(100);
          console.info('mesh preview comparison', stats);
        }
      } else frames = await drag(850, 850, scenario === 'T4-full' ? 50 : 2500, 150);
      const counters = await page.evaluate(() => Reflect.get(window, 'counts'));
      if (!scenario.startsWith('T4') && !process.env.SUTU_LEGACY) {
        expect(counters.fullReads).toBe(0);
        expect(counters.uploads).toBeLessThanOrEqual(1);
      }
      await page.evaluate(async (scenario) => {
        const { useTransformToolbarStore: store } = await import('/src/stores/transformToolbar.ts');
        store
          .getState()
          .onUpdateProperties({ width: scenario === 'T4-full' ? 5800 : 1100, angleDeg: 12 });
        Reflect.get(window, 'beginCommitSample')();
        store.getState().onCommit();
      }, scenario);
      await expect(toolbar).toBeHidden({ timeout: 30000 });
      const foreground = await page.evaluate(
        () =>
          window.__gpuTransformDiagEvents!().find(
            (e) => e.event === 'commitGpuTransformWithReadback:success'
          )?.payload
      );
      if (foreground?.background) {
        await page.waitForFunction(
          () => {
            const events = window.__gpuTransformDiagEvents!();
            const done = events.find((e) => e.event === 'commitSession:success');
            return (
              done &&
              events.some((e) => e.seq > done.seq && e.event === 'commitSession:layer-synced')
            );
          },
          undefined,
          { timeout: 10000 }
        );
      }
      const memory = await page.evaluate(() => Reflect.get(window, 'stopAllocationSample')());
      const events = await page.evaluate(() => window.__gpuTransformDiagEvents!());
      const event = (name: string) => events.find((e) => e.event === name);
      const preview = initial.find((e) => e.event === 'renderGpuTransformPreview:success');
      const openTime = preview.atMs - initial.find((e) => e.event === 'openSession:request').atMs;
      expect(openTime).toBeGreaterThanOrEqual(0);
      const commit = event('commitGpuTransformWithReadback:success');
      expect(preview, JSON.stringify(events.slice(0, 7))).toBeTruthy();
      expect(commit, JSON.stringify(events.slice(-7))).toBeTruthy();
      expect(events.filter((e) => e.event === 'notifyGpuFallback')).toEqual([]);
      if (!scenario.startsWith('T4'))
        expect(preview.payload.ownedGpuSource).toBe(!process.env.SUTU_LEGACY);
      if (scenario === 'T2')
        expect(events.some((e) => e.payload?.mesh === true)).toBe(!!process.env.SUTU_MESH);
      if (process.env.SUTU_MASK && !scenario.startsWith('T4'))
        expect(event('commitSession:gpu-mask-comparison')?.payload.bytes).toBeGreaterThan(0);
      const success = event('commitSession:success');
      const synced = events.find(
        (e) => e.seq > success.seq && e.event === 'commitSession:layer-synced'
      );
      if (foreground?.background) {
        expect(synced?.payload.cooperative).toBe(true);
        expect(memory.readbacks).toBeGreaterThanOrEqual(foreground.renderedTiles);
        expect(memory.readbackBytes).toBeGreaterThan(0);
        expect(foreground.historyBytes).toBeGreaterThan(0);
        if (scenario !== 'T3') expect(memory.preCommitTiles).toBe(0);
      }
      const dt = frames
        .slice(1)
        .map((v, i) => v - frames[i]!)
        .sort((a, b) => a - b);
      console.info(
        JSON.stringify({
          round,
          scenario,
          adapter,
          mesh: events.some((e) => e.payload?.mesh === true),
          counters,
          memory,
          pendingMs: synced ? synced.atMs - success.atMs : 0,
          syncedMs: (synced ?? success).atMs - event('commitSession:request').atMs,
          open: openTime,
          commit: event('commitSession:success').atMs - event('commitSession:request').atMs,
          p95: dt[Math.ceil(dt.length * 0.95) - 1],
          frames: frames.length,
          slow: dt.filter((x) => x > 17).length,
          comparison: event('commitSession:gpu-mask-comparison')?.payload,
          reactCommits: events.filter((e) => e.event === 'react:session-commit').length,
          selectionMs: event('commitSession:mask-ready')?.payload.durationMs,
          geometryMs: events
            .filter((e) => e.event === 'geometry')
            .reduce((n, e) => n + e.payload.durationMs, 0),
          encodingMs: events
            .filter((e) => e.event === 'renderGpuTransformPreview:success')
            .reduce((n, e) => n + e.payload.durationMs, 0),
          tiles: commit.payload,
          owned: preview.payload.ownedGpuSource,
        })
      );
      await page.getByTestId('undo-btn').click();
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await import('/src/stores/history.ts')).useHistoryStore.getState().redoStack.at(-1)
                ?.type
          )
        )
        .toBe('transform');
      await page.getByTestId('redo-btn').click();
      await expect
        .poll(() =>
          page.evaluate(
            async () =>
              (await import('/src/stores/history.ts')).useHistoryStore.getState().undoStack.at(-1)
                ?.type
          )
        )
        .toBe('transform');
      if (round + 1 < rounds) {
        await page.getByTestId('undo-btn').click();
        await expect
          .poll(() =>
            page.evaluate(
              async () =>
                (await import('/src/stores/history.ts')).useHistoryStore.getState().redoStack.at(-1)
                  ?.type
            )
          )
          .toBe('transform');
        await page.waitForTimeout(600);
      }
    }
  });
}

test('transform pixel parity and grouped undo', async ({ page }) => {
  let reference: { pixels: string; mask: string | null; bounds: unknown } | undefined;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => {
    if (/invalid shader|validation error|invalid command|uncaptured gpu/i.test(msg.text()))
      errors.push(msg.text());
  });
  for (const mode of ['legacy', 'owned', 'group']) {
    await page.goto('/app');
    await page.waitForLoadState('networkidle');
    const open = page.getByRole('button', { name: 'Open Web' });
    if (await open.isVisible()) await open.click();
    await expect(page.getByTestId('main-canvas')).toBeVisible();
    await page.evaluate((legacy) => {
      Object.assign(window, { __disableReadOnlyTransform: legacy, __gpuTransformTiming: true });
      window.__canvasResize!({
        width: 768,
        height: 512,
        anchor: 'top-left',
        scaleContent: false,
        extensionColor: '#ffffff',
        resampleMode: 'nearest',
      });
    }, mode === 'legacy');
    await expect
      .poll(() => page.getByTestId('main-canvas').evaluate((c) => (c as HTMLCanvasElement).width))
      .toBe(768);
    await page.evaluate(() => window.__canvasFillLayer!('#2a65b3'));
    await page.waitForTimeout(150);
    if (mode !== 'group')
      await page.evaluate(async () => {
        const { useSelectionStore } = await import('/src/stores/selection.ts');
        const masks = await import('/src/stores/compactSelectionMask.ts');
        const bounds = { x: 0, y: 0, width: 125, height: 512 };
        const compact = masks.createCompactSelectionMask(
          768,
          512,
          bounds,
          new Uint8Array(125 * 512).fill(255)
        );
        useSelectionStore.getState().applySnapshot({
          selectionPath: [],
          selectionMaskPending: false,
          hasSelection: true,
          selectionMask: masks.createLazySelectionImageData(compact),
          compactSelectionMask: compact,
          bounds,
          marchingAntsOutline: null,
        });
        window.__canvasFillLayer!('#ec6825');
        await new Promise((r) => setTimeout(r, 150));
      });
    if (mode === 'group') {
      await page.getByRole('button', { name: 'New Layer', exact: true }).click();
      await page.waitForTimeout(100);
      await page.evaluate(async () => {
        window.__canvasFillLayer!('#cf3441');
        const doc = (await import('/src/stores/document.ts')).useDocumentStore.getState();
        doc.setLayerSelection(
          doc.layers.map((l) => l.id),
          doc.activeLayerId
        );
      });
    }
    await page.evaluate(async () => {
      const { useSelectionStore } = await import('/src/stores/selection.ts');
      const masks = await import('/src/stores/compactSelectionMask.ts');
      const bounds = { x: 63, y: 83, width: 124, height: 94 };
      const alpha = new Uint8Array(124 * 94);
      for (let y = 0; y < 94; y++)
        for (let x = 0; x < 124; x++)
          alpha[y * 124 + x] = Math.max(
            0,
            Math.min(255, Math.round(1800 * (1 - Math.hypot((x - 61.5) / 62, (y - 46.5) / 47))))
          );
      const compact = masks.createCompactSelectionMask(768, 512, bounds, alpha);
      useSelectionStore.getState().applySnapshot({
        selectionPath: [],
        selectionMaskPending: false,
        hasSelection: true,
        selectionMask: masks.createLazySelectionImageData(compact),
        compactSelectionMask: compact,
        bounds,
        marchingAntsOutline: null,
      });
    });
    await page.waitForTimeout(200);
    const snapshot = () =>
      page.evaluate(async () => {
        const image = new Image();
        image.src = (await window.__getFlattenedImage!())!;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = 768;
        canvas.height = 512;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        const data = ctx.getImageData(0, 0, 768, 512).data;
        const mask = (await import('/src/stores/selection.ts')).useSelectionStore.getState()
          .selectionMask;
        const compact = (
          await import('/src/stores/compactSelectionMask.ts')
        ).getCompactSelectionMaskFromImageData(mask);
        const encode = (bytes: Uint8Array | Uint8ClampedArray) => {
          let s = '';
          for (let i = 0; i < bytes.length; i += 8192)
            s += String.fromCharCode(...bytes.subarray(i, i + 8192));
          return btoa(s);
        };
        const doc = (await import('/src/stores/document.ts')).useDocumentStore.getState();
        const layers = await Promise.all(
          doc.layers.map(async (layer) => {
            const image = await window.__getLayerImageDataRaw!(layer.id);
            if (!image) throw new Error('Layer read failed');
            return encode(image.data);
          })
        );
        return {
          layers,
          pixels: encode(data),
          mask: compact ? encode(compact.alpha) : null,
          bounds: compact?.bounds,
          soft: compact?.alpha.some((a) => a > 0 && a < 255),
        };
      });
    const before = await snapshot();
    expect(before.soft).toBe(true);
    expect(await page.evaluate(() => window.__canvasOpenFreeTransform!())).toBe(true);
    const toolbar = page.getByTestId('transform-toolbar');
    await expect(toolbar).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          window.__gpuTransformDiagEvents!().find((e) => e.event === 'openSession:created')?.payload
            .selectionProfile
      )
    ).toBe('soft-irregular');
    await page.evaluate(async () => {
      const toolbar = (
        await import('/src/stores/transformToolbar.ts')
      ).useTransformToolbarStore.getState();
      toolbar.onUpdateProperties({ x: 488.25, y: 154.5, angleDeg: 9 });
      toolbar.onCommit();
    });
    await expect(toolbar).toBeHidden();
    const entry = await page.evaluate(async () => {
      const e = (await import('/src/stores/history.ts')).useHistoryStore
        .getState()
        .undoStack.at(-1);
      return {
        type: e?.type,
        mode: e?.snapshotMode,
        count: e?.layers?.length,
        events: window.__gpuTransformDiagEvents!().filter((e) => e.event.includes('Fallback')),
      };
    });
    expect(entry.type).toBe('transform');
    expect(entry.count).toBe(mode === 'group' ? 2 : 1);
    if (mode !== 'legacy') expect(entry.mode, JSON.stringify(entry)).toBe('gpu');
    if (mode === 'owned') {
      const depth = await page.evaluate(
        async () =>
          (await import('/src/stores/history.ts')).useHistoryStore.getState().undoStack.length
      );
      for (const cancel of [true, false]) {
        expect(await page.evaluate(() => window.__canvasOpenFreeTransform!())).toBe(true);
        await expect(toolbar).toBeVisible();
        await page.evaluate(async (cancel) => {
          const tool = (
            await import('/src/stores/transformToolbar.ts')
          ).useTransformToolbarStore.getState();
          if (cancel) {
            tool.onUpdateProperties({ x: 900 });
            tool.onCancel();
          } else tool.onCommit();
        }, cancel);
        await expect(toolbar).toBeHidden();
        expect(
          await page.evaluate(
            async () =>
              (await import('/src/stores/history.ts')).useHistoryStore.getState().undoStack.length
          )
        ).toBe(depth);
      }
    }
    const after = await snapshot();
    expect(after.pixels === before.pixels).toBe(false);
    expect(after.soft).toBe(true);
    expect(after.layers.every((pixels, i) => pixels !== before.layers[i])).toBe(true);
    if (mode === 'legacy') reference = after;
    if (mode === 'owned') {
      expect(after.bounds).toEqual(reference!.bounds);
      expect(after.mask === reference!.mask).toBe(true);
      const a = Buffer.from(after.pixels, 'base64'),
        b = Buffer.from(reference!.pixels, 'base64');
      let max = 0;
      for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
      console.info('max channel delta', max);
      expect(max).toBeLessThanOrEqual(1);
    }
    await page.getByTestId('undo-btn').click();
    await expect
      .poll(async () => {
        const s = await snapshot();
        return (
          s.pixels === before.pixels &&
          s.mask === before.mask &&
          s.layers.every((pixels, i) => pixels === before.layers[i])
        );
      })
      .toBe(true);
    await page.getByTestId('redo-btn').click();
    await expect
      .poll(async () => {
        const s = await snapshot();
        return (
          s.pixels === after.pixels &&
          s.mask === after.mask &&
          s.layers.every((pixels, i) => pixels === after.layers[i])
        );
      })
      .toBe(true);
  }
  expect(errors).toEqual([]);
});
