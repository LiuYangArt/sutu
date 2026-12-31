import { documentTarget, sameDocument } from '@/document/transactions';
import type { MutableRefObject, RefObject } from 'react';
import { invoke } from '@/platform/adapter';
import { useDocumentStore } from '@/stores/document';
import type { LayerRenderer } from '@/utils/layerRenderer';
import { decompressLz4PrependSize } from '@/utils/lz4';
import { renderLayerThumbnail } from '@/utils/layerThumbnail';
import { buildProjectProtocolUrl } from '@/utils/projectProtocolUrl';
import { toUint8Array } from '@/platform/formats/types';

type LayerBridgeScaleStaging = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
};

export type LoadLayerImagesInput = {
  id: string;
  imageData?: string;
  pngBytes?: Uint8Array | number[] | ArrayBuffer;
  rgbaBytes?: Uint8Array | number[] | ArrayBuffer;
  rgbaWidth?: number;
  rgbaHeight?: number;
  rgbaCodec?: 'raw_rgba' | 'raw_rgba_lz4';
  offsetX?: number;
  offsetY?: number;
  drawWidth?: number;
  drawHeight?: number;
  skipThumbnail?: boolean;
  traceBridgePerf?: boolean;
};

export type LoadLayerImagesFn = (
  layersData: LoadLayerImagesInput[],
  benchmarkSessionId?: string
) => Promise<void>;

function drawImageSourceWithPlacement(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  offsetX: number,
  offsetY: number,
  drawWidth: number | null,
  drawHeight: number | null
): void {
  if (drawWidth !== null && drawHeight !== null) {
    ctx.drawImage(source, offsetX, offsetY, drawWidth, drawHeight);
    return;
  }
  ctx.drawImage(source, offsetX, offsetY);
}

function drawImageDataWithPlacement(args: {
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  imgWidth: number;
  imgHeight: number;
  offsetX: number;
  offsetY: number;
  drawWidth: number | null;
  drawHeight: number | null;
  bridgeScaleStagingRef: MutableRefObject<LayerBridgeScaleStaging | null>;
}): void {
  const {
    ctx,
    imageData,
    imgWidth,
    imgHeight,
    offsetX,
    offsetY,
    drawWidth,
    drawHeight,
    bridgeScaleStagingRef,
  } = args;
  const needsScale =
    drawWidth !== null &&
    drawHeight !== null &&
    (drawWidth !== imgWidth || drawHeight !== imgHeight);
  if (!needsScale) {
    ctx.putImageData(imageData, offsetX, offsetY);
    return;
  }

  let staging = bridgeScaleStagingRef.current;
  if (!staging || staging.canvas.width !== imgWidth || staging.canvas.height !== imgHeight) {
    const canvas = document.createElement('canvas');
    canvas.width = imgWidth;
    canvas.height = imgHeight;
    const stagingCtx = canvas.getContext('2d');
    if (!stagingCtx) {
      ctx.putImageData(imageData, offsetX, offsetY);
      return;
    }
    staging = { canvas, ctx: stagingCtx };
    bridgeScaleStagingRef.current = staging;
  }

  const stagingCtx = staging.ctx;
  if (!stagingCtx) {
    ctx.putImageData(imageData, offsetX, offsetY);
    return;
  }
  stagingCtx.putImageData(imageData, 0, 0);
  ctx.drawImage(staging.canvas, offsetX, offsetY, drawWidth, drawHeight);
}

export function createLoadLayerImagesHandler(args: {
  layerRendererRef: RefObject<LayerRenderer | null>;
  bridgeScaleStagingRef: MutableRefObject<LayerBridgeScaleStaging | null>;
  markGpuLayerDirty?: (layerIds?: string | string[]) => void;
  compositeAndRender: () => void;
  waitForAnimationFrame: () => Promise<void>;
}): LoadLayerImagesFn {
  const {
    layerRendererRef,
    bridgeScaleStagingRef,
    markGpuLayerDirty,
    compositeAndRender,
    waitForAnimationFrame,
  } = args;

  return async (layersData, benchmarkSessionId) => {
    const owner = documentTarget();
    function check() {
      if (!sameDocument(owner)) throw Error('STALE_HYDRATION');
    }
    const docState = useDocumentStore.getState();
    const docWidth = docState.width;
    const docHeight = docState.height;
    const updateLayerThumbnail = docState.updateLayerThumbnail;

    function updateThumbnailForLayer(layerId: string, layerCanvas: HTMLCanvasElement): void {
      const thumb = renderLayerThumbnail(layerCanvas, docWidth, docHeight);
      if (thumb) updateLayerThumbnail(layerId, thumb);
    }

    let fetchTotal = 0;
    let decompressTotal = 0;
    let renderTotal = 0;
    let thumbnailTotal = 0;
    let markDirtyTotal = 0;
    let compositeTotal = 0;
    const loadStartTotal = performance.now();
    const shouldTraceBridgePerf = layersData.some((layer) => layer.traceBridgePerf);
    const loadedLayerIds: string[] = [];
    const missingImageTargetLayerIds: string[] = [];
    const WAIT_FOR_LAYER_MAX_FRAMES = 12;

    async function waitForLayerRenderer(): Promise<LayerRenderer | null> {
      for (let frame = 0; frame < WAIT_FOR_LAYER_MAX_FRAMES; frame += 1) {
        const renderer = layerRendererRef.current;
        if (renderer) return renderer;
        await waitForAnimationFrame();
      }
      return layerRendererRef.current;
    }

    if (!layerRendererRef.current) {
      if (layersData.length === 0) return;
      const renderer = await waitForLayerRenderer();
      if (!renderer) {
        throw new Error('Layer renderer unavailable while loading layer images.');
      }
    }

    async function waitForRendererLayer(
      layerId: string
    ): Promise<ReturnType<LayerRenderer['getLayer']>> {
      for (let frame = 0; frame < WAIT_FOR_LAYER_MAX_FRAMES; frame += 1) {
        const found = layerRendererRef.current?.getLayer(layerId);
        if (found) return found;
        await waitForAnimationFrame();
      }
      return undefined;
    }

    for (const layerData of layersData) {
      check();
      let layer = layerRendererRef.current?.getLayer(layerData.id);
      if (!layer && (layerData.imageData || layerData.pngBytes || layerData.rgbaBytes)) {
        layer = await waitForRendererLayer(layerData.id);
        check();
      }
      if (!layer) {
        if (layerData.imageData || layerData.pngBytes || layerData.rgbaBytes) {
          missingImageTargetLayerIds.push(layerData.id);
        }
        continue;
      }
      loadedLayerIds.push(layerData.id);

      const offsetX = layerData.offsetX ?? 0;
      const offsetY = layerData.offsetY ?? 0;
      const drawWidth =
        typeof layerData.drawWidth === 'number' && Number.isFinite(layerData.drawWidth)
          ? Math.max(1, Math.round(layerData.drawWidth))
          : null;
      const drawHeight =
        typeof layerData.drawHeight === 'number' && Number.isFinite(layerData.drawHeight)
          ? Math.max(1, Math.round(layerData.drawHeight))
          : null;

      if (layerData.rgbaBytes) {
        const rgbaBytes = toUint8Array(layerData.rgbaBytes);
        if (!rgbaBytes) {
          throw new Error(`Missing RGBA bytes for layer ${layerData.id}.`);
        }
        const rawRgbaWidth = layerData.rgbaWidth;
        const rawRgbaHeight = layerData.rgbaHeight;
        if (
          typeof rawRgbaWidth !== 'number' ||
          !Number.isFinite(rawRgbaWidth) ||
          typeof rawRgbaHeight !== 'number' ||
          !Number.isFinite(rawRgbaHeight)
        ) {
          throw new Error(`Missing RGBA dimensions for layer ${layerData.id}.`);
        }
        const rgbaWidth = Math.max(1, Math.round(rawRgbaWidth));
        const rgbaHeight = Math.max(1, Math.round(rawRgbaHeight));
        const expectedByteLength = rgbaWidth * rgbaHeight * 4;
        let decoded = rgbaBytes;
        if (layerData.rgbaCodec === 'raw_rgba_lz4') {
          const decompressStart = performance.now();
          decoded = decompressLz4PrependSize(rgbaBytes);
          decompressTotal += performance.now() - decompressStart;
        }
        if (decoded.length !== expectedByteLength) {
          throw new Error(
            `RGBA payload size mismatch for layer ${layerData.id}: expected ${expectedByteLength}, got ${decoded.length}.`
          );
        }
        const renderStart = performance.now();
        const imageData = new ImageData(new Uint8ClampedArray(decoded), rgbaWidth, rgbaHeight);
        layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
        drawImageDataWithPlacement({
          ctx: layer.ctx,
          imageData,
          imgWidth: rgbaWidth,
          imgHeight: rgbaHeight,
          offsetX,
          offsetY,
          drawWidth,
          drawHeight,
          bridgeScaleStagingRef,
        });
        if (!layerData.skipThumbnail) {
          const thumbnailStart = performance.now();
          updateThumbnailForLayer(layerData.id, layer.canvas);
          thumbnailTotal += performance.now() - thumbnailStart;
        }
        renderTotal += performance.now() - renderStart;
      } else if (layerData.pngBytes) {
        const pngBytes = toUint8Array(layerData.pngBytes);
        if (!pngBytes) {
          throw new Error(`Missing PNG bytes for layer ${layerData.id}.`);
        }
        const renderStart = performance.now();
        // Use just the layer view, not the complete recovery buffer or an extra PNG copy.
        const part =
          pngBytes.buffer instanceof ArrayBuffer
            ? new Uint8Array(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
            : Uint8Array.from(pngBytes);
        const bitmap = await createImageBitmap(new Blob([part], { type: 'image/png' }));
        try {
          check();
          layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
          drawImageSourceWithPlacement(layer.ctx, bitmap, offsetX, offsetY, drawWidth, drawHeight);
        } finally {
          bitmap.close();
        }
        if (!layerData.skipThumbnail) {
          const thumbnailStart = performance.now();
          updateThumbnailForLayer(layerData.id, layer.canvas);
          thumbnailTotal += performance.now() - thumbnailStart;
        }
        renderTotal += performance.now() - renderStart;
      } else if (layerData.imageData) {
        const imgSrc = layerData.imageData.startsWith('data:')
          ? layerData.imageData
          : `data:image/png;base64,${layerData.imageData}`;
        const isDataUrl = imgSrc.startsWith('data:');

        const img = new Image();
        if (!isDataUrl) {
          img.crossOrigin = 'anonymous';
        }
        await new Promise<void>((resolve, reject) => {
          img.onload = () => {
            if (!sameDocument(owner)) {
              reject(Error('STALE_HYDRATION'));
              return;
            }
            layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
            drawImageSourceWithPlacement(layer.ctx, img, offsetX, offsetY, drawWidth, drawHeight);
            if (!layerData.skipThumbnail) {
              const thumbnailStart = performance.now();
              updateThumbnailForLayer(layerData.id, layer.canvas);
              thumbnailTotal += performance.now() - thumbnailStart;
            }
            resolve();
          };
          img.onerror = () => {
            reject(new Error(`Failed to decode layer image for layer ${layerData.id}.`));
          };
          img.src = imgSrc;
        });
      } else {
        const url = buildProjectProtocolUrl(`/layer/${layerData.id}`);
        try {
          const fetchStart = performance.now();
          const response = await fetch(url);
          const buffer = await response.arrayBuffer();
          check();
          fetchTotal += performance.now() - fetchStart;

          const contentType = response.headers.get('Content-Type') || '';
          const imgWidth = parseInt(response.headers.get('X-Image-Width') || '0');
          const imgHeight = parseInt(response.headers.get('X-Image-Height') || '0');

          if (contentType === 'image/x-rgba-lz4') {
            const decompressStart = performance.now();
            const decompressed = decompressLz4PrependSize(new Uint8Array(buffer));
            decompressTotal += performance.now() - decompressStart;

            if (imgWidth > 0 && imgHeight > 0) {
              const renderStart = performance.now();
              const imageData = new ImageData(
                new Uint8ClampedArray(decompressed),
                imgWidth,
                imgHeight
              );
              layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
              drawImageDataWithPlacement({
                ctx: layer.ctx,
                imageData,
                imgWidth,
                imgHeight,
                offsetX,
                offsetY,
                drawWidth,
                drawHeight,
                bridgeScaleStagingRef,
              });
              if (!layerData.skipThumbnail) {
                const thumbnailStart = performance.now();
                updateThumbnailForLayer(layerData.id, layer.canvas);
                thumbnailTotal += performance.now() - thumbnailStart;
              }
              renderTotal += performance.now() - renderStart;
            }
          } else if (contentType === 'image/x-rgba') {
            if (imgWidth > 0 && imgHeight > 0) {
              const renderStart = performance.now();
              const imageData = new ImageData(new Uint8ClampedArray(buffer), imgWidth, imgHeight);
              layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
              drawImageDataWithPlacement({
                ctx: layer.ctx,
                imageData,
                imgWidth,
                imgHeight,
                offsetX,
                offsetY,
                drawWidth,
                drawHeight,
                bridgeScaleStagingRef,
              });
              if (!layerData.skipThumbnail) {
                const thumbnailStart = performance.now();
                updateThumbnailForLayer(layerData.id, layer.canvas);
                thumbnailTotal += performance.now() - thumbnailStart;
              }
              renderTotal += performance.now() - renderStart;
            }
          } else {
            const renderStart = performance.now();
            const blob = new Blob([buffer], { type: contentType });
            const bitmap = await createImageBitmap(blob);
            if (!sameDocument(owner)) {
              bitmap.close();
              check();
            }
            layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
            drawImageSourceWithPlacement(
              layer.ctx,
              bitmap,
              offsetX,
              offsetY,
              drawWidth,
              drawHeight
            );
            if (!layerData.skipThumbnail) {
              const thumbnailStart = performance.now();
              updateThumbnailForLayer(layerData.id, layer.canvas);
              thumbnailTotal += performance.now() - thumbnailStart;
            }
            renderTotal += performance.now() - renderStart;
          }
        } catch (error) {
          console.warn(`Failed to load layer image: ${layerData.id}`, error);
        }
      }
    }

    check();
    if (missingImageTargetLayerIds.length > 0) {
      throw new Error(
        `Layer renderer missing target layers: ${missingImageTargetLayerIds.join(', ')}`
      );
    }

    if (loadedLayerIds.length > 0) {
      const markDirtyStart = performance.now();
      markGpuLayerDirty?.(loadedLayerIds);
      markDirtyTotal += performance.now() - markDirtyStart;
    }

    const compositeStart = performance.now();
    compositeAndRender();
    compositeTotal += performance.now() - compositeStart;

    if (benchmarkSessionId) {
      await invoke('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'fetch',
        durationMs: fetchTotal,
      });
      await invoke('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'decompress',
        durationMs: decompressTotal,
      });
      await invoke('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'render',
        durationMs: renderTotal,
      });
      await invoke('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'thumbnail',
        durationMs: thumbnailTotal,
      });
      await invoke('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'composite',
        durationMs: compositeTotal,
      });
      await invoke<string | null>('report_benchmark', {
        sessionId: benchmarkSessionId,
        phase: 'complete',
        durationMs: 0,
      });
    }

    if (shouldTraceBridgePerf) {
      const totalMs = performance.now() - loadStartTotal;
      console.info(
        `[BridgeLoadBreakdown] layers=${loadedLayerIds.length} ` +
          `fetch=${fetchTotal.toFixed(2)}ms ` +
          `decompress=${decompressTotal.toFixed(2)}ms ` +
          `render=${renderTotal.toFixed(2)}ms ` +
          `thumbnail=${thumbnailTotal.toFixed(2)}ms ` +
          `markDirty=${markDirtyTotal.toFixed(2)}ms ` +
          `composite=${compositeTotal.toFixed(2)}ms ` +
          `total=${totalMs.toFixed(2)}ms`
      );
    }
  };
}
