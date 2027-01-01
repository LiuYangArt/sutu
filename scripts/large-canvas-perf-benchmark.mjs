#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import {
  ensureDocumentSize,
  getCanvasMetrics,
  installLargeCanvasPerfProbeScript,
  loadBenchModules,
  percentile,
  performMouseStroke,
  round2,
  runScenarioS4Residency,
  toClientPoint,
  waitRafs,
} from './large-canvas-perf-scenarios.mjs';
import {
  runM4ParityGateScenario,
  runScenarioS2DenseKernel,
} from './large-canvas-perf-phase5-kernel.mjs';
import { runScenarioS6Giant16kSparse } from './large-canvas-perf-phase6-sparse.mjs';

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function parseArgs(argv) {
  const args = {
    stage: 'baseline',
    out: path.resolve('debug_output', 'large-canvas-perf-report.json'),
    url: null,
    scenarios: ['S1', 'S2', 'S2_DENSEKERNEL', 'S3', 'S4', 'S5', 'S6_GIANT16KSPARSE', 'M4_PARITY'],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const cur = argv[i];
    if (cur === '--stage') args.stage = argv[++i] ?? args.stage;
    else if (cur === '--out') args.out = path.resolve(argv[++i] ?? args.out);
    else if (cur === '--url') args.url = argv[++i] ?? null;
    else if (cur === '--scenarios') {
      args.scenarios = String(argv[++i] ?? '')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
    }
  }
  return args;
}

async function runScenarioS1(page) {
  await ensureDocumentSize(page, 6000, 6000);
  await page.evaluate(() => {
    const { useToolStore, useSelectionStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const doc = useDocumentStore.getState();
    doc.addLayer({ name: 'S1-PaintLayer', type: 'raster', placement: 'top' });
    useToolStore.setState({
      currentTool: 'brush',
      brushColor: '#e02020',
      brushSize: 80,
      brushHardness: 100,
      brushOpacity: 1,
      brushFlow: 1,
      brushSpacing: 0.15,
      brushTexture: null,
      wetEdgeEnabled: false,
      dualBrushEnabled: false,
      textureEnabled: false,
    });
  });
  await waitRafs(page, 3);
  const metrics = await getCanvasMetrics(page);

  async function measureSelectionAndStrokes(config) {
    const selResult = await page.evaluate(async (cfg) => {
      const { useSelectionStore } = window.__benchModules;
      const diag = window.__largeCanvasPerfDiag;
      diag.reset();
      const store = useSelectionStore.getState();
      store.setSelectionMode(cfg.mode);
      if (cfg.kind === 'rect') {
        store.beginSelection({ x: 1000, y: 1000 });
        store.updateCreationRect({ x: 1000, y: 1000 }, { x: 2000, y: 2000 });
      } else {
        store.beginSelection({ x: 1800, y: 1200 });
        const pts = [
          { x: 2200, y: 1150 },
          { x: 2700, y: 1250 },
          { x: 2800, y: 1700 },
          { x: 2650, y: 2150 },
          { x: 2150, y: 2200 },
          { x: 1800, y: 1800 },
        ];
        for (const p of pts) store.addCreationPoint(p);
      }
      const tStart = performance.now();
      const commitPromise = store.commitSelection(6000, 6000, cfg.featherRadiusPx);
      const tSyncAfterCall = performance.now();
      await commitPromise;
      const workerCommitMs = performance.now() - tStart;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        mainThreadCloneMs: Math.max(
          0,
          (diag.workerLastPostAtMs > 0 ? diag.workerLastPostAtMs : tSyncAfterCall) - tStart
        ),
        syncCallMs: tSyncAfterCall - tStart,
        workerCommitMs,
        workerCreateCount: diag.workerCreateCount,
        workerTerminateCount: diag.workerTerminateCount,
        workerTransferBytes: diag.workerTransferBytes,
        mainThreadMaskUploadMs: diag.selectionMaskUpdateTotalMs,
        maskUploadCalls: diag.selectionMaskUpdateCalls,
        maskTextureCreateCount: diag.selectionMaskTextureCreateCount,
        maskWriteCount: diag.selectionMaskWriteCount,
        maskWriteBytes: diag.selectionMaskWriteBytes,
      };
    }, config);

    const firstStroke = await performMouseStroke(page, metrics, config.stroke1);
    const secondStroke = await performMouseStroke(page, metrics, config.stroke2);
    return {
      ...selResult,
      mainThreadCloneMs: round2(selResult.mainThreadCloneMs),
      syncCallMs: round2(selResult.syncCallMs),
      workerCommitMs: round2(selResult.workerCommitMs),
      mainThreadMaskUploadMs: round2(selResult.mainThreadMaskUploadMs),
      firstStrokeInputToFrameMs: round2(firstStroke.inputToFirstSubmitMs),
      firstStrokeTotalMs: round2(firstStroke.totalToFrameMs),
      secondStrokeInputToFrameMs: round2(secondStroke.inputToFirstSubmitMs),
      secondStrokeTotalMs: round2(secondStroke.totalToFrameMs),
      firstMinusSecondMs: round2(firstStroke.inputToFirstSubmitMs - secondStroke.inputToFirstSubmitMs),
    };
  }

  const newRect = await measureSelectionAndStrokes({
    mode: 'new',
    kind: 'rect',
    featherRadiusPx: 0,
    stroke1: [
      { x: 1200, y: 1200 },
      { x: 1350, y: 1200 },
      { x: 1500, y: 1200 },
      { x: 1650, y: 1200 },
    ],
    stroke2: [
      { x: 1200, y: 1500 },
      { x: 1350, y: 1500 },
      { x: 1500, y: 1500 },
      { x: 1650, y: 1500 },
    ],
  });

  const addLasso = await measureSelectionAndStrokes({
    mode: 'add',
    kind: 'lasso',
    featherRadiusPx: 0,
    stroke1: [
      { x: 2100, y: 1450 },
      { x: 2250, y: 1450 },
      { x: 2450, y: 1450 },
    ],
    stroke2: [
      { x: 2100, y: 1750 },
      { x: 2250, y: 1750 },
      { x: 2450, y: 1750 },
    ],
  });

  // S1c: immediate short stroke while selectionMaskPending === true (feathered 24px selection)
  await page.evaluate(() => {
    const { useSelectionStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    useDocumentStore.getState().addLayer({ name: 'S1c-PendingLayer', type: 'raster', placement: 'top' });
  });
  await waitRafs(page, 3);
  const startPending = await page.evaluate(() => {
    const store = window.__benchModules.useSelectionStore.getState();
    store.setSelectionMode('new');
    store.beginSelection({ x: 1000, y: 1000 });
    store.updateCreationRect({ x: 1000, y: 1000 }, { x: 2000, y: 2000 });
    window.__s1PendingCommit = store.commitSelection(6000, 6000, 24);
    return { pendingAtLaunch: window.__benchModules.useSelectionStore.getState().selectionMaskPending };
  });

  const p1 = toClientPoint(metrics, 1300, 1400);
  const p2 = toClientPoint(metrics, 1600, 1400);
  await page.mouse.move(p1.x, p1.y);
  await page.mouse.down();
  await page.mouse.move(p2.x, p2.y, { steps: 3 });
  await page.mouse.up();

  const pendingVerification = await page.evaluate(async () => {
    await window.__s1PendingCommit;
    delete window.__s1PendingCommit;
    await new Promise((r) => setTimeout(r, 350));
    const layerId = window.__benchModules.useDocumentStore.getState().activeLayerId;
    const raw = layerId ? await window.__getLayerImageDataRaw?.(layerId) : null;
    if (!raw) return { insideInkPixels: -1, outsideLeakPixels: -1 };
    let insideInkPixels = 0;
    for (let y = 1350; y <= 1450; y += 2) {
      for (let x = 1280; x <= 1620; x += 2) {
        if ((raw.data[(y * raw.width + x) * 4 + 3] ?? 0) > 0) insideInkPixels += 1;
      }
    }
    let outsideLeakPixels = 0;
    for (let y = 400; y <= 500; y += 4) {
      for (let x = 400; x <= 500; x += 4) {
        if ((raw.data[(y * raw.width + x) * 4 + 3] ?? 0) > 0) outsideLeakPixels += 1;
      }
    }
    return { insideInkPixels, outsideLeakPixels };
  });

  return {
    newRect1000: newRect,
    addLasso,
    immediatePendingStroke: {
      pendingAtLaunch: startPending.pendingAtLaunch,
      insideInkPixels: pendingVerification.insideInkPixels,
      droppedDueToPending: pendingVerification.insideInkPixels === 0,
      outsideLeakPixels: pendingVerification.outsideLeakPixels,
    },
  };
}

async function runScenarioS2(page) {
  await ensureDocumentSize(page, 6000, 6000);
  await page.evaluate(async () => {
    const {dispatchLayerAction}=await import('/src/document/actions.ts');
    const { useSelectionStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const doc = useDocumentStore.getState();
    // Reset to a clean 5-layer stack: 1 background + 1 active raster (index 1) + 3 upper layers.
    const existing = useDocumentStore.getState().layers;
    for (let i = existing.length - 1; i >= 1; i -= 1) {
      const layer = existing[i];
      if (layer) await (await import('/src/document/stackActions.ts')).dispatchStackAction({type:'layer.delete',ids:[layer.id]});
    }
    for (let i = 1; i < 5; i += 1) {
      useDocumentStore.getState().addLayer({
        name: `S2-Layer-${i}`,
        type: 'raster',
        placement: 'top',
      });
    }
    const layers = useDocumentStore.getState().layers;
    const activeLayer = layers[1] ?? layers[0];
    for (let i = 2; i < layers.length; i += 1) {
      const target = layers[i];
      if (!target) continue;
      doc.setActiveLayer(target.id);
      if(!await (await import('/src/document/actions.ts')).dispatchDocumentAction({type:'layer.fill',color:i % 2 === 0 ? '#113355' : '#335511'}))throw Error('Benchmark fill rejected');
      if(!dispatchLayerAction({type:'layer.opacity',ids:[target.id],value:20}))throw Error('Benchmark opacity rejected');
    }
    if (activeLayer) doc.setActiveLayer(activeLayer.id);
  });
  await page.waitForTimeout(400);
  await waitRafs(page, 4);
  const metrics = await getCanvasMetrics(page);

  // Keep diagonal span within the 256 MB GPU stroke history budget (~81 tiles at 800px brush)
  // while still exercising a 6000x6000 5-layer canvas long-stroke path.
  const diagonalPoints = Array.from({ length: 200 }, (_, i) => {
    const t = i / 199;
    return { x: 800 + t * 3400, y: 800 + t * 3400 };
  });

  async function runBrushPass(label, useTexture) {
    await page.evaluate((withTexture) => {
      const { useToolStore } = window.__benchModules;
      let brushTexture = null;
      if (withTexture) {
        const size = 128;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, size, size);
        const imageData = ctx.getImageData(0, 0, size, size);
        brushTexture = {
          id: 'bench-synthetic-tex-128',
          data: canvas.toDataURL('image/png'),
          width: size,
          height: size,
          imageData,
          cursorBounds: { width: size, height: size },
        };
      }
      useToolStore.setState({
        currentTool: 'brush',
        brushSize: 800,
        brushHardness: 0,
        brushSpacing: 0.25,
        brushOpacity: 0.8,
        brushFlow: 0.8,
        brushColor: '#2266cc',
        brushTexture,
      });
    }, useTexture);
    await waitRafs(page, 3);
    await page.evaluate(() => {
      window.__largeCanvasPerfDiag.reset();
      window.__s2FrameDeltas = [];
      window.__s2Running = true;
      let last = performance.now();
      const tick = (now) => {
        if (!window.__s2Running) return;
        window.__s2FrameDeltas.push(now - last);
        last = now;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    const start = toClientPoint(metrics, diagonalPoints[0].x, diagonalPoints[0].y);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let i = 1; i < diagonalPoints.length; i += 1) {
      const pt = toClientPoint(metrics, diagonalPoints[i].x, diagonalPoints[i].y);
      await page.mouse.move(pt.x, pt.y);
    }
    await page.mouse.up();
    await waitRafs(page, 4);

    const stats = await page.evaluate(() => {
      window.__s2Running = false;
      const diag = window.__largeCanvasPerfDiag;
      const deltas = (window.__s2FrameDeltas ?? []).slice(1).sort((a, b) => a - b);
      return {
        frameCount: deltas.length,
        deltas,
        flushCopyBytes: diag.copyTextureBytes,
        copyTextureCount: diag.copyTextureCount,
        computePassCount: diag.computePassCount,
        computeDispatchMs: diag.computePassCpuMs,
        renderLayerStackPassCount: diag.renderPassCount,
        createBindGroupCount: diag.createBindGroupCount,
        queueSubmitCount: diag.queueSubmitCount,
      };
    });

    const frames = Math.max(1, stats.frameCount);
    return {
      label,
      frameCount: stats.frameCount,
      frameP50Ms: round2(percentile(stats.deltas, 50)),
      frameP95Ms: round2(percentile(stats.deltas, 95)),
      frameP99Ms: round2(percentile(stats.deltas, 99)),
      totalFlushCopyBytes: stats.flushCopyBytes,
      avgFlushCopyBytesPerFrame: Math.round(stats.flushCopyBytes / frames),
      totalRenderPassCount: stats.renderLayerStackPassCount,
      avgRenderPassCountPerFrame: round2(stats.renderLayerStackPassCount / frames),
      totalComputePassCount: stats.computePassCount,
      computeDispatchMs: round2(stats.computeDispatchMs),
      totalCreateBindGroupCount: stats.createBindGroupCount,
      avgCreateBindGroupPerFrame: round2(stats.createBindGroupCount / frames),
    };
  }

  const softRound800 = await runBrushPass('800px-soft-round', false);
  const texture800 = await runBrushPass('800px-texture', true);

  await page.evaluate(() => {
    window.__benchModules.useToolStore.setState({ brushTexture: null, brushSize: 120, brushHardness: 100 });
  });
  return { softRound800, texture800 };
}

async function runScenarioS3(page) {
  await ensureDocumentSize(page, 6000, 6000);
  await page.evaluate(async () => {
    const { useToolStore, useSelectionStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const existing = useDocumentStore.getState().layers;
    for (let i = existing.length - 1; i >= 1; i -= 1) {
      const layer = existing[i];
      if (layer) await (await import('/src/document/stackActions.ts')).dispatchStackAction({type:'layer.delete',ids:[layer.id]});
    }
    useDocumentStore.getState().addLayer({ name: 'S3-RapidLayer', type: 'raster', placement: 'top' });
    useToolStore.setState({
      currentTool: 'brush',
      brushSize: 600,
      brushHardness: 50,
      brushOpacity: 1,
      brushFlow: 1,
      brushTexture: null,
    });
  });
  await page.waitForTimeout(200);
  await waitRafs(page, 3);
  await page.evaluate(() => {
    window.__largeCanvasPerfDiag.reset();
  });
  const metrics = await getCanvasMetrics(page);
  const strokeBlocksMs = [];
  for (let i = 0; i < 5; i += 1) {
    const y = 1000 + i * 700;
    const timing = await performMouseStroke(page, metrics, [
      { x: 1000, y },
      { x: 2000, y },
      { x: 3000, y },
    ]);
    strokeBlocksMs.push(timing.inputToFirstSubmitMs);
    if (i < 4) await page.waitForTimeout(40);
  }
  const diag = await page.evaluate(() => {
    const d = window.__largeCanvasPerfDiag;
    return {
      prepareEndStrokeWaitCount: d.onSubmittedWorkDoneCount,
      prepareEndStrokeWaitMs: d.onSubmittedWorkDoneTotalMs,
      readbackMapAsyncCount: d.mapAsyncCount,
      readbackStallMs: d.mapAsyncTotalMs,
    };
  });
  const sorted = [...strokeBlocksMs].sort((a, b) => a - b);
  return {
    strokeCount: 5,
    intervalMs: 40,
    prepareEndStrokeWaitCount: diag.prepareEndStrokeWaitCount,
    prepareEndStrokeWaitMs: round2(diag.prepareEndStrokeWaitMs),
    readbackMapAsyncCount: diag.readbackMapAsyncCount,
    readbackStallMs: round2(diag.readbackStallMs),
    interStrokeStartBlockP50Ms: round2(percentile(sorted, 50)),
    interStrokeStartBlockMaxMs: round2(Math.max(...sorted)),
  };
}

async function runScenarioS5(page) {
  await ensureDocumentSize(page, 6000, 6000);
  await page.evaluate(async () => {
    const { useSelectionStore, useToolStore, useDocumentStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const existing = useDocumentStore.getState().layers;
    for (let i = existing.length - 1; i >= 1; i -= 1) {
      const layer = existing[i];
      if (layer) await (await import('/src/document/stackActions.ts')).dispatchStackAction({type:'layer.delete',ids:[layer.id]});
    }
    useDocumentStore.getState().addLayer({ name: 'S5-HistoryLayer', type: 'raster', placement: 'top' });
    useToolStore.setState({
      currentTool: 'brush',
      brushSize: 500,
      brushHardness: 100,
      brushOpacity: 1,
      brushFlow: 1,
      brushColor: '#cc2244',
      brushTexture: null,
    });
    window.__layerAlphaSelectionPerfDiagEnabled = true;
  });
  await page.waitForTimeout(200);
  await waitRafs(page, 3);
  const metrics = await getCanvasMetrics(page);

  for (let i = 0; i < 25; i += 1) {
    const col = i % 5;
    const row = Math.floor(i / 5);
    const x = 900 + col * 950;
    const y = 900 + row * 950;
    const p1 = toClientPoint(metrics, x, y);
    const p2 = toClientPoint(metrics, x + 200, y + 100);
    await page.mouse.move(p1.x, p1.y);
    await page.mouse.down();
    await page.mouse.move(p2.x, p2.y, { steps: 2 });
    await page.mouse.up();
    await waitRafs(page, 1);
  }

  // Within 50ms of the 25th stroke ending, immediately trigger layer alpha selection.
  await page.waitForTimeout(20);
  const result = await page.evaluate(async () => {
    const { useDocumentStore, useSelectionStore, getLayerAlphaSelectionPerfHistory } =
      window.__benchModules;
    const activeLayerId = useDocumentStore.getState().activeLayerId;
    const t0 = performance.now();
    const status = activeLayerId
      ? await window.__canvasLoadLayerAlphaSelection?.(activeLayerId)
      : 'missing-layer';
    const onDemandSyncAndAlphaMs = performance.now() - t0;
    const history = getLayerAlphaSelectionPerfHistory();
    const latestPerf = history[history.length - 1] ?? null;
    const sel = useSelectionStore.getState();
    const gpuHistoryStats = window.__gpuStrokeHistoryStats?.() ?? null;
    return {
      status,
      onDemandSyncAndAlphaMs,
      hasSelection: sel.hasSelection,
      bounds: sel.bounds,
      readbackMs: latestPerf?.readbackMs ?? null,
      maskReadyMs: latestPerf?.maskReadyMs ?? null,
      workerPrepMs: latestPerf?.workerPrepMs ?? null,
      thresholdPixelCount: latestPerf?.thresholdPixelCount ?? null,
      gpuHistoryStats,
    };
  });

  return {
    strokeCount: 25,
    status: result.status,
    onDemandSyncAndAlphaMs: round2(result.onDemandSyncAndAlphaMs),
    readbackMs: round2(result.readbackMs ?? NaN),
    maskReadyMs: round2(result.maskReadyMs ?? NaN),
    workerPrepMs: round2(result.workerPrepMs ?? NaN),
    hasSelection: result.hasSelection,
    bounds: result.bounds,
    thresholdPixelCount: result.thresholdPixelCount,
    pixelCorrectnessPassed: result.status === 'applied' && result.hasSelection && result.bounds !== null,
    gpuHistoryStats: result.gpuHistoryStats,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let viteServer = null;
  let browser = null;

  try {
    let baseUrl = args.url;
    if (!baseUrl) {
      const freePort = await getFreePort();
      viteServer = await createServer({
        logLevel: 'error',
        server: { host: '127.0.0.1', port: freePort, strictPort: true, hmr: false },
      });
      await viteServer.listen();
      baseUrl = `http://127.0.0.1:${freePort}`;
    }

    browser = await chromium.launch({
      headless: true,
      channel: 'chromium',
      args: ['--enable-unsafe-webgpu'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') pageErrors.push(msg.text());
    });
    await page.addInitScript(installLargeCanvasPerfProbeScript);

    await page.goto(`${baseUrl}/app`, { waitUntil: 'networkidle' });
    const openWebButton = page.getByRole('button', { name: 'Open Web' });
    if (await openWebButton.isVisible().catch(() => false)) {
      await openWebButton.click();
    }
    await page.getByTestId('main-canvas').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForFunction(() => Boolean(window.__gpuBrushDiagnostics?.()), {
      timeout: 20000,
    });
    const maskGpuPatched = await loadBenchModules(page);

    const adapterInfo = await page.evaluate(async () => {
      const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
      return {
        hasWebGpu: Boolean(adapter),
        vendor: adapter?.info?.vendor ?? null,
        architecture: adapter?.info?.architecture ?? null,
        maxTextureDimension2D: adapter?.limits?.maxTextureDimension2D ?? null,
        selectionMaskGpuInstrumented: true,
      };
    });
    adapterInfo.selectionMaskGpuInstrumented = maskGpuPatched;

    const results = {};
    if (args.scenarios.includes('S1')) results.S1 = await runScenarioS1(page);
    if (args.scenarios.includes('S2')) results.S2 = await runScenarioS2(page);
    if (args.scenarios.includes('S2_DENSEKERNEL')) {
      results.S2_denseKernel = await runScenarioS2DenseKernel(page);
    }
    if (args.scenarios.includes('S3')) results.S3 = await runScenarioS3(page);
    if (args.scenarios.includes('S4')) results.S4 = await runScenarioS4Residency(page);
    if (args.scenarios.includes('S5')) results.S5 = await runScenarioS5(page);
    if (args.scenarios.includes('S6_GIANT16KSPARSE')) {
      results.S6_giant16kSparse = await runScenarioS6Giant16kSparse(page);
    }
    if (args.scenarios.includes('M4_PARITY')) {
      results.m4ParityGate = await runM4ParityGateScenario(page);
    }

    await ensureDocumentSize(page, 6000, 6000);
    await waitRafs(page, 2);
    const swapchain = await page.evaluate(() => {
      const gpu = document.querySelector('[data-testid="gpu-canvas"]');
      const main = document.querySelector('[data-testid="main-canvas"]');
      const container = document.querySelector('.canvas-container');
      const rect = container?.getBoundingClientRect();
      const width = gpu ? gpu.width : 0;
      const height = gpu ? gpu.height : 0;
      const singleBufferBytes = width * height * 4;
      return {
        presentationMode: gpu?.dataset.presentationMode ?? 'legacy-document',
        documentSize: main ? [main.width, main.height] : null,
        containerCssSize: rect ? [Math.round(rect.width), Math.round(rect.height)] : null,
        dpr: window.devicePixelRatio || 1,
        presentationSize: [width, height],
        swapchainBytes: singleBufferBytes,
        swapchainDoubleBufferBytes: singleBufferBytes * 2,
        swapchainTripleBufferBytes: singleBufferBytes * 3,
        swapchainTripleBufferMB: Math.round(((singleBufferBytes * 3) / (1024 * 1024)) * 100) / 100,
        legacyDocTripleBufferBytes: main ? main.width * main.height * 4 * 3 : 0,
      };
    });

    const report = {
      stage: args.stage,
      capturedAt: new Date().toISOString(),
      environment: adapterInfo,
      swapchain,
      pageErrors,
      scenarios: results,
    };

    mkdirSync(path.dirname(args.out), { recursive: true });
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify(report, null, 2)}\nSaved: ${args.out}\n`);
  } finally {
    if (browser) await browser.close();
    if (viteServer) await viteServer.close();
  }
}

main().catch((error) => {
  process.stderr.write(`[large-canvas-perf-benchmark] ${error?.stack || String(error)}\n`);
  process.exit(1);
});
