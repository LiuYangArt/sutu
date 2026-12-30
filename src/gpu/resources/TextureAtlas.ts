/**
 * TextureAtlas - GPU texture management for brush textures
 *
 * Manages brush textures on the GPU for texture-based brush rendering.
 * Each texture is stored as a separate GPUTexture (simple approach first,
 * can optimize to texture array later if needed).
 *
 * Key responsibilities:
 * - Upload brush textures to GPU
 * - Cache textures to avoid redundant uploads
 * - Provide texture views for shader binding
 */

import type { BrushTexture } from '@/stores/tool';
import { loadBrushTexture } from '@/utils/brushLoader';
import { decodeBase64ToImageData, decodeBase64ToImageDataSync } from '@/utils/imageUtils';
import { hasProjectProtocolTransport } from '@/utils/projectProtocolUrl';
import { deferGpuResourceDestroy } from '../utils/deferGpuResourceDestroy';
import { computeMipLevelCount, generateTextureMipmaps } from './brushMipmapGenerator';

export interface GPUBrushTexture {
  texture: GPUTexture;
  view: GPUTextureView;
  width: number;
  height: number;
  sampler: GPUSampler;
  mipLevelCount?: number;
}

export class TextureAtlas {
  private device: GPUDevice;
  private textureCache: Map<string, GPUBrushTexture> = new Map();
  private currentTextureId: string | null = null;
  private currentTexture: GPUBrushTexture | null = null;
  private failedTextureIds: Set<string> = new Set();

  // Default sampler for texture brushes (linear filtering for smooth scaling)
  private defaultSampler: GPUSampler;

  constructor(device: GPUDevice) {
    this.device = device;

    // Create default sampler with trilinear mipmap filtering
    this.defaultSampler = device.createSampler({
      label: 'Brush Texture Sampler',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
  }

  private activateTexture(textureId: string, texture: GPUBrushTexture): void {
    this.currentTextureId = textureId;
    this.currentTexture = texture;
    this.failedTextureIds.delete(textureId);
  }

  private cacheAndActivateTexture(textureId: string, texture: GPUBrushTexture): void {
    this.textureCache.set(textureId, texture);
    this.activateTexture(textureId, texture);
  }

  private shouldSkipStartupFailureLog(texture: BrushTexture): boolean {
    return !hasProjectProtocolTransport() && !texture.data;
  }

  private logTextureLoadFailureOnce(textureId: string): void {
    if (this.failedTextureIds.has(textureId)) {
      return;
    }
    this.failedTextureIds.add(textureId);
    console.error(`[TextureAtlas] Failed to load texture: ${textureId}`);
  }

  /**
   * Set the current brush texture
   * Uploads to GPU if not already cached
   *
   * @returns true if texture is ready, false if async loading needed
   */
  async setTexture(texture: BrushTexture): Promise<boolean> {
    const textureId = texture.id;

    // Check if already current
    if (textureId === this.currentTextureId && this.currentTexture) {
      return true;
    }

    // Check cache
    const cached = this.textureCache.get(textureId);
    if (cached) {
      this.activateTexture(textureId, cached);
      return true;
    }

    // Need to upload - first ensure ImageData is available
    let imageData: ImageData | null | undefined = texture.imageData;
    if (!imageData) {
      // Try to load via protocol first (new optimized path)
      imageData = await loadBrushTexture(textureId, texture.width, texture.height);

      // Fallback to Base64 if protocol fails and data is available
      if (!imageData && texture.data) {
        imageData = await decodeBase64ToImageData(texture.data, texture.width, texture.height);
      }

      if (!imageData) {
        // During startup the project protocol transport may not be ready yet.
        // This is a transient state and should not spam error logs.
        if (this.shouldSkipStartupFailureLog(texture)) {
          return false;
        }
        this.logTextureLoadFailureOnce(textureId);
        return false;
      }

      texture.imageData = imageData; // Cache in the texture object
    }

    // Upload to GPU
    const gpuTexture = this.uploadTexture(imageData, texture.width, texture.height, textureId);

    // Cache and set as current
    this.cacheAndActivateTexture(textureId, gpuTexture);

    return true;
  }

  /**
   * Synchronous texture set - returns false if texture not ready
   */
  setTextureSync(texture: BrushTexture): boolean {
    const textureId = texture.id;

    // Check if already current
    if (textureId === this.currentTextureId && this.currentTexture) {
      return true;
    }

    // Check cache
    const cached = this.textureCache.get(textureId);
    if (cached) {
      this.activateTexture(textureId, cached);
      return true;
    }

    // Check if ImageData is already decoded
    if (texture.imageData) {
      const gpuTexture = this.uploadTexture(
        texture.imageData,
        texture.width,
        texture.height,
        textureId
      );
      this.cacheAndActivateTexture(textureId, gpuTexture);
      return true;
    }

    if (texture.data) {
      const imageData = decodeBase64ToImageDataSync(texture.data, texture.width, texture.height);
      if (imageData) {
        texture.imageData = imageData;
        const gpuTexture = this.uploadTexture(imageData, texture.width, texture.height, textureId);
        this.cacheAndActivateTexture(textureId, gpuTexture);
        return true;
      }
    }

    // Need async loading - trigger it in background
    this.setTexture(texture).catch((err) => {
      console.error(`[TextureAtlas] Background texture load failed:`, err);
    });

    return false;
  }

  /**
   * Get the current texture for shader binding
   */
  getCurrentTexture(): GPUBrushTexture | null {
    return this.currentTexture;
  }

  /**
   * Check if a texture is loaded and ready
   */
  hasTexture(): boolean {
    return this.currentTexture !== null;
  }

  /**
   * Upload ImageData to GPU texture
   */
  private uploadTexture(
    imageData: ImageData,
    width: number,
    height: number,
    textureId: string
  ): GPUBrushTexture {
    const mipLevelCount = computeMipLevelCount(width, height);

    // Create GPU texture with full mip chain and unique label for BindGroup cache key
    const texture = this.device.createTexture({
      label: `Brush Texture ${textureId}`,
      size: [width, height],
      mipLevelCount,
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });

    // Upload mip level 0
    this.device.queue.writeTexture(
      { texture, mipLevel: 0 },
      imageData.data,
      { bytesPerRow: width * 4 },
      [width, height]
    );

    // Build energy-conserving mipmap chain (handles odd / NPOT ABR dimensions)
    if (mipLevelCount > 1) {
      generateTextureMipmaps(this.device, texture, width, height, mipLevelCount);
    }

    return {
      texture,
      view: texture.createView({ baseMipLevel: 0, mipLevelCount }),
      width,
      height,
      sampler: this.defaultSampler,
      mipLevelCount,
    };
  }

  /**
   * Clear a specific texture from cache
   */
  clearTexture(texture: BrushTexture): void {
    const textureId = texture.id;
    const cached = this.textureCache.get(textureId);
    if (cached) {
      deferGpuResourceDestroy(this.device, cached.texture);
      this.textureCache.delete(textureId);

      if (this.currentTextureId === textureId) {
        this.currentTextureId = null;
        this.currentTexture = null;
      }
    }
    this.failedTextureIds.delete(textureId);
  }

  /**
   * Clear all cached textures
   */
  clear(): void {
    for (const gpuTexture of this.textureCache.values()) {
      deferGpuResourceDestroy(this.device, gpuTexture.texture);
    }
    this.textureCache.clear();
    this.currentTextureId = null;
    this.currentTexture = null;
    this.failedTextureIds.clear();
  }

  /**
   * Release all GPU resources
   */
  destroy(): void {
    this.clear();
  }
}
