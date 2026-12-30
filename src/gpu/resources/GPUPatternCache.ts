import { patternManager, type PatternData } from '@/utils/patternManager';

/**
 * GPUPatternCache - Manages GPU pattern textures
 *
 * Responsibilities:
 * 1. Load pattern data from PatternManager
 * 2. Upload to GPU texture
 * 3. Track current pattern ID to minimize re-uploads
 */
export class GPUPatternCache {
  private device: GPUDevice;
  private cachedPattern: PatternData | null = null;
  private active = false;
  private texture: GPUTexture | null = null;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /**
   * Update the cached texture if necessary
   * @param patternId - The pattern ID to load (or null to clear)
   * @returns true if a valid texture is available (newly loaded or existing)
   */
  update(patternId: string | null): boolean {
    // Deactivate on stroke end or a cache miss. Never substitute a previous
    // pattern while loading a new one. Reuse the upload across consecutive strokes.
    const pattern = patternId ? patternManager.getPattern(patternId) : null;
    if (!pattern) {
      this.active = false;
      return false;
    }
    if (this.cachedPattern === pattern && this.texture) {
      this.active = true;
      return true;
    }

    // Destroy old texture:
    // WAITING ON GC instead of explicit destroy to prevent "Destroyed texture" error
    // if the texture is still in flight in a submitted command buffer.
    // if (this.texture) {
    //   this.texture.destroy();
    // }

    // Create new texture
    this.texture = this.device.createTexture({
      label: `Pattern Texture: ${pattern.id}`,
      size: { width: pattern.width, height: pattern.height },
      format: 'rgba8unorm', // Pattern data is RGBA
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });

    // Upload data
    this.device.queue.writeTexture(
      { texture: this.texture },
      pattern.data as unknown as BufferSource,
      { bytesPerRow: pattern.width * 4 },
      { width: pattern.width, height: pattern.height }
    );

    this.cachedPattern = pattern;
    this.active = true;
    return true;
  }

  /**
   * Get the current valid texture
   */
  getTexture(): GPUTexture | null {
    return this.active ? this.texture : null;
  }

  /**
   * Destroy resources
   */
  destroy(): void {
    this.texture?.destroy();
    this.texture = null;
    this.cachedPattern = null;
    this.active = false;
  }
}
