import { deferGpuResourceDestroy } from '@/gpu/utils/deferGpuResourceDestroy';
import type { Rect } from '@/utils/strokeBuffer';
import type { BoundingBox } from '@/gpu/types';
import { encodeScissorClearTexelRect, resolveClampedScissorRect } from './scissorClearQuad';

/**
 * PingPongBuffer - Double buffering for WebGPU stroke accumulation
 *
 * WebGPU prohibits reading and writing to the same texture in a single render pass.
 * This class manages two textures that swap roles:
 * - Source: Read from (previous frame state)
 * - Dest: Write to (current frame output)
 *
 * After each batch, the roles are swapped.
 */

export class PingPongBuffer {
  private textureA: GPUTexture;
  private textureB: GPUTexture;
  private viewA: GPUTextureView;
  private viewB: GPUTextureView;
  private currentSource: GPUTexture;
  private currentDest: GPUTexture;
  private currentSourceView: GPUTextureView;
  private currentDestView: GPUTextureView;
  private device: GPUDevice;

  // Display texture for wet edge post-processing (lazy initialized to save VRAM)
  // This texture is separate from ping-pong to avoid idempotency issues
  private displayTexture: GPUTexture | null = null;
  private cachedDisplayView: GPUTextureView | null = null;

  readonly format: GPUTextureFormat = 'rgba16float';
  private _width: number; // Logical width (canvas size)
  private _height: number; // Logical height (canvas size)
  private _renderScale: number = 1.0; // Render scale (1.0 = full res)
  private _textureWidth: number; // Active effective texel width for current renderScale
  private _textureHeight: number; // Active effective texel height for current renderScale
  private _capacityWidth: number; // Allocated physical GPUTexture width
  private _capacityHeight: number; // Allocated physical GPUTexture height

  constructor(device: GPUDevice, width: number, height: number, renderScale: number = 1.0) {
    this.device = device;
    this._width = width;
    this._height = height;
    this._renderScale = renderScale;
    this._textureWidth = Math.max(1, Math.floor(width * renderScale));
    this._textureHeight = Math.max(1, Math.floor(height * renderScale));
    // Allocate full logical capacity upfront so renderScale switches (e.g. 1.0 <-> 0.5)
    // reuse physical textures with zero destroy/createTexture stalls.
    this._capacityWidth = Math.max(1, Math.floor(width), this._textureWidth);
    this._capacityHeight = Math.max(1, Math.floor(height), this._textureHeight);

    // Create textures with unique labels (critical for BindGroup caching)
    this.textureA = device.createTexture(
      this.createTextureDescriptor(this._capacityWidth, this._capacityHeight, 'A')
    );
    this.textureB = device.createTexture(
      this.createTextureDescriptor(this._capacityWidth, this._capacityHeight, 'B')
    );
    this.viewA = this.textureA.createView();
    this.viewB = this.textureB.createView();
    this.currentSource = this.textureA;
    this.currentDest = this.textureB;
    this.currentSourceView = this.viewA;
    this.currentDestView = this.viewB;
  }

  private createTextureDescriptor(
    width: number,
    height: number,
    labelSuffix: string = ''
  ): GPUTextureDescriptor {
    return {
      label: `PingPong Texture ${labelSuffix}`.trim(),
      size: [width, height],
      format: this.format,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING | // Required for compute shader write
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST,
    };
  }

  /**
   * Get the current read source texture
   */
  get source(): GPUTexture {
    return this.currentSource;
  }

  /**
   * Get the current write destination texture
   */
  get dest(): GPUTexture {
    return this.currentDest;
  }

  get sourceView(): GPUTextureView {
    return this.currentSourceView;
  }

  get destView(): GPUTextureView {
    return this.currentDestView;
  }

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  /** Active effective texture width (may be smaller than capacityWidth when scaled) */
  get textureWidth(): number {
    return this._textureWidth;
  }

  /** Active effective texture height (may be smaller than capacityHeight when scaled) */
  get textureHeight(): number {
    return this._textureHeight;
  }

  /** Allocated physical GPUTexture width */
  get capacityWidth(): number {
    return this._capacityWidth;
  }

  /** Allocated physical GPUTexture height */
  get capacityHeight(): number {
    return this._capacityHeight;
  }

  /** Current render scale (0.5-1.0) */
  get renderScale(): number {
    return this._renderScale;
  }

  /**
   * Get or create the display texture for wet edge post-processing.
   * Lazy initialization to save ~32MB VRAM for 4K canvas when wet edge is not used.
   * Allocated at full physical capacity so renderScale switches never recreate it.
   */
  ensureDisplayTexture(): GPUTexture {
    if (!this.displayTexture) {
      this.displayTexture = this.device.createTexture({
        label: 'Wet Edge Display Texture',
        size: [this._capacityWidth, this._capacityHeight],
        format: this.format,
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.STORAGE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.COPY_SRC,
      });
      this.cachedDisplayView = this.displayTexture.createView();
    }
    return this.displayTexture;
  }

  /**
   * Get display texture for wet edge output (lazy initialized)
   */
  get display(): GPUTexture {
    return this.ensureDisplayTexture();
  }

  get displayView(): GPUTextureView {
    this.ensureDisplayTexture();
    return this.cachedDisplayView!;
  }

  /**
   * Swap source and destination roles
   * Call this after each render pass
   */
  swap(): void {
    [this.currentSource, this.currentDest] = [this.currentDest, this.currentSource];
    [this.currentSourceView, this.currentDestView] = [this.currentDestView, this.currentSourceView];
  }

  /**
   * Copy a rectangular region from source to destination
   * Used for incremental updates during per-dab rendering
   */
  copyRect(encoder: GPUCommandEncoder, x: number, y: number, width: number, height: number): void {
    if (width <= 0 || height <= 0) return;

    // Scale coordinates to texture space
    const scale = this._renderScale;
    const scaledX = Math.floor(x * scale);
    const scaledY = Math.floor(y * scale);
    const scaledW = Math.ceil(width * scale);
    const scaledH = Math.ceil(height * scale);

    // Clamp to texture bounds
    const clampedX = Math.max(0, Math.min(scaledX, this._textureWidth));
    const clampedY = Math.max(0, Math.min(scaledY, this._textureHeight));
    const clampedW = Math.min(scaledW, this._textureWidth - clampedX);
    const clampedH = Math.min(scaledH, this._textureHeight - clampedY);

    if (clampedW <= 0 || clampedH <= 0) return;

    encoder.copyTextureToTexture(
      { texture: this.currentSource, origin: { x: clampedX, y: clampedY } },
      { texture: this.currentDest, origin: { x: clampedX, y: clampedY } },
      [clampedW, clampedH]
    );
  }

  /**
   * Copy a texel-space batch rectangle from scratch dest back to authoritative source.
   * Avoids full-stroke dirtyRect copies and ping-pong swaps.
   */
  copyDestToSourceTexelRect(encoder: GPUCommandEncoder, bbox: BoundingBox): number {
    if (bbox.width <= 0 || bbox.height <= 0) return 0;

    const clampedX = Math.max(0, Math.min(Math.floor(bbox.x), this._textureWidth));
    const clampedY = Math.max(0, Math.min(Math.floor(bbox.y), this._textureHeight));
    const clampedRight = Math.max(
      clampedX,
      Math.min(Math.ceil(bbox.x + bbox.width), this._textureWidth)
    );
    const clampedBottom = Math.max(
      clampedY,
      Math.min(Math.ceil(bbox.y + bbox.height), this._textureHeight)
    );
    const clampedW = clampedRight - clampedX;
    const clampedH = clampedBottom - clampedY;
    if (clampedW <= 0 || clampedH <= 0) return 0;

    encoder.copyTextureToTexture(
      { texture: this.currentDest, origin: { x: clampedX, y: clampedY } },
      { texture: this.currentSource, origin: { x: clampedX, y: clampedY } },
      [clampedW, clampedH]
    );
    return clampedW * clampedH;
  }

  /**
   * Copy source texture to destination (full frame)
   * This preserves the previous frame state in areas not covered by new dabs
   */
  copySourceToDest(encoder: GPUCommandEncoder): void {
    encoder.copyTextureToTexture({ texture: this.currentSource }, { texture: this.currentDest }, [
      this._textureWidth,
      this._textureHeight,
    ]);
  }

  /**
   * Locally clear a logical rectangle across clear targets using loadOp:'load' + scissor quad.
   * Never uses loadOp:'clear', which ignores scissor rects per WebGPU spec.
   */
  clearRect(
    encoder: GPUCommandEncoder,
    rect: Rect,
    options?: { padTexels?: number; targets?: readonly GPUTexture[] }
  ): boolean {
    const scissorRect = resolveClampedScissorRect({
      rect,
      renderScale: this._renderScale,
      textureWidth: this._textureWidth,
      textureHeight: this._textureHeight,
      padTexels: options?.padTexels ?? 0,
    });
    if (!scissorRect) return false;

    const targets = options?.targets ?? this.getClearTargets();
    for (const texture of targets) {
      encodeScissorClearTexelRect({
        device: this.device,
        encoder,
        texture,
        format: this.format,
        rect: scissorRect,
      });
    }
    return true;
  }

  /**
   * Clear both buffers to transparent
   */
  clear(device: GPUDevice): void {
    const encoder = device.createCommandEncoder();

    const clearView = (view: GPUTextureView) => {
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.end();
    };

    const viewsToClear: GPUTextureView[] = [this.viewA, this.viewB];
    if (this.cachedDisplayView) {
      viewsToClear.push(this.cachedDisplayView);
    }
    for (const view of viewsToClear) {
      clearView(view);
    }

    device.queue.submit([encoder.finish()]);
  }

  getClearTargets(): readonly GPUTexture[] {
    return this.displayTexture
      ? [this.textureA, this.textureB, this.displayTexture]
      : [this.textureA, this.textureB];
  }

  /**
   * Resize the buffers or switch active logical renderScale.
   * Reuses existing physical GPUTextures with zero reallocation when the document
   * dimensions are unchanged and the requested scale fits within allocated capacity.
   *
   * @returns true if physical GPU textures were recreated, false if reused in-place.
   */
  resize(width: number, height: number, renderScale?: number): boolean {
    const newScale = renderScale ?? this._renderScale;
    const newTextureW = Math.max(1, Math.floor(width * newScale));
    const newTextureH = Math.max(1, Math.floor(height * newScale));
    const docSizeChanged = width !== this._width || height !== this._height;

    if (
      !docSizeChanged &&
      newScale === this._renderScale &&
      newTextureW === this._textureWidth &&
      newTextureH === this._textureHeight
    ) {
      return false;
    }

    // In-place renderScale transition: keep physical textures allocated and update
    // only the active effective sub-region dimensions (zero createTexture / destroy).
    if (
      !docSizeChanged &&
      newTextureW <= this._capacityWidth &&
      newTextureH <= this._capacityHeight
    ) {
      this._renderScale = newScale;
      this._textureWidth = newTextureW;
      this._textureHeight = newTextureH;
      return false;
    }

    const newCapacityW = Math.max(1, Math.floor(width), newTextureW);
    const newCapacityH = Math.max(1, Math.floor(height), newTextureH);

    const previousTextureA = this.textureA;
    const previousTextureB = this.textureB;
    const previousDisplayTexture = this.displayTexture;

    this.displayTexture = null;
    this.cachedDisplayView = null;

    this.textureA = this.device.createTexture(
      this.createTextureDescriptor(newCapacityW, newCapacityH, 'A')
    );
    this.textureB = this.device.createTexture(
      this.createTextureDescriptor(newCapacityW, newCapacityH, 'B')
    );
    this.viewA = this.textureA.createView();
    this.viewB = this.textureB.createView();
    this.currentSource = this.textureA;
    this.currentDest = this.textureB;
    this.currentSourceView = this.viewA;
    this.currentDestView = this.viewB;

    this._width = width;
    this._height = height;
    this._renderScale = newScale;
    this._textureWidth = newTextureW;
    this._textureHeight = newTextureH;
    this._capacityWidth = newCapacityW;
    this._capacityHeight = newCapacityH;

    deferGpuResourceDestroy(
      this.device,
      previousTextureA,
      previousTextureB,
      previousDisplayTexture
    );
    return true;
  }

  /**
   * Change render scale without reallocating physical textures when within capacity.
   * @returns true if physical GPU textures were recreated, false if reused in-place.
   */
  setRenderScale(scale: number): boolean {
    return this.resize(this._width, this._height, scale);
  }

  /**
   * Release GPU resources
   */
  destroy(): void {
    const previousTextureA = this.textureA;
    const previousTextureB = this.textureB;
    const previousDisplayTexture = this.displayTexture;
    this.displayTexture = null;
    this.cachedDisplayView = null;
    deferGpuResourceDestroy(
      this.device,
      previousTextureA,
      previousTextureB,
      previousDisplayTexture
    );
  }
}
