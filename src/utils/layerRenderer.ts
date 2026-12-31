import { BlendMode, type ResizeCanvasOptions } from '@/stores/document';
import { compositePixelWithTransparentFallback, TRANSPARENT_BACKDROP_EPS } from './layerBlendMath';
import { LazyLayerCanvas } from './lazyLayerCanvas';
import { tonePixel, type StrokeCompositeMode } from './toneStroke';

/**
 * Layer canvas data for rendering
 */
export interface LayerCanvas {
  id: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  visible: boolean;
  opacity: number;
  blendMode: BlendMode;
  isBackground: boolean; // Background layer cannot be erased to transparency
  hasAllocatedCanvas?: () => boolean;
  getPendingFillColor?: () => string | null;
}

export interface LayerMovePreview {
  activeLayerId: string;
  canvas: HTMLCanvasElement;
}

interface CompositeRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

function normalizeCompositeRegion(
  region: CompositeRegion | undefined,
  width: number,
  height: number
): CompositeRegion | null {
  if (!region) return null;
  const x = Math.max(0, Math.floor(region.x));
  const y = Math.max(0, Math.floor(region.y));
  const right = Math.min(width, Math.ceil(region.x + region.width));
  const bottom = Math.min(height, Math.ceil(region.y + region.height));
  const w = right - x;
  const h = bottom - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, width: w, height: h };
}

function compositeLayerWithBlend(args: {
  dstCtx: CanvasRenderingContext2D;
  sourceCanvas: HTMLCanvasElement;
  width: number;
  height: number;
  layerOpacity: number;
  blendMode: BlendMode;
  region?: CompositeRegion | null;
}): void {
  const { dstCtx, sourceCanvas, width, height, layerOpacity, blendMode, region } = args;
  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return;

  const targetRegion = normalizeCompositeRegion(region ?? undefined, width, height) ?? {
    x: 0,
    y: 0,
    width,
    height,
  };
  if (targetRegion.width <= 0 || targetRegion.height <= 0) return;

  const dst = dstCtx.getImageData(
    targetRegion.x,
    targetRegion.y,
    targetRegion.width,
    targetRegion.height
  );
  const src = srcCtx.getImageData(
    targetRegion.x,
    targetRegion.y,
    targetRegion.width,
    targetRegion.height
  );
  const out = dst.data;
  const srcData = src.data;

  for (let i = 0; i < out.length; i += 4) {
    const srcAlpha = ((srcData[i + 3] ?? 0) / 255) * layerOpacity;
    if (srcAlpha <= 0) continue;
    const pixelIndex = i >> 2;
    const pixelX = targetRegion.x + (pixelIndex % targetRegion.width);
    const pixelY = targetRegion.y + Math.floor(pixelIndex / targetRegion.width);

    const result = compositePixelWithTransparentFallback({
      blendMode,
      dstRgb: [(out[i] ?? 0) / 255, (out[i + 1] ?? 0) / 255, (out[i + 2] ?? 0) / 255],
      dstAlpha: (out[i + 3] ?? 0) / 255,
      srcRgb: [(srcData[i] ?? 0) / 255, (srcData[i + 1] ?? 0) / 255, (srcData[i + 2] ?? 0) / 255],
      srcAlpha,
      pixelX,
      pixelY,
      transparentBackdropEps: TRANSPARENT_BACKDROP_EPS,
    });

    out[i] = Math.round(result.rgb[0] * 255);
    out[i + 1] = Math.round(result.rgb[1] * 255);
    out[i + 2] = Math.round(result.rgb[2] * 255);
    out[i + 3] = Math.round(result.alpha * 255);
  }

  dstCtx.putImageData(dst, targetRegion.x, targetRegion.y);
}

function getAnchorOffset(
  anchor: ResizeCanvasOptions['anchor'],
  deltaX: number,
  deltaY: number
): { x: number; y: number } {
  let x: number;
  switch (anchor) {
    case 'top-left':
    case 'left':
    case 'bottom-left':
      x = 0;
      break;
    case 'top-right':
    case 'right':
    case 'bottom-right':
      x = deltaX;
      break;
    case 'top':
    case 'center':
    case 'bottom':
      x = Math.floor(deltaX / 2);
      break;
  }

  let y: number;
  switch (anchor) {
    case 'top-left':
    case 'top':
    case 'top-right':
      y = 0;
      break;
    case 'bottom-left':
    case 'bottom':
    case 'bottom-right':
      y = deltaY;
      break;
    case 'left':
    case 'center':
    case 'right':
      y = Math.floor(deltaY / 2);
      break;
  }

  return { x, y };
}

function configureResample(
  ctx: CanvasRenderingContext2D,
  mode: ResizeCanvasOptions['resampleMode']
): void {
  if (mode === 'nearest') {
    ctx.imageSmoothingEnabled = false;
    return;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = mode === 'bilinear' ? 'medium' : 'high';
}

/**
 * LayerRenderer manages multiple canvas layers and composites them.
 * All backing 2D HTMLCanvasElement instances (layers, compositeCanvas, previewLayerCanvas)
 * are instantiated lazily on first CPU access so GPU-First large-canvas sessions keep
 * 0-byte 2D canvas allocations for untouched transparent layers.
 */
export class LayerRenderer {
  private width: number;
  private height: number;
  private layers: Map<string, LazyLayerCanvas> = new Map();
  private layerOrder: string[] = [];
  private compositeCanvas: HTMLCanvasElement | null = null;
  private compositeCtx: CanvasRenderingContext2D | null = null;
  private previewLayerCanvas: HTMLCanvasElement | null = null;
  private previewLayerCtx: CanvasRenderingContext2D | null = null;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getWidth(): number {
    return this.width;
  }

  getHeight(): number {
    return this.height;
  }

  hasAllocatedCompositeCanvas(): boolean {
    return this.compositeCanvas !== null;
  }

  hasAllocatedPreviewCanvas(): boolean {
    return this.previewLayerCanvas !== null;
  }

  private ensureCompositeCanvas(): {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } {
    if (this.compositeCanvas && this.compositeCtx) {
      return { canvas: this.compositeCanvas, ctx: this.compositeCtx };
    }
    const canvas = document.createElement('canvas');
    canvas.width = this.width;
    canvas.height = this.height;
    const ctx = canvas.getContext('2d', {
      alpha: true,
      willReadFrequently: true,
    });
    if (!ctx) throw new Error('Failed to create composite canvas context');
    this.compositeCanvas = canvas;
    this.compositeCtx = ctx;
    return { canvas, ctx };
  }

  private ensurePreviewLayerCanvas(): {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
  } {
    if (this.previewLayerCanvas && this.previewLayerCtx) {
      return { canvas: this.previewLayerCanvas, ctx: this.previewLayerCtx };
    }
    // Scratch canvas for compositing active layer + stroke preview as a group
    // This ensures layer opacity affects preview consistently (WYSIWYG).
    const canvas = document.createElement('canvas');
    canvas.width = this.width;
    canvas.height = this.height;
    const ctx = canvas.getContext('2d', {
      alpha: true,
      willReadFrequently: true,
    });
    if (!ctx) throw new Error('Failed to create preview layer canvas context');
    this.previewLayerCanvas = canvas;
    this.previewLayerCtx = ctx;
    return { canvas, ctx };
  }

  private composeLayerWithPreview(
    layerCanvas: HTMLCanvasElement,
    previewCanvas: HTMLCanvasElement,
    previewOpacity: number,
    compositeMode: StrokeCompositeMode,
    region?: CompositeRegion | null
  ): HTMLCanvasElement {
    const opacity = Math.max(0, Math.min(1, previewOpacity));
    const previewCompositeOp: GlobalCompositeOperation =
      compositeMode === 'erase' ? 'destination-out' : 'source-over';
    const { canvas: previewLayerCanvas, ctx } = this.ensurePreviewLayerCanvas();
    const normalizedRegion = normalizeCompositeRegion(region ?? undefined, this.width, this.height);

    if (typeof compositeMode === 'object') {
      // The CPU stroke preview already carries the selection in its alpha.
      const { x, y, width, height } = normalizedRegion ?? {
        x: 0,
        y: 0,
        width: this.width,
        height: this.height,
      };
      const base = layerCanvas.getContext('2d')!.getImageData(x, y, width, height);
      const mask = previewCanvas.getContext('2d')!.getImageData(x, y, width, height).data;
      const data = base.data;
      for (let i = 0; i < data.length; i += 4) {
        if (!mask[i + 3] || !data[i + 3]) continue;
        const pixel = tonePixel(
          data[i]!,
          data[i + 1]!,
          data[i + 2]!,
          data[i + 3]! / 255,
          (opacity * mask[i + 3]!) / 255,
          compositeMode
        );
        data[i] = Math.round(pixel.r);
        data[i + 1] = Math.round(pixel.g);
        data[i + 2] = Math.round(pixel.b);
      }
      ctx.putImageData(base, x, y);
      return previewLayerCanvas;
    }

    if (!normalizedRegion) {
      // Copy layer content including transparent pixels
      ctx.save();
      ctx.globalCompositeOperation = 'copy';
      ctx.globalAlpha = 1;
      ctx.drawImage(layerCanvas, 0, 0);

      if (opacity > 0) {
        ctx.globalCompositeOperation = previewCompositeOp;
        ctx.globalAlpha = opacity;
        ctx.drawImage(previewCanvas, 0, 0);
      }

      ctx.restore();
      return previewLayerCanvas;
    }

    const { x, y, width, height } = normalizedRegion;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.clearRect(x, y, width, height);
    ctx.drawImage(layerCanvas, x, y, width, height, x, y, width, height);

    if (opacity > 0) {
      ctx.globalCompositeOperation = previewCompositeOp;
      ctx.globalAlpha = opacity;
      ctx.drawImage(previewCanvas, x, y, width, height, x, y, width, height);
    }

    ctx.restore();
    return previewLayerCanvas;
  }

  /**
   * Create a new layer (2D backing canvas is lazily allocated on first CPU access).
   */
  createLayer(
    id: string,
    options: {
      visible?: boolean;
      opacity?: number;
      blendMode?: BlendMode;
      fillColor?: string;
      isBackground?: boolean;
    } = {}
  ): LayerCanvas {
    const layer = new LazyLayerCanvas({
      id,
      width: this.width,
      height: this.height,
      visible: options.visible ?? true,
      opacity: options.opacity ?? 100,
      blendMode: options.blendMode ?? 'normal',
      isBackground: options.isBackground ?? false,
      fillColor: options.fillColor,
    });

    this.layers.set(id, layer);

    // Add to order if not already present
    if (!this.layerOrder.includes(id)) {
      this.layerOrder.push(id);
    }

    return layer;
  }

  /**
   * Get a layer by ID
   */
  getLayer(id: string): LayerCanvas | undefined {
    return this.layers.get(id);
  }

  /**
   * Remove a layer
   */
  removeLayer(id: string): void {
    this.layers.delete(id);
    this.layerOrder = this.layerOrder.filter((layerId) => layerId !== id);
  }

  /**
   * Update layer order
   */
  setLayerOrder(order: string[]): void {
    this.layerOrder = order;
  }

  /**
   * Update layer properties
   */
  updateLayer(
    id: string,
    props: { visible?: boolean; opacity?: number; blendMode?: BlendMode; isBackground?: boolean }
  ): void {
    const layer = this.layers.get(id);
    if (!layer) return;

    if (props.visible !== undefined) layer.visible = props.visible;
    if (props.opacity !== undefined) layer.opacity = props.opacity;
    if (props.blendMode !== undefined) layer.blendMode = props.blendMode;
    if (props.isBackground !== undefined) layer.isBackground = props.isBackground;
  }

  /**
   * Composite all visible layers to the output canvas.
   * Optionally composites a stroke preview into the active layer (display-only),
   * so that layer opacity/blend mode is applied consistently (WYSIWYG).
   */
  composite(
    preview?: {
      activeLayerId: string;
      canvas: HTMLCanvasElement;
      opacity: number;
      compositeMode?: StrokeCompositeMode;
    },
    region?: CompositeRegion,
    movePreview?: LayerMovePreview
  ): HTMLCanvasElement {
    const { canvas: compositeCanvas, ctx: compositeCtx } = this.ensureCompositeCanvas();
    const normalizedRegion = normalizeCompositeRegion(region, this.width, this.height);

    if (normalizedRegion) {
      compositeCtx.clearRect(
        normalizedRegion.x,
        normalizedRegion.y,
        normalizedRegion.width,
        normalizedRegion.height
      );
    } else {
      compositeCtx.clearRect(0, 0, this.width, this.height);
    }

    // Draw layers in order (bottom to top)
    for (const id of this.layerOrder) {
      const layer = this.layers.get(id);
      if (!layer || !layer.visible) continue;

      const isMovePreviewTarget = Boolean(movePreview && id === movePreview.activeLayerId);
      const isStrokePreviewTarget = Boolean(
        preview && id === preview.activeLayerId && preview.opacity > 0
      );

      if (!isMovePreviewTarget && !isStrokePreviewTarget && !layer.hasAllocatedCanvas()) {
        const pendingFill = layer.getPendingFillColor();
        if (!pendingFill) {
          // Untouched transparent layer contributes zero pixels; skip without allocating a 2D canvas.
          continue;
        }
        if (layer.blendMode === 'normal') {
          compositeCtx.save();
          compositeCtx.globalAlpha = layer.opacity / 100;
          compositeCtx.globalCompositeOperation = 'source-over';
          compositeCtx.fillStyle = pendingFill;
          if (normalizedRegion) {
            compositeCtx.fillRect(
              normalizedRegion.x,
              normalizedRegion.y,
              normalizedRegion.width,
              normalizedRegion.height
            );
          } else {
            compositeCtx.fillRect(0, 0, this.width, this.height);
          }
          compositeCtx.restore();
          continue;
        }
      }

      let sourceCanvas = isMovePreviewTarget ? movePreview!.canvas : layer.canvas;
      if (isStrokePreviewTarget && preview) {
        sourceCanvas = this.composeLayerWithPreview(
          sourceCanvas,
          preview.canvas,
          preview.opacity,
          preview.compositeMode ?? 'paint',
          normalizedRegion
        );
      }
      const layerOpacity = layer.opacity / 100;

      if (layer.blendMode !== 'normal') {
        compositeLayerWithBlend({
          dstCtx: compositeCtx,
          sourceCanvas,
          width: this.width,
          height: this.height,
          layerOpacity,
          blendMode: layer.blendMode,
          region: normalizedRegion,
        });
        continue;
      }

      // normal fast path: preserve direct Canvas2D drawImage compositing
      compositeCtx.save();
      compositeCtx.globalAlpha = layerOpacity;
      compositeCtx.globalCompositeOperation = 'source-over';
      if (normalizedRegion) {
        compositeCtx.drawImage(
          sourceCanvas,
          normalizedRegion.x,
          normalizedRegion.y,
          normalizedRegion.width,
          normalizedRegion.height,
          normalizedRegion.x,
          normalizedRegion.y,
          normalizedRegion.width,
          normalizedRegion.height
        );
      } else {
        compositeCtx.drawImage(sourceCanvas, 0, 0);
      }
      compositeCtx.restore();
    }

    return compositeCanvas;
  }

  /**
   * Get the composite canvas (materializes on demand).
   */
  getCompositeCanvas(): HTMLCanvasElement {
    return this.ensureCompositeCanvas().canvas;
  }

  /**
   * Resize all layers without materializing unallocated 2D canvases.
   */
  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;

    if (this.compositeCanvas) {
      this.compositeCanvas.width = width;
      this.compositeCanvas.height = height;
    }

    if (this.previewLayerCanvas) {
      this.previewLayerCanvas.width = width;
      this.previewLayerCanvas.height = height;
    }

    for (const layer of this.layers.values()) {
      if (!layer.hasAllocatedCanvas()) {
        layer.resizeUnallocatedDimensions(width, height);
        continue;
      }

      // Save current content
      const imageData = layer.ctx.getImageData(
        0,
        0,
        Math.min(layer.canvas.width, width),
        Math.min(layer.canvas.height, height)
      );

      // Resize
      layer.canvas.width = width;
      layer.canvas.height = height;

      // Restore content
      layer.ctx.putImageData(imageData, 0, 0);
      layer.ctx.lineCap = 'round';
      layer.ctx.lineJoin = 'round';
    }
  }

  /**
   * Resize canvas with advanced options (anchor/scale/resample/fill) while keeping
   * untouched blank/uniform layers unallocated whenever possible.
   */
  resizeWithOptions(options: ResizeCanvasOptions): void {
    const newWidth = options.width;
    const newHeight = options.height;
    if (newWidth <= 0 || newHeight <= 0) return;

    const oldWidth = this.width;
    const oldHeight = this.height;

    const deltaX = newWidth - oldWidth;
    const deltaY = newHeight - oldHeight;
    const offset = getAnchorOffset(options.anchor, deltaX, deltaY);

    this.width = newWidth;
    this.height = newHeight;

    if (this.compositeCanvas) {
      this.compositeCanvas.width = newWidth;
      this.compositeCanvas.height = newHeight;
    }

    if (this.previewLayerCanvas) {
      this.previewLayerCanvas.width = newWidth;
      this.previewLayerCanvas.height = newHeight;
    }

    const oldCoversNew =
      offset.x <= 0 &&
      offset.y <= 0 &&
      offset.x + oldWidth >= newWidth &&
      offset.y + oldHeight >= newHeight;

    for (const layer of this.layers.values()) {
      if (!layer.hasAllocatedCanvas()) {
        const pendingFill = layer.getPendingFillColor();
        const needsExtensionFill =
          !options.scaleContent && layer.isBackground && options.extensionColor !== 'transparent';

        if (!pendingFill) {
          if (!needsExtensionFill) {
            layer.resizeUnallocatedDimensions(newWidth, newHeight);
            continue;
          }
          // Unallocated transparent background extended with solid color -> uniform fill.
          layer.resizeUnallocatedDimensions(newWidth, newHeight);
          layer.setPendingFillColor(options.extensionColor);
          continue;
        }

        // Uniform solid pending fill stays uniform when scaled, cropped inside old bounds,
        // or extended with the exact same color.
        if (
          options.scaleContent ||
          oldCoversNew ||
          (needsExtensionFill && options.extensionColor === pendingFill)
        ) {
          layer.resizeUnallocatedDimensions(newWidth, newHeight);
          continue;
        }
      }

      // Backup current content (materializes only if needed for non-uniform crop/extend)
      const tmp = document.createElement('canvas');
      tmp.width = oldWidth;
      tmp.height = oldHeight;
      const tmpCtx = tmp.getContext('2d', { alpha: true });
      if (tmpCtx) {
        tmpCtx.drawImage(layer.canvas, 0, 0);
      }

      // Resize layer canvas (clears content and resets context state)
      layer.canvas.width = newWidth;
      layer.canvas.height = newHeight;

      // Restore essential stroke properties
      layer.ctx.lineCap = 'round';
      layer.ctx.lineJoin = 'round';

      // Fill extension area for background layer (crop/extend mode only)
      if (!options.scaleContent && layer.isBackground && options.extensionColor !== 'transparent') {
        layer.ctx.fillStyle = options.extensionColor;
        layer.ctx.fillRect(0, 0, newWidth, newHeight);
      }

      if (!tmpCtx) continue;

      if (options.scaleContent) {
        configureResample(layer.ctx, options.resampleMode);
        layer.ctx.drawImage(tmp, 0, 0, newWidth, newHeight);
      } else {
        layer.ctx.drawImage(tmp, offset.x, offset.y);
      }
    }
  }

  /**
   * Get ImageData from a layer
   */
  getLayerImageData(id: string, region?: CompositeRegion): ImageData | null {
    const layer = this.layers.get(id);
    if (!layer) return null;
    const { x, y, width, height } = region ?? {
      x: 0,
      y: 0,
      width: this.width,
      height: this.height,
    };
    if (!layer.hasAllocatedCanvas() && !layer.getPendingFillColor()) {
      return new ImageData(width, height);
    }
    return layer.ctx.getImageData(x, y, width, height);
  }

  /**
   * Set ImageData to a layer
   */
  setLayerImageData(id: string, imageData: ImageData, x = 0, y = 0): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    layer.ctx.putImageData(imageData, x, y);
  }

  /**
   * Clear a single layer's content without allocating a 2D canvas if unallocated.
   * For background layers, fill with white instead of making transparent.
   */
  clearLayer(id: string, backgroundFillColor = '#ffffff'): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    if (!layer.hasAllocatedCanvas()) {
      layer.setPendingFillColor(layer.isBackground ? backgroundFillColor : null);
      return;
    }

    layer.ctx.clearRect(0, 0, this.width, this.height);

    // Background layer should be filled with white after clearing
    if (layer.isBackground) {
      layer.ctx.fillStyle = backgroundFillColor;
      layer.ctx.fillRect(0, 0, this.width, this.height);
    }
  }

  /**
   * Clear all layers without allocating compositeCanvas.
   */
  clear(): void {
    this.layers.clear();
    this.layerOrder = [];
    if (this.compositeCtx) {
      this.compositeCtx.clearRect(0, 0, this.width, this.height);
    }
  }

  /**
   * Get all layer IDs in order
   */
  getLayerIds(): string[] {
    return [...this.layerOrder];
  }
}
