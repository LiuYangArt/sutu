import { describe, expect, it } from 'vitest';
import shaderSource from '../shaders/computeDualBlend.wgsl?raw';
import textureProjectiveShaderSource from '../shaders/computeTextureBrushSkysphere.wgsl?raw';
import dualMaskProjectiveShaderSource from '../shaders/computeDualMaskSkysphere.wgsl?raw';
import dualTextureProjectiveShaderSource from '../shaders/computeDualTextureMaskSkysphere.wgsl?raw';

describe('computeDualBlend shader contracts', () => {
  it('uses Krita/PS-aligned hard mix and linear height formulas', () => {
    expect(shaderSource).toContain('return clamp(3.0 * p - 2.0 * (1.0 - s), 0.0, 1.0);');
    expect(shaderSource).toContain('let m = 10.0 * p;');
    expect(shaderSource).toContain('return clamp(max((1.0 - s) * m, m - s), 0.0, 1.0);');

    expect(shaderSource).not.toContain('select(0.0, 1.0, p + s >= 1.0);');
    expect(shaderSource).not.toContain('return p * (0.5 + s * 0.5);');
  });

  it('allows alpha lift only for targeted modes', () => {
    expect(shaderSource).toContain('fn dual_mode_allows_alpha_lift(mode: u32) -> bool {');
    expect(shaderSource).toContain('return mode == 2u || mode == 3u || mode == 6u || mode == 7u;');
    expect(shaderSource).toContain('let ratio = blended / primary.a;');
    expect(shaderSource).toContain('let clamped_alpha = primary.a * clamp(ratio, 0.0, 1.0);');
    expect(shaderSource).toContain('let lifted_alpha = blended;');
    expect(shaderSource).toContain('select(clamped_alpha, lifted_alpha, allow_lift)');

    expect(shaderSource).not.toContain('let scale = clamp(blended / primary.a, 0.0, 1.0);');
  });
});

describe('computeTextureBrushSkysphere shader contracts', () => {
  it('projects doc texels to image-plane brush pixels for texture masks', () => {
    expect(textureProjectiveShaderSource).toContain('fn project_doc_to_image_plane');
    expect(textureProjectiveShaderSource).toContain('brush_pixel = projected.surf;');
    expect(textureProjectiveShaderSource).toContain(
      'compute_texture_mask(brush_pixel, dab, brush_tex_dims)'
    );
    expect(textureProjectiveShaderSource).toContain(
      'textureSampleLevel(brush_texture, brush_sampler, uv, lod)'
    );
    expect(textureProjectiveShaderSource).toContain('if (!projected.visible)');
  });
});

describe('dual brush skysphere shader contracts', () => {
  it('projects doc texels before evaluating parametric and texture secondary masks', () => {
    expect(dualMaskProjectiveShaderSource).toContain('fn project_doc_to_image_plane');
    expect(dualMaskProjectiveShaderSource).toContain(
      'compute_ellipse_distance(projected.surf, dab)'
    );
    expect(dualMaskProjectiveShaderSource).toContain('if (!projected.visible)');

    expect(dualTextureProjectiveShaderSource).toContain('fn project_doc_to_image_plane');
    expect(dualTextureProjectiveShaderSource).toContain(
      'compute_texture_mask(projected.surf, dab, brush_tex_dims)'
    );
    expect(dualTextureProjectiveShaderSource).toContain(
      'textureSampleLevel(brush_texture, brush_sampler, uv, lod)'
    );
    expect(dualTextureProjectiveShaderSource).toContain('if (!projected.visible)');
  });
});
