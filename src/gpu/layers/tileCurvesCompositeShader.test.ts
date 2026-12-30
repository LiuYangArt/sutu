import { describe, expect, it } from 'vitest';
import shaderSource from '../shaders/tileCurvesComposite.wgsl?raw';

describe('tileCurvesComposite shader selection sampling', () => {
  it('samples bounded selection mask with origin offset and mode fast paths', () => {
    expect(shaderSource).toContain('selection_origin: vec2<u32>,');
    expect(shaderSource).toContain('selection_mode: u32,');
    expect(shaderSource).toContain('let selection_dims = textureDimensions(selection_tex);');
    expect(shaderSource).toContain('if (uniforms.selection_mode == 0u)');
    expect(shaderSource).toContain('if (uniforms.selection_mode == 2u)');
    expect(shaderSource).toContain('let local_x = global_xy.x - uniforms.selection_origin.x;');
    expect(shaderSource).toContain('let local_y = global_xy.y - uniforms.selection_origin.y;');
  });

  it('does not sample selection texture with unclamped global coordinates', () => {
    expect(shaderSource).not.toContain(
      'textureLoad(selection_tex, vec2<i32>(i32(canvas_x), i32(canvas_y)), 0).r'
    );
  });
});
