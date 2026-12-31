import { precisionProbe } from './precision-probe.mjs';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

// Dev-only, same-origin sink. No caller-supplied filenames or general filesystem access.
export function capturePlugin(profile, runtime, synthetic = false, firstTile = false) {
  const precision = precisionProbe(process.env.SUTU_TILE_PRECISION, synthetic, firstTile);
  const endpoint = '/capture-' + randomUUID();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return {
    name: 'v2-manual-capture',
    enforce: 'pre',
    transform(code, id) {
      const probe = precision?.(code, id);
      if (probe) return probe;
      // The workload clock owns idle ticks. Do not race a second web timer.
      if (id.endsWith('/src/App.tsx')) {
        const marker = "const saved = await runAutoSaveTick('idle');";
        if (!code.includes(marker)) throw Error('Missing idle timer');
        return code.replace(marker, 'if(window.__v2Run)return;' + marker);
      }
      if (id.endsWith('/stores/file.ts')) {
        const marker = 'const persistResult = await persistWebCanvasDraft({';
        if (!code.includes(marker)) throw Error('Missing web snapshot marker');
        return code.replace(marker, 'window.__v2Run?.snapshotReady?.();' + marker);
      }
      if (firstTile && synthetic && id.endsWith('/gpu/GPUStrokeAccumulator.ts')) {
        const marker = 'const deferPost = this.dualMaskActive;';
        if (!code.includes(marker)) throw Error('Missing batch marker');
        return code.replace(
          marker,
          marker +
            `if(window.__v2Run) window.__v2Run.report.precisionProbe=${JSON.stringify(process.env.SUTU_TILE_PRECISION || 'stock')};window.__v2Run?.report.batches.push([this.instanceBuffer?.count,this.textureInstanceBuffer?.count,this.secondaryInstanceBuffer?.count,this.secondaryTextureInstanceBuffer?.count]);`
        );
      }
      if (firstTile && synthetic && id.endsWith('/layers/GpuCanvasRenderer.ts')) {
        const marker =
          'const targetTile = existingTile ?? this.layerStore.getOrCreateTile(layerId, coord);';
        if (!code.includes(marker)) throw Error('Missing tile commit hook');
        return code.replace(
          marker,
          marker +
            `window.__v2Run?.captureOperands(this.device,encoder,sparseTile?.texture??scratchTexture,existingTile?.texture,rect,scratchOriginX,scratchOriginY,{renderScale,opacity:clampedOpacity,compositeMode,applyDither,ditherStrength,mask:sel.mode});`
        );
      }
      if (synthetic && id.endsWith('/gpuCanvasRendererReadback.ts')) {
        const marker = 'const source = ctx.resolveLayerTileRef(layer.id, coord);';
        if (!code.includes(marker)) throw Error('Layer sample point missing');
        return code.replace(
          marker,
          marker +
            'if(window.__v2Run?.probing) await window.__v2Run.inspectTile(ctx.device,source.texture,tileRect);'
        );
      }
      if (synthetic && id.endsWith('/Canvas/useGlobalExports.ts')) {
        const gpu = 'return imageDataToCanvas(gpuImage) ?? undefined;';
        const cpu = 'return cloneCanvasElement(compositeCanvas) ?? compositeCanvas;';
        const encode = "return compositeCanvas?.toDataURL('image/png');";
        if (![gpu, cpu, encode].every((m) => code.includes(m)))
          throw Error('Missing pixel boundary');
        return code
          .replace(gpu, "window.__v2Run?.probe('gpuReadback',gpuImage);" + gpu)
          .replace(cpu, "window.__v2Run?.probe('cpuComposite',compositeCanvas);" + cpu)
          .replace(encode, "window.__v2Run?.probe('beforePng',compositeCanvas);" + encode);
      }
      if (id.endsWith('/stores/desktopWorkspacePersistence.ts')) {
        const marker = 'const result = await invoke<WorkspaceCheckpointSaveResult>(';
        if (!code.includes(marker)) throw Error('Missing workspace marker');
        return code.replace(marker, 'window.__v2Run?.checkpointReady?.(request.project);' + marker);
      }
      if (id.endsWith('/gpuCanvasRendererDisplayPass.ts')) {
        const submit = 'ctx.device.queue.submit([encoder.finish()]);';
        if (!code.includes(submit)) throw Error('Missing display submit');
        return code.replace(submit, submit + 'window.__v2Run?.submit();');
      }
      if (/brushRenderer\/(processPoint|finalizeStroke)\.ts$/.test(id)) {
        const marker = 'const timestampMs =';
        const engine = 'const pipelineDabs: RenderPipelineDab[]';
        if (id.endsWith('processPoint.ts') && (!code.includes(marker) || !code.includes(engine)))
          throw Error('Missing brush clock');
        return code
          .replaceAll('Math.random', '(window.__v2Run?.random ?? Math.random)')
          .replace('    inputMeta,', '    inputMeta:incomingMeta,')
          .replace(
            marker,
            `let inputMeta=incomingMeta;
          window.__v2Run?.point(inputMeta?.source,inputMeta?.phase,inputMeta?.deviceTimeUs,inputMeta?.hostTimeUs);
          if(window.__v2Run?.automatic)inputMeta=window.__v2Run.meta(inputMeta);
          ` + marker
          )
          .replace(
            engine,
            'window.__v2Run?.engine(rawSample,inputMeta?.randomSeed,pipelineResult.paint_infos);' +
              engine
          );
      }
    },
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          attrs: { type: 'module' },
          children: `import {arm} from '/scripts/v2/record-ingress.mjs';arm('${runtime}','${endpoint}',${synthetic});`,
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use(endpoint, async (req, res) => {
        if (
          req.method !== 'POST' ||
          req.headers.origin !== 'http://127.0.0.1:' + server.httpServer.address().port
        ) {
          res.writeHead(403).end();
          return;
        }
        const chunks = [];
        let bytes = 0;
        try {
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > 64 * 1024 * 1024) {
              res.writeHead(413).end();
              return;
            }
            chunks.push(chunk);
          }
          const capture = JSON.parse(Buffer.concat(chunks).toString());
          if (!Array.isArray(capture.rows) || capture.host?.runtime !== runtime) {
            res.writeHead(400).end();
            return;
          }
          const file =
            profile + (synthetic ? '/synthetic-ingress-' : '/ingress-') + randomUUID() + '.json';
          await writeFile(
            file,
            JSON.stringify({ head, synthetic, endpoint: 'renderer-ingress', capture }),
            {
              flag: 'wx',
            }
          );
          console.log(file, capture.rows.length, 'ingress records');
          res.end('ok');
        } catch (error) {
          console.error(error);
          res.writeHead(500).end();
        }
      });
    },
  };
}
