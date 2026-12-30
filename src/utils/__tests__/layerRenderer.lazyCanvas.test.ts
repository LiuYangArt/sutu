import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerRenderer } from '../layerRenderer';
import { renderEmptyLayerThumbnail } from '../layerThumbnail';
import { syncLayerCanvasToGpu } from '@/components/Canvas/canvasRuntime/syncLayerToGpu';

function createMock2dContext(width: number, height: number) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  const ctx = {
    lineCap: 'butt',
    lineJoin: 'miter',
    fillStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    clearRect: vi.fn(() => {
      pixels.fill(0);
    }),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      const color = String(ctx.fillStyle).toLowerCase();
      const rgba: [number, number, number, number] =
        color === '#ffffff'
          ? [255, 255, 255, 255]
          : color === '#ff0000'
            ? [255, 0, 0, 255]
            : [10, 20, 30, 255];
      const startX = Math.max(0, Math.floor(x));
      const startY = Math.max(0, Math.floor(y));
      const endX = Math.min(width, Math.ceil(x + w));
      const endY = Math.min(height, Math.ceil(y + h));
      for (let py = startY; py < endY; py += 1) {
        for (let px = startX; px < endX; px += 1) {
          const idx = (py * width + px) * 4;
          pixels[idx] = rgba[0];
          pixels[idx + 1] = rgba[1];
          pixels[idx + 2] = rgba[2];
          pixels[idx + 3] = rgba[3];
        }
      }
    }),
    drawImage: vi.fn(),
    getImageData: vi.fn((x: number, y: number, w: number, h: number) => {
      const out = new ImageData(w, h);
      for (let py = 0; py < h; py += 1) {
        for (let px = 0; px < w; px += 1) {
          const srcIdx = ((y + py) * width + (x + px)) * 4;
          const dstIdx = (py * w + px) * 4;
          out.data[dstIdx] = pixels[srcIdx] ?? 0;
          out.data[dstIdx + 1] = pixels[srcIdx + 1] ?? 0;
          out.data[dstIdx + 2] = pixels[srcIdx + 2] ?? 0;
          out.data[dstIdx + 3] = pixels[srcIdx + 3] ?? 0;
        }
      }
      return out;
    }),
    putImageData: vi.fn((img: ImageData, dx = 0, dy = 0) => {
      for (let py = 0; py < img.height; py += 1) {
        for (let px = 0; px < img.width; px += 1) {
          const tx = dx + px;
          const ty = dy + py;
          if (tx < 0 || ty < 0 || tx >= width || ty >= height) continue;
          const srcIdx = (py * img.width + px) * 4;
          const dstIdx = (ty * width + tx) * 4;
          pixels[dstIdx] = img.data[srcIdx] ?? 0;
          pixels[dstIdx + 1] = img.data[srcIdx + 1] ?? 0;
          pixels[dstIdx + 2] = img.data[srcIdx + 2] ?? 0;
          pixels[dstIdx + 3] = img.data[srcIdx + 3] ?? 0;
        }
      }
    }),
  };
  return ctx as unknown as CanvasRenderingContext2D;
}

describe('LayerRenderer lazy 2D canvas instantiation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allocates 0 HTMLCanvasElements for a 10000x10000 renderer with 5 transparent layers, thumbnails, resize, and GPU empty sync', () => {
    const createdCanvases: Array<{ width: number; height: number }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        const record = { width: 0, height: 0 };
        createdCanvases.push(record);
        const fakeCanvas = {
          get width() {
            return record.width;
          },
          set width(v: number) {
            record.width = v;
          },
          get height() {
            return record.height;
          },
          set height(v: number) {
            record.height = v;
          },
          getContext: vi.fn(() =>
            createMock2dContext(Math.max(1, record.width), Math.max(1, record.height))
          ),
          toDataURL: vi.fn(() => 'data:image/png;base64,EMPTY'),
        };
        return fakeCanvas as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    }) as typeof document.createElement);

    const renderer = new LayerRenderer(10000, 10000);
    expect(renderer.getWidth()).toBe(10000);
    expect(renderer.getHeight()).toBe(10000);
    expect(renderer.hasAllocatedCompositeCanvas()).toBe(false);
    expect(renderer.hasAllocatedPreviewCanvas()).toBe(false);

    const layerIds = ['layer-1', 'layer-2', 'layer-3', 'layer-4', 'layer-5'];
    for (const id of layerIds) {
      const layer = renderer.createLayer(id, { visible: true, opacity: 100, blendMode: 'normal' });
      expect(layer.hasAllocatedCanvas?.()).toBe(false);
    }

    // Clearing unallocated layers keeps them unallocated
    renderer.clearLayer('layer-1');
    expect(renderer.getLayer('layer-1')?.hasAllocatedCanvas?.()).toBe(false);

    // Resizing via resize() and resizeWithOptions() keeps untouched layers unallocated
    renderer.resize(12000, 12000);
    expect(renderer.getWidth()).toBe(12000);
    expect(renderer.getHeight()).toBe(12000);
    renderer.resizeWithOptions({
      width: 14000,
      height: 14000,
      anchor: 'center',
      scaleContent: false,
      extensionColor: 'transparent',
      resampleMode: 'bilinear',
    });
    expect(renderer.getWidth()).toBe(14000);
    expect(renderer.getHeight()).toBe(14000);

    // Syncing unallocated transparent layers to GPU uses syncEmptyLayer with 0 canvas allocations
    const mockGpuRenderer = {
      syncLayerFromCanvas: vi.fn(),
      syncEmptyLayer: vi.fn(),
    };
    for (const id of layerIds) {
      const layer = renderer.getLayer(id)!;
      syncLayerCanvasToGpu(mockGpuRenderer, layer, 1);
    }
    expect(mockGpuRenderer.syncEmptyLayer).toHaveBeenCalledTimes(5);
    expect(mockGpuRenderer.syncLayerFromCanvas).not.toHaveBeenCalled();

    // Zero full-canvas elements allocated so far!
    expect(createdCanvases).toHaveLength(0);

    // Generating empty layer thumbnails only touches a tiny 32x32 thumb canvas (never 14000x14000)
    const thumb = renderEmptyLayerThumbnail(14000, 14000, null);
    expect(thumb).toBeDefined();
    for (const c of createdCanvases) {
      expect(c.width).toBeLessThanOrEqual(80);
      expect(c.height).toBeLessThanOrEqual(32);
    }
    for (const id of layerIds) {
      expect(renderer.getLayer(id)?.hasAllocatedCanvas?.()).toBe(false);
    }
    expect(renderer.hasAllocatedCompositeCanvas()).toBe(false);
    expect(renderer.hasAllocatedPreviewCanvas()).toBe(false);
  });

  it('materializes layer canvas transparently with pendingFillColor on first CPU access and preserves pixels losslessly', () => {
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
      if (tagName.toLowerCase() === 'canvas') {
        let width = 0;
        let height = 0;
        let cachedCtx: CanvasRenderingContext2D | null = null;
        const fakeCanvas = {
          get width() {
            return width;
          },
          set width(v: number) {
            width = v;
            cachedCtx = null;
          },
          get height() {
            return height;
          },
          set height(v: number) {
            height = v;
            cachedCtx = null;
          },
          getContext: vi.fn(() => {
            if (!cachedCtx) {
              cachedCtx = createMock2dContext(Math.max(1, width), Math.max(1, height));
            }
            return cachedCtx;
          }),
          toDataURL: vi.fn(() => 'data:image/png;base64,OK'),
        };
        return fakeCanvas as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    }) as typeof document.createElement);

    const renderer = new LayerRenderer(16, 16);
    const bg = renderer.createLayer('bg', {
      isBackground: true,
      fillColor: '#ffffff',
    });
    const paint = renderer.createLayer('paint', {
      visible: true,
      opacity: 100,
      blendMode: 'normal',
    });

    expect(bg.hasAllocatedCanvas?.()).toBe(false);
    expect(paint.hasAllocatedCanvas?.()).toBe(false);

    // Resize background with uniform color keeps it unallocated until accessed
    renderer.resizeWithOptions({
      width: 20,
      height: 20,
      anchor: 'top-left',
      scaleContent: false,
      extensionColor: '#ffffff',
      resampleMode: 'nearest',
    });
    expect(bg.hasAllocatedCanvas?.()).toBe(false);

    // Accessing bg.ctx materializes 20x20 canvas and fills it with #ffffff
    const bgImage = bg.ctx.getImageData(0, 0, 20, 20);
    expect(bg.hasAllocatedCanvas?.()).toBe(true);
    expect(bgImage.data[0]).toBe(255);
    expect(bgImage.data[1]).toBe(255);
    expect(bgImage.data[2]).toBe(255);
    expect(bgImage.data[3]).toBe(255);

    // Writing pixels to paint layer via setLayerImageData materializes and preserves them
    const patch = new ImageData(2, 2);
    patch.data.set([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]);
    renderer.setLayerImageData('paint', patch, 4, 5);
    expect(paint.hasAllocatedCanvas?.()).toBe(true);
    const readBack = renderer.getLayerImageData('paint')!;
    const idx = (5 * 20 + 4) * 4;
    expect([
      readBack.data[idx],
      readBack.data[idx + 1],
      readBack.data[idx + 2],
      readBack.data[idx + 3],
    ]).toEqual([255, 0, 0, 255]);

    // Calling composite() lazily materializes compositeCanvas on demand
    expect(renderer.hasAllocatedCompositeCanvas()).toBe(false);
    const composite = renderer.composite();
    expect(renderer.hasAllocatedCompositeCanvas()).toBe(true);
    expect(composite.width).toBe(20);
    expect(composite.height).toBe(20);
  });
});
