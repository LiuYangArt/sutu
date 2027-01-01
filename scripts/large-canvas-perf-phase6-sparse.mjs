import {
  ensureDocumentSize,
  getCanvasMetrics,
  performMouseStroke,
  round2,
  waitRafs,
} from './large-canvas-perf-scenarios.mjs';

export async function runScenarioS6Giant16kSparse(page) {
  const giantW = 16000;
  const giantH = 16000;
  await ensureDocumentSize(page, giantW, giantH);
  await page.evaluate(async () => {
    const { useSelectionStore, useDocumentStore, useToolStore } = window.__benchModules;
    useSelectionStore.getState().deselectAll();
    const existing = useDocumentStore.getState().layers;
    for (let i = existing.length - 1; i >= 1; i -= 1) {
      const layer = existing[i];
      if (layer) await (await import('/src/document/stackActions.ts')).dispatchStackAction({type:'layer.delete',ids:[layer.id]});
    }
    useDocumentStore.getState().addLayer({ name: 'S6-Giant-Layer-1', type: 'raster', placement: 'top' });
    useDocumentStore.getState().addLayer({ name: 'S6-Giant-Layer-2', type: 'raster', placement: 'top' });
    const layers = useDocumentStore.getState().layers;
    const paintLayer = layers[1] ?? layers[0];
    if (paintLayer) useDocumentStore.getState().setActiveLayer(paintLayer.id);
    useToolStore.setState({
      currentTool: 'brush',
      brushColor: '#e63344',
      brushSize: 800,
      brushHardness: 50,
      brushOpacity: 1,
      brushFlow: 1,
      brushSpacing: 0.2,
      brushTexture: null,
      wetEdgeEnabled: false,
      dualBrushEnabled: false,
      textureEnabled: false,
    });
  });
  await waitRafs(page, 4);

  const idleDiag = await page.evaluate(() => {
    window.__largeCanvasPerfDiag.reset();
    return window.__gpuBrushDiagnostics?.()?.sparseScratch ?? null;
  });

  const selCommitMs = await page.evaluate(async () => {
    const store = window.__benchModules.useSelectionStore.getState();
    store.setSelectionMode('new');
    store.beginSelection({ x: 7600, y: 7600 });
    store.updateCreationRect({ x: 7600, y: 7600 }, { x: 9400, y: 9400 });
    const t0 = performance.now();
    await store.commitSelection(16000, 16000, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return performance.now() - t0;
  });

  const metrics = await getCanvasMetrics(page);
  const strokeTiming = await performMouseStroke(page, metrics, [
    { x: 7800, y: 7800 },
    { x: 8192, y: 8192 },
    { x: 8600, y: 8600 },
    { x: 9000, y: 9000 },
  ]);
  await waitRafs(page, 4);

  const afterStroke = await page.evaluate(async () => {
    const diag = window.__largeCanvasPerfDiag;
    const brushDiag = window.__gpuBrushDiagnostics?.() ?? null;
    const sparseScratch = brushDiag?.sparseScratch ?? null;

    const dynImport = new Function('s', 'return import(s)');
    const [
      { GPUContext, GPUStrokeAccumulator },
      { PingPongBuffer },
      { ComputeBrushPipeline },
      { decodeFloat16 },
    ] = await Promise.all([
      dynImport('/src/gpu/index.ts'),
      dynImport('/src/gpu/resources/PingPongBuffer.ts'),
      dynImport('/src/gpu/pipeline/ComputeBrushPipeline.ts'),
      dynImport('/src/gpu/strokeAccumulator/shared.ts'),
    ]);

    const device = GPUContext.getInstance().device;
    let boundaryParityMaxDiff = -1;
    let boundaryParityPassed = false;
    if (device) {
      const size = 1024;
      const pp = new PingPongBuffer(device, size, size, 1.0);
      pp.clear(device);
      const refPipeline = new ComputeBrushPipeline(device);
      refPipeline.updateCanvasSize(size, size);

      const dabs = [
        {
          x: 511.5,
          y: 511.5,
          size: 48,
          hardness: 0.4,
          r: 0.85,
          g: 0.25,
          b: 0.15,
          dabOpacity: 0.9,
          flow: 0.65,
          roundness: 0.8,
          angleCos: Math.cos(0.4),
          angleSin: Math.sin(0.4),
        },
        {
          x: 536.0,
          y: 502.0,
          size: 42,
          hardness: 0.6,
          r: 0.15,
          g: 0.55,
          b: 0.9,
          dabOpacity: 0.85,
          flow: 0.55,
          roundness: 0.7,
          angleCos: Math.cos(1.1),
          angleSin: Math.sin(1.1),
        },
      ];
      {
        const enc = device.createCommandEncoder();
        refPipeline.dispatch(enc, pp.source, pp.dest, dabs);
        pp.copyDestToSourceTexelRect(enc, { x: 400, y: 400, width: 256, height: 256 });
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
      }

      const acc = new GPUStrokeAccumulator(device, size, size);
      acc.setPreviewReadbackEnabled(false);
      acc.beginStroke();
      for (const d of dabs) {
        acc.stampDab({
          x: d.x,
          y: d.y,
          size: d.size * 2,
          hardness: d.hardness,
          color: `#${Math.round(d.r * 255)
            .toString(16)
            .padStart(2, '0')}${Math.round(d.g * 255)
            .toString(16)
            .padStart(2, '0')}${Math.round(d.b * 255)
            .toString(16)
            .padStart(2, '0')}`,
          dabOpacity: d.dabOpacity,
          flow: d.flow,
          roundness: d.roundness,
          angle: (Math.atan2(d.angleSin, d.angleCos) * 180) / Math.PI,
        });
      }
      acc.flush();
      await device.queue.onSubmittedWorkDone();

      const readPatch = async (tex, ox, oy, w, h) => {
        const bpr = Math.ceil((w * 8) / 256) * 256;
        const buf = device.createBuffer({
          size: bpr * h,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const enc = device.createCommandEncoder();
        enc.copyTextureToBuffer(
          { texture: tex, origin: { x: ox, y: oy } },
          { buffer: buf, bytesPerRow: bpr },
          [w, h]
        );
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const u16 = new Uint16Array(buf.getMappedRange(0, bpr * h));
        const out = new Float32Array(w * h * 4);
        const stride = bpr / 2;
        for (let py = 0; py < h; py += 1) {
          for (let px = 0; px < w; px += 1) {
            const s = py * stride + px * 4;
            const d = (py * w + px) * 4;
            out[d] = decodeFloat16(u16[s] ?? 0);
            out[d + 1] = decodeFloat16(u16[s + 1] ?? 0);
            out[d + 2] = decodeFloat16(u16[s + 2] ?? 0);
            out[d + 3] = decodeFloat16(u16[s + 3] ?? 0);
          }
        }
        buf.unmap();
        buf.destroy();
        return out;
      };

      const refPatch = await readPatch(pp.source, 480, 480, 64, 64);
      const src = acc.getScratchSource();
      const t00 = src.getTileAtTexelCoords(0, 0);
      const t10 = src.getTileAtTexelCoords(1, 0);
      const t01 = src.getTileAtTexelCoords(0, 1);
      const t11 = src.getTileAtTexelCoords(1, 1);

      if (t00 && t10 && t01 && t11) {
        const p00 = await readPatch(t00.texture, 480, 480, 32, 32);
        const p10 = await readPatch(t10.texture, 0, 480, 32, 32);
        const p01 = await readPatch(t01.texture, 480, 0, 32, 32);
        const p11 = await readPatch(t11.texture, 0, 0, 32, 32);
        let maxDiff = 0;
        for (let py = 0; py < 64; py += 1) {
          for (let px = 0; px < 64; px += 1) {
            const quad = py < 32 ? (px < 32 ? p00 : p10) : px < 32 ? p01 : p11;
            const qx = px & 31;
            const qy = py & 31;
            const qi = (qy * 32 + qx) * 4;
            const ri = (py * 64 + px) * 4;
            for (let c = 0; c < 4; c += 1) {
              const diff = Math.abs((quad[qi + c] ?? 0) - (refPatch[ri + c] ?? 0));
              if (diff > maxDiff) maxDiff = diff;
            }
          }
        }
        boundaryParityMaxDiff = maxDiff;
        boundaryParityPassed = maxDiff <= 0.01;
      }
      pp.destroy();
      refPipeline.destroy();
      acc.destroy();
    }

    return {
      sparseScratch,
      maxScratchTextureDimObserved: diag.maxScratchTextureDim,
      scratchTextureCreateCount: diag.scratchTextureCreateCount,
      boundaryParityMaxDiff,
      boundaryParityPassed,
    };
  });

  await page.evaluate(() => {
    window.__benchModules.useSelectionStore.getState().deselectAll();
  });

  const legacy6kBytes = 6000 * 6000 * 8 * 5;
  const legacy16kBytes = 16000 * 16000 * 8 * 5;
  const allocatedBytes = afterStroke.sparseScratch?.allocatedBytes ?? 0;

  return {
    canvas: [giantW, giantH],
    selectionCommitMs: round2(selCommitMs),
    strokeAcross8192InputToFrameMs: round2(strokeTiming.inputToFirstSubmitMs),
    strokeAcross8192TotalMs: round2(strokeTiming.totalToFrameMs),
    idleScratchAllocatedBytes: idleDiag?.allocatedBytes ?? null,
    idleScratchAllocatedMB: idleDiag ? round2(idleDiag.allocatedBytes / (1024 * 1024)) : null,
    scratchAllocatedBytes: allocatedBytes,
    scratchAllocatedMB: round2(allocatedBytes / (1024 * 1024)),
    activeTileCount: afterStroke.sparseScratch?.activeTileCount ?? null,
    idleTileCount: afterStroke.sparseScratch?.idleTileCount ?? null,
    maxTextureDimensionCreated: afterStroke.sparseScratch?.maxTextureDimensionCreated ?? null,
    maxScratchTextureDimObserved: afterStroke.maxScratchTextureDimObserved,
    legacy6kScratchMB: round2(legacy6kBytes / (1024 * 1024)),
    legacy16kScratchMB: round2(legacy16kBytes / (1024 * 1024)),
    savingsVsLegacy16kPct: round2(((legacy16kBytes - allocatedBytes) / legacy16kBytes) * 100),
    boundary512RealGpuParityMaxDiff: round2(afterStroke.boundaryParityMaxDiff),
    boundary512RealGpuParityPassed: afterStroke.boundaryParityPassed,
  };
}
