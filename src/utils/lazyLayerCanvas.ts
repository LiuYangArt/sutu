import type { BlendMode } from '@/stores/document';
import type { LayerCanvas } from './layerRenderer';

export interface LazyLayerCanvasInit {
  id: string;
  width: number;
  height: number;
  visible: boolean;
  opacity: number;
  blendMode: BlendMode;
  isBackground: boolean;
  fillColor?: string;
}

/**
 * Layer backing store that defers allocating its full-document 2D HTMLCanvasElement
 * until CPU pixel access (`.canvas` or `.ctx`) is actually needed.
 */
export class LazyLayerCanvas implements LayerCanvas {
  readonly id: string;
  visible: boolean;
  opacity: number;
  blendMode: BlendMode;
  isBackground: boolean;

  private _width: number;
  private _height: number;
  private _canvas: HTMLCanvasElement | null = null;
  private _ctx: CanvasRenderingContext2D | null = null;
  private _pendingFillColor: string | null;

  constructor(init: LazyLayerCanvasInit) {
    this.id = init.id;
    this._width = init.width;
    this._height = init.height;
    this.visible = init.visible;
    this.opacity = init.opacity;
    this.blendMode = init.blendMode;
    this.isBackground = init.isBackground;
    this._pendingFillColor = init.fillColor ?? null;
  }

  hasAllocatedCanvas(): boolean {
    return this._canvas !== null;
  }

  getPendingFillColor(): string | null {
    return this._pendingFillColor;
  }

  setPendingFillColor(color: string | null): void {
    this._pendingFillColor = color;
  }

  resizeUnallocatedDimensions(width: number, height: number): void {
    this._width = width;
    this._height = height;
  }

  private materialize(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
    if (this._canvas && this._ctx) {
      return { canvas: this._canvas, ctx: this._ctx };
    }
    const canvas = document.createElement('canvas');
    canvas.width = this._width;
    canvas.height = this._height;

    const ctx = canvas.getContext('2d', {
      alpha: true,
      desynchronized: true,
      willReadFrequently: true,
    });
    if (!ctx) {
      throw new Error(`Failed to create layer canvas context for ${this.id}`);
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (this._pendingFillColor) {
      ctx.fillStyle = this._pendingFillColor;
      ctx.fillRect(0, 0, this._width, this._height);
      this._pendingFillColor = null;
    }

    this._canvas = canvas;
    this._ctx = ctx;
    return { canvas, ctx };
  }

  get canvas(): HTMLCanvasElement {
    return this.materialize().canvas;
  }

  get ctx(): CanvasRenderingContext2D {
    return this.materialize().ctx;
  }
}
