import { describe, expect, it } from 'vitest';
import shaderSource from '../shaders/tileSelectionFillComposite.wgsl?raw';

describe('tileSelectionFillComposite shader selection sampling', () => {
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
      'textureLoad(selection_tex, vec2<i32>(i32(global_xy.x), i32(global_xy.y)), 0).r'
    );
  });

  it('uses source-over blending against destination alpha', () => {
    expect(shaderSource).toContain(
      '(uniforms.fill_color.rgb * src_alpha + dst.rgb * dst_alpha * (1.0 - src_alpha)) / out_alpha;'
    );
    expect(shaderSource).not.toContain('src_alpha * (1.0 - dst_alpha)');
  });
});
