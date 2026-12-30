import { describe, expect, it } from 'vitest';
import shaderSource from '../shaders/tileTransformComposite.wgsl?raw';

describe('tileTransformComposite shader selection sampling', () => {
  it('uses WGSL struct field comma separators', () => {
    expect(shaderSource).toContain('tile_origin: vec2<u32>,');
    expect(shaderSource).toContain('@builtin(position) position: vec4<f32>,');
    expect(shaderSource).not.toContain('tile_origin: vec2<u32>;');
  });

  it('rejects selection coordinates outside bounded selection rect and supports mode fast paths', () => {
    expect(shaderSource).toContain('selection_origin: vec2<u32>,');
    expect(shaderSource).toContain('selection_mode: u32,');
    expect(shaderSource).toContain('let selection_dims = textureDimensions(selection_tex);');
    expect(shaderSource).toContain('if (uniforms.selection_mode == 0u)');
    expect(shaderSource).toContain('if (uniforms.selection_mode == 2u)');
    expect(shaderSource).toContain('local_xy.x < 0.0 ||');
    expect(shaderSource).toContain('local_xy.x >= f32(sel_w) ||');
    expect(shaderSource).toContain('min(i32(floor(local_xy.x)), i32(selection_dims.x) - 1)');
  });

  it('does not sample selection texture with unclamped global coordinates', () => {
    expect(shaderSource).not.toContain(
      'textureLoad(selection_tex, vec2<i32>(i32(global_xy.x), i32(global_xy.y)), 0).r'
    );
  });

  it('contains preview/commit quality branches', () => {
    expect(shaderSource).toContain('fn sample_preview');
    expect(shaderSource).toContain('fn sample_commit');
    expect(shaderSource).toContain('uniforms.quality == 1u');
  });

  it('uses premultiplied bilinear sampling to avoid dark fringe', () => {
    expect(shaderSource).toContain('fn sample_bilinear_premul');
    expect(shaderSource).toContain('let p00 = c00.rgb * c00.a;');
    expect(shaderSource).toContain('return vec4<f32>(premul, alpha);');
    expect(shaderSource).toContain('fn source_over_premul');
    expect(shaderSource).toContain('let out_premul =');
  });

  it('clips sampling to the active transform cell quad', () => {
    expect(shaderSource).toContain('cell_quad_row0: vec4<f32>,');
    expect(shaderSource).toContain('cell_quad_row1: vec4<f32>,');
    expect(shaderSource).toContain('cell_clip: u32,');
    expect(shaderSource).toContain('fn within_cell_quad');
    expect(shaderSource).toContain(
      'return point_in_triangle(canvas_xy, q0, q1, q3) || point_in_triangle(canvas_xy, q1, q2, q3);'
    );
    expect(shaderSource).not.toContain(
      'return point_in_triangle(canvas_xy, q0, q1, q2) || point_in_triangle(canvas_xy, q0, q2, q3);'
    );
    expect(shaderSource).toContain('return base;');
  });

  it('aligns source bounds handling with edge padding and clamped sampling', () => {
    expect(shaderSource).toContain('source_edge_padding_px: f32,');
    expect(shaderSource).toContain('sampling_flags: u32,');
    expect(shaderSource).toContain('const CLAMP_SOURCE_SAMPLING_FLAG = 1u;');
    expect(shaderSource).toContain('let src_bounds_max = max(src_bounds_min');
    expect(shaderSource).toContain(
      'let source_edge_padding = max(0.0, uniforms.source_edge_padding_px);'
    );
    expect(shaderSource).toContain('src_xy.x < src_bounds_min.x - source_edge_padding');
    expect(shaderSource).toContain('if (has_sampling_flag(CLAMP_SOURCE_SAMPLING_FLAG)) {');
    expect(shaderSource).toContain('sample_preview(sampled_src_xy)');
    expect(shaderSource).toContain('sample_commit(sampled_src_xy)');
  });

  it('bypasses selection texture sampling for local selected-content sources', () => {
    expect(shaderSource).toContain('const USE_SELECTION_MASK_FLAG = 16u;');
    expect(shaderSource).toContain('fn resolve_source_selection_alpha');
    expect(shaderSource).toContain('if (!has_sampling_flag(USE_SELECTION_MASK_FLAG)) {');
    expect(shaderSource).toContain('return 1.0;');
    expect(shaderSource).toContain(
      'let selection_alpha = resolve_source_selection_alpha(canvas_xy, src_xy);'
    );
    expect(shaderSource.indexOf('if (!has_sampling_flag(USE_SELECTION_MASK_FLAG))')).toBeLessThan(
      shaderSource.indexOf('sample_selection_alpha(src_xy)')
    );
  });
  it('uses integer canvas pixel coordinates to keep GPU/CPU transform sampling parity', () => {
    expect(shaderSource).toContain(
      'let canvas_xy = vec2<f32>(f32(global_xy.x), f32(global_xy.y));'
    );
    expect(shaderSource).toContain(
      'if (!within_cell_quad(canvas_xy) || has_sampling_flag(SKIP_DESTINATION_PASTE_FLAG)) {'
    );
    expect(shaderSource).toContain('let src_xy = project_to_source(canvas_xy);');
    expect(shaderSource).not.toContain('let canvas_xy_center = vec2<f32>(');
  });
});
