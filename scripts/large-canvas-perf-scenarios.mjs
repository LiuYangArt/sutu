/**
 * Browser-side instrumentation and S1-S5 scenario evaluators for the
 * 6000x6000 large-canvas and low-end GPU performance benchmark.
 *
 * Diagnostics are injected only during benchmark execution (zero hot-path overhead
 * in normal app runtime).
 */

export function installLargeCanvasPerfProbeScript() {
  const probe = {
    workerCreateCount: 0,
    workerTerminateCount: 0,
    workerPostCount: 0,
    workerTransferBytes: 0,
    workerLastPostAtMs: 0,
    workerLastRoundTripMs: 0,
    workerRoundTripsMs: [],
    selectionMaskTextureCreateCount: 0,
    selectionMaskWriteCount: 0,
    selectionMaskWriteBytes: 0,
    selectionMaskUpdateCalls: 0,
    selectionMaskUpdateTotalMs: 0,
    selectionMaskUpdateDurationsMs: [],
    renderPassCount: 0,
    computePassCount: 0,
    computePassCpuMs: 0,
    copyTextureCount: 0,
    copyTextureBytes: 0,
    createBindGroupCount: 0,
    queueSubmitCount: 0,
    queueSubmitTimesMs: [],
    onSubmittedWorkDoneCount: 0,
    onSubmittedWorkDoneTotalMs: 0,
    mapAsyncCount: 0,
    mapAsyncTotalMs: 0,
    maxScratchTextureDim: 0,
    scratchTextureCreateCount: 0,
    reset() {
      this.workerCreateCount = 0;
      this.workerTerminateCount = 0;
      this.workerPostCount = 0;
      this.workerTransferBytes = 0;
      this.workerLastPostAtMs = 0;
      this.workerLastRoundTripMs = 0;
      this.workerRoundTripsMs = [];
      this.selectionMaskTextureCreateCount = 0;
      this.selectionMaskWriteCount = 0;
      this.selectionMaskWriteBytes = 0;
      this.selectionMaskUpdateCalls = 0;
      this.selectionMaskUpdateTotalMs = 0;
      this.selectionMaskUpdateDurationsMs = [];
      this.renderPassCount = 0;
      this.computePassCount = 0;
      this.computePassCpuMs = 0;
      this.copyTextureCount = 0;
      this.copyTextureBytes = 0;
      this.createBindGroupCount = 0;
      this.queueSubmitCount = 0;
      this.queueSubmitTimesMs = [];
      this.onSubmittedWorkDoneCount = 0;
      this.onSubmittedWorkDoneTotalMs = 0;
      this.mapAsyncCount = 0;
      this.mapAsyncTotalMs = 0;
      this.maxScratchTextureDim = 0;
      this.scratchTextureCreateCount = 0;
    },
  };

  window.__largeCanvasPerfDiag = probe;

  const formatBpp = (format) => {
    switch (format) {
      case 'r8unorm':
      case 'r8snorm':
      case 'r8uint':
      case 'r8sint':
        return 1;
      case 'rgba16float':
        return 8;
      case 'rgba32float':
        return 16;
      default:
        return 4;
    }
  };

  const textureMeta = new WeakMap();

  const NativeWorker = window.Worker;
  if (typeof NativeWorker === 'function') {
    const WrappedWorker = function WrappedWorker(scriptURL, options) {
      probe.workerCreateCount += 1;
      const worker = new NativeWorker(scriptURL, options);
      const origPostMessage = worker.postMessage.bind(worker);
      const origTerminate = worker.terminate.bind(worker);
      worker.postMessage = (message, transfer) => {
        probe.workerPostCount += 1;
        probe.workerLastPostAtMs = performance.now();
        const list = Array.isArray(transfer)
          ? transfer
          : transfer && Array.isArray(transfer.transfer)
            ? transfer.transfer
            : [];
        for (const item of list) {
          if (item && typeof item.byteLength === 'number') {
            probe.workerTransferBytes += item.byteLength;
          }
        }
        return origPostMessage(message, transfer);
      };
      worker.terminate = () => {
        probe.workerTerminateCount += 1;
        return origTerminate();
      };
      worker.addEventListener('message', () => {
        if (probe.workerLastPostAtMs > 0) {
          const dt = performance.now() - probe.workerLastPostAtMs;
          probe.workerLastRoundTripMs = dt;
          probe.workerRoundTripsMs.push(dt);
        }
      });
      return worker;
    };
    WrappedWorker.prototype = NativeWorker.prototype;
    window.Worker = WrappedWorker;
  }

  if (typeof GPUDevice !== 'undefined') {
    const origCreateTexture = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function patchedCreateTexture(desc) {
      const tex = origCreateTexture.call(this, desc);
      const label = desc?.label ?? '';
      const format = desc?.format ?? 'rgba8unorm';
      const w = Array.isArray(desc?.size) ? (desc.size[0] ?? 1) : (desc?.size?.width ?? 1);
      const h = Array.isArray(desc?.size) ? (desc.size[1] ?? 1) : (desc?.size?.height ?? 1);
      textureMeta.set(tex, { label, format });
      if (label === 'Selection Mask') {
        probe.selectionMaskTextureCreateCount += 1;
      }
      if (label.startsWith('SparseScratch')) {
        probe.scratchTextureCreateCount += 1;
        probe.maxScratchTextureDim = Math.max(probe.maxScratchTextureDim, w, h);
      }
      return tex;
    };

    const origCreateBindGroup = GPUDevice.prototype.createBindGroup;
    GPUDevice.prototype.createBindGroup = function patchedCreateBindGroup(desc) {
      probe.createBindGroupCount += 1;
      return origCreateBindGroup.call(this, desc);
    };

    const origCreateEncoder = GPUDevice.prototype.createCommandEncoder;
    GPUDevice.prototype.createCommandEncoder = function patchedCreateCommandEncoder(desc) {
      const encoder = origCreateEncoder.call(this, desc);
      const origBeginRenderPass = encoder.beginRenderPass.bind(encoder);
      const origBeginComputePass = encoder.beginComputePass.bind(encoder);
      const origCopyTextureToTexture = encoder.copyTextureToTexture.bind(encoder);

      encoder.beginRenderPass = (passDesc) => {
        probe.renderPassCount += 1;
        return origBeginRenderPass(passDesc);
      };
      encoder.beginComputePass = (passDesc) => {
        probe.computePassCount += 1;
        const t0 = performance.now();
        const pass = origBeginComputePass(passDesc);
        const origEnd = pass.end.bind(pass);
        pass.end = () => {
          const result = origEnd();
          probe.computePassCpuMs += performance.now() - t0;
          return result;
        };
        return pass;
      };
      encoder.copyTextureToTexture = (source, destination, copySize) => {
        probe.copyTextureCount += 1;
        const w = Array.isArray(copySize) ? (copySize[0] ?? 1) : (copySize?.width ?? 1);
        const h = Array.isArray(copySize) ? (copySize[1] ?? 1) : (copySize?.height ?? 1);
        const d = Array.isArray(copySize) ? (copySize[2] ?? 1) : (copySize?.depthOrArrayLayers ?? 1);
        const meta = textureMeta.get(destination?.texture) ?? textureMeta.get(source?.texture);
        const bpp = formatBpp(meta?.format);
        probe.copyTextureBytes += w * h * d * bpp;
        return origCopyTextureToTexture(source, destination, copySize);
      };
      return encoder;
    };
  }

  if (typeof GPUQueue !== 'undefined') {
    const origWriteTexture = GPUQueue.prototype.writeTexture;
    GPUQueue.prototype.writeTexture = function patchedWriteTexture(dest, data, dataLayout, size) {
      const meta = textureMeta.get(dest?.texture);
      if (meta?.label === 'Selection Mask') {
        probe.selectionMaskWriteCount += 1;
        const w = Array.isArray(size) ? (size[0] ?? 0) : (size?.width ?? 0);
        const h = Array.isArray(size) ? (size[1] ?? 0) : (size?.height ?? 0);
        const bpr = dataLayout?.bytesPerRow ?? w;
        probe.selectionMaskWriteBytes += bpr * h;
      }
      return origWriteTexture.call(this, dest, data, dataLayout, size);
    };

    const origSubmit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function patchedSubmit(commandBuffers) {
      probe.queueSubmitCount += 1;
      probe.queueSubmitTimesMs.push(performance.now());
      return origSubmit.call(this, commandBuffers);
    };

    const origWorkDone = GPUQueue.prototype.onSubmittedWorkDone;
    GPUQueue.prototype.onSubmittedWorkDone = function patchedWorkDone() {
      probe.onSubmittedWorkDoneCount += 1;
      const t0 = performance.now();
      return origWorkDone.call(this).finally(() => {
        probe.onSubmittedWorkDoneTotalMs += performance.now() - t0;
      });
    };
  }

  if (typeof GPUBuffer !== 'undefined') {
    const origMapAsync = GPUBuffer.prototype.mapAsync;
    GPUBuffer.prototype.mapAsync = function patchedMapAsync(...args) {
      probe.mapAsyncCount += 1;
      const t0 = performance.now();
      return origMapAsync.apply(this, args).finally(() => {
        probe.mapAsyncTotalMs += performance.now() - t0;
      });
    };
  }
}

export function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.floor((p / 100) * sortedValues.length));
  return sortedValues[idx];
}

export async function waitRafs(page, count = 2) {
  await page.evaluate(
    (n) =>
      new Promise((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    count
  );
}

export async function getCanvasMetrics(page) {
  const canvas = page.getByTestId('main-canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Main canvas bounding box is unavailable');
  const size = await canvas.evaluate((el) => ({
    width: el.width,
    height: el.height,
  }));
  return { box, canvasWidth: size.width, canvasHeight: size.height };
}

export function toClientPoint(metrics, x, y) {
  return {
    x: metrics.box.x + (x / metrics.canvasWidth) * metrics.box.width,
    y: metrics.box.y + (y / metrics.canvasHeight) * metrics.box.height,
  };
}

export async function performMouseStroke(page, metrics, points, stepDelayMs = 0) {
  const first = toClientPoint(metrics, points[0].x, points[0].y);
  await page.mouse.move(first.x, first.y);
  const startSubmitCount = await page.evaluate(() => window.__largeCanvasPerfDiag.queueSubmitCount);
  const downAt = await page.evaluate(() => performance.now());
  await page.mouse.down();
  for (let i = 1; i < points.length; i += 1) {
    const pt = toClientPoint(metrics, points[i].x, points[i].y);
    await page.mouse.move(pt.x, pt.y);
    if (stepDelayMs > 0) {
      await page.waitForTimeout(stepDelayMs);
    }
  }
  await page.mouse.up();
  const timing = await page.evaluate(
    ({ startCount, downTime }) =>
      new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const diag = window.__largeCanvasPerfDiag;
            const firstSubmitAt =
              diag.queueSubmitTimesMs.length > startCount
                ? diag.queueSubmitTimesMs[startCount]
                : performance.now();
            resolve({
              inputToFirstSubmitMs: Math.max(0, firstSubmitAt - downTime),
              totalToFrameMs: Math.max(0, performance.now() - downTime),
            });
          });
        });
      }),
    { startCount: startSubmitCount, downTime: downAt }
  );
  return timing;
}

export async function loadBenchModules(page) {
  return page.evaluate(async () => {
    const dynImport = new Function('s', 'return import(s)');
    const [toolMod, selMod, docMod, vpMod, gpuMod, maskMod, perfMod] = await Promise.all([
      dynImport('/src/stores/tool.ts'),
      dynImport('/src/stores/selection.ts'),
      dynImport('/src/stores/document.ts'),
      dynImport('/src/stores/viewport.ts'),
      dynImport('/src/gpu/index.ts'),
      dynImport('/src/gpu/layers/SelectionMaskGpu.ts'),
      dynImport('/src/utils/layerAlphaSelectionPerfDiag.ts'),
    ]);
    window.__benchModules = {
      useToolStore: toolMod.useToolStore,
      useSelectionStore: selMod.useSelectionStore,
      useDocumentStore: docMod.useDocumentStore,
      useViewportStore: vpMod.useViewportStore,
      GPUContext: gpuMod.GPUContext,
      GpuLayerStore: gpuMod.GpuLayerStore,
      TileResidencyManager: gpuMod.TileResidencyManager,
      SelectionMaskGpu: maskMod.SelectionMaskGpu,
      getLayerAlphaSelectionPerfHistory: perfMod.getLayerAlphaSelectionPerfHistory,
    };

    const proto = maskMod.SelectionMaskGpu?.prototype;
    if (proto && !proto.__largeCanvasPatched) {
      const origUpdate = proto.update;
      proto.update = function patchedSelectionMaskUpdate(...args) {
        const t0 = performance.now();
        try {
          return origUpdate.apply(this, args);
        } finally {
          const dt = performance.now() - t0;
          const diag = window.__largeCanvasPerfDiag;
          if (diag) {
            diag.selectionMaskUpdateCalls += 1;
            diag.selectionMaskUpdateTotalMs += dt;
            diag.selectionMaskUpdateDurationsMs.push(dt);
          }
        }
      };
      proto.__largeCanvasPatched = true;
    }
    return Boolean(proto?.__largeCanvasPatched);
  });
}

export async function setupDocumentSize(page, width, height) {
  await page.evaluate(
    ({ w, h }) => {
      window.__canvasResize?.({
        width: w,
        height: h,
        anchor: 'top-left',
        scaleContent: false,
        extensionColor: '#ffffff',
        resampleMode: 'nearest',
      });
    },
    { w: width, h: height }
  );
  await page.waitForFunction(
    ({ w, h }) => {
      const el = document.querySelector('[data-testid="main-canvas"]');
      return el && el.width === w && el.height === h;
    },
    { w: width, h: height },
    { timeout: 15000 }
  );
  await page.evaluate(
    ({ w, h }) => {
      const container = document.querySelector('.canvas-container');
      if (container) {
        const rect = container.getBoundingClientRect();
        window.__benchModules.useViewportStore.getState().zoomToFit(w, h, rect.width, rect.height, 1);
      }
    },
    { w: width, h: height }
  );
  await waitRafs(page, 3);
}

export async function ensureDocumentSize(page, width, height) {
  const current = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="main-canvas"]');
    return el ? { width: el.width, height: el.height } : null;
  });
  if (current && current.width === width && current.height === height) {
    return;
  }
  await setupDocumentSize(page, width, height);
}

export async function clearActiveLayerSafely(page) {
  await page.evaluate(() => {
    window.__canvasClearLayer?.();
  });
  await page.waitForTimeout(800);
  await waitRafs(page, 3);
}

export async function runScenarioS4Residency(page) {
  return page.evaluate(async () => {
    const { GPUContext, GpuLayerStore, TileResidencyManager } = window.__benchModules;
    const device = GPUContext.getInstance().device;
    if (!device) {
      return { error: 'GPU device unavailable' };
    }

    const tileSize = 512;
    const width = 6000;
    const height = 6000;
    const tilesX = Math.ceil(width / tileSize);
    const tilesY = Math.ceil(height / tileSize);
    const layerCount = 6;
    const bytesPerTile = tileSize * tileSize * 4;
    const expectedTotalBytes = layerCount * tilesX * tilesY * bytesPerTile;

    const residency = new TileResidencyManager(2 * 1024 * 1024 * 1024);
    const store = new GpuLayerStore({
      device,
      tileSize,
      format: 'rgba8unorm',
      width,
      height,
      residency,
    });

    for (let layerIdx = 0; layerIdx < layerCount; layerIdx += 1) {
      const layerId = `s4-layer-${layerIdx}`;
      for (let ty = 0; ty < tilesY; ty += 1) {
        for (let tx = 0; tx < tilesX; tx += 1) {
          store.getOrCreateTile(layerId, { x: tx, y: ty });
        }
      }
    }

    let actualAllocatedTiles = 0;
    for (let layerIdx = 0; layerIdx < layerCount; layerIdx += 1) {
      actualAllocatedTiles += store.listTiles(`s4-layer-${layerIdx}`).length;
    }
    const reportedUsedBytes = residency.getUsedBytes();
    const actualAllocatedBytes = actualAllocatedTiles * bytesPerTile;
    store.clear();

    // Eviction safety check under tight budget (2048x2048 = 16 tiles/layer = 16 MB/layer)
    const tightResidency = new TileResidencyManager(32 * 1024 * 1024);
    const tightStore = new GpuLayerStore({
      device,
      tileSize,
      format: 'rgba8unorm',
      width: 2048,
      height: 2048,
      residency: tightResidency,
    });
    const backingCanvas = document.createElement('canvas');
    backingCanvas.width = 2048;
    backingCanvas.height = 2048;
    const backingCtx = backingCanvas.getContext('2d');
    if (backingCtx) {
      backingCtx.fillStyle = 'rgba(210, 90, 45, 1)';
      backingCtx.fillRect(0, 0, 2048, 2048);
    }

    // Upload layer 0 from CPU canvas and pin dirty tile (0, 0)
    tightStore.uploadLayerFromCanvas('s4-tight-0', backingCanvas);
    tightStore.setTilePinned('s4-tight-0', { x: 0, y: 0 }, true);

    for (let layerIdx = 1; layerIdx < layerCount; layerIdx += 1) {
      const layerId = `s4-tight-${layerIdx}`;
      for (let ty = 0; ty < 4; ty += 1) {
        for (let tx = 0; tx < 4; tx += 1) {
          tightStore.getOrCreateTile(layerId, { x: tx, y: ty });
        }
      }
    }

    const evictionCount = tightResidency.getEvictionCount();
    const pinnedDirtyTileSurvived = tightStore.getTile('s4-tight-0', { x: 0, y: 0 }) !== null;
    const cleanTileEvictedTracked =
      tightStore.getTile('s4-tight-0', { x: 1, y: 0 }) === null &&
      tightStore.isTileEvictedClean('s4-tight-0', { x: 1, y: 0 });

    // Demand-page clean tile (1, 0) back from CPU canvas and verify pixel integrity
    const restoredTile = tightStore.ensureTileResident('s4-tight-0', { x: 1, y: 0 }, backingCanvas);
    let demandPagingPixelRestored = false;
    if (restoredTile) {
      const readback = device.createBuffer({
        size: 256,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: restoredTile.texture, origin: { x: 10, y: 10 } },
        { buffer: readback, bytesPerRow: 256 },
        [1, 1]
      );
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const px = new Uint8Array(readback.getMappedRange(0, 4));
      demandPagingPixelRestored = px[0] === 210 && px[1] === 90 && px[2] === 45 && px[3] === 255;
      readback.unmap();
      readback.destroy();
    }

    let missingTilesAfterDemandPaging = 0;
    for (let ty = 0; ty < 4; ty += 1) {
      for (let tx = 0; tx < 4; tx += 1) {
        const resident = tightStore.ensureTileResident('s4-tight-0', { x: tx, y: ty }, backingCanvas);
        if (!resident) missingTilesAfterDemandPaging += 1;
      }
    }
    tightStore.clear();

    return {
      canvas: [width, height],
      layerCount,
      tilesPerLayer: tilesX * tilesY,
      expectedTotalBytes,
      actualAllocatedBytes,
      reportedUsedBytes,
      budgetErrorBytes: Math.abs(actualAllocatedBytes - reportedUsedBytes),
      budgetAccountingAccurate: actualAllocatedBytes === reportedUsedBytes,
      tightBudgetEvictionCount: evictionCount,
      tightBudgetPinnedDirtyTileSurvived: pinnedDirtyTileSurvived,
      tightBudgetCleanTileEvictedTracked: cleanTileEvictedTracked,
      tightBudgetDemandPagingPixelRestored: demandPagingPixelRestored,
      tightBudgetMissingTilesAfterDemandPaging: missingTilesAfterDemandPaging,
    };
  });
}
