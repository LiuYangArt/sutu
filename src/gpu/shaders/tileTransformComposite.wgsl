struct TransformUniforms {
  tile_origin: vec2<u32>,
  canvas_size: vec2<u32>,
  dst_to_src_row0: vec4<f32>,
  dst_to_src_row1: vec4<f32>,
  dst_to_src_row2: vec4<f32>,
  source_bounds: vec4<f32>,
  cell_quad_row0: vec4<f32>,
  cell_quad_row1: vec4<f32>,
  quality: u32,
  cell_clip: u32,
  source_edge_padding_px: f32,
  sampling_flags: u32,
  selection_origin: vec2<u32>,
  selection_mode: u32,
  selection_extent_packed: u32,
};

const CELL_CLIP_EPSILON = 1e-3;
const CLAMP_SOURCE_SAMPLING_FLAG = 1u;
const MOVE_SOURCE_SELECTION_AND_HOLE_FLAG = 2u;
const SAMPLE_SELECTION_MASK_AT_SOURCE_FLAG = 4u;
const SKIP_DESTINATION_PASTE_FLAG = 8u;
const USE_SELECTION_MASK_FLAG = 16u;

@group(0) @binding(0) var<uniform> uniforms: TransformUniforms;
@group(0) @binding(1) var base_tex: texture_2d<f32>;
@group(0) @binding(2) var source_tex: texture_2d<f32>;
@group(0) @binding(3) var selection_tex: texture_2d<f32>;

struct VsOut {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VsOut {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -3.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(3.0, 1.0)
  );
  var out: VsOut;
  out.position = vec4<f32>(positions[vertex_index], 0.0, 1.0);
  return out;
}

fn transform_to_source(canvas_xy: vec2<f32>) -> vec3<f32> {
  let homogenous = vec3<f32>(canvas_xy, 1.0);
  let projected = vec3<f32>(
    dot(uniforms.dst_to_src_row0.xyz, homogenous),
    dot(uniforms.dst_to_src_row1.xyz, homogenous),
    dot(uniforms.dst_to_src_row2.xyz, homogenous)
  );
  return projected;
}

fn source_over_premul(base: vec4<f32>, src_premul: vec4<f32>) -> vec4<f32> {
  let src_alpha = clamp(src_premul.a, 0.0, 1.0);
  if (src_alpha <= 1e-6) {
    return base;
  }
  let dst_alpha = clamp(base.a, 0.0, 1.0);
  let out_alpha = src_alpha + dst_alpha * (1.0 - src_alpha);
  if (out_alpha <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let out_premul =
    src_premul.rgb + (base.rgb * dst_alpha) * (1.0 - src_alpha);
  let out_rgb = out_premul / out_alpha;
  return vec4<f32>(out_rgb, out_alpha);
}

fn resolve_base(local_xy: vec2<u32>) -> vec4<f32> {
  let base_dims = textureDimensions(base_tex);
  let base_x = min(local_xy.x, base_dims.x - 1u);
  let base_y = min(local_xy.y, base_dims.y - 1u);
  return textureLoad(base_tex, vec2<i32>(i32(base_x), i32(base_y)), 0);
}

fn to_canvas_global(local_xy: vec2<u32>) -> vec2<u32> {
  return vec2<u32>(
    local_xy.x + uniforms.tile_origin.x,
    local_xy.y + uniforms.tile_origin.y
  );
}

fn within_canvas(global_xy: vec2<u32>) -> bool {
  return global_xy.x < uniforms.canvas_size.x && global_xy.y < uniforms.canvas_size.y;
}

fn sample_selection_alpha(document_xy: vec2<f32>) -> f32 {
  if (uniforms.selection_mode == 0u) {
    return 1.0;
  }
  if (uniforms.selection_mode == 2u) {
    return 0.0;
  }
  let selection_dims = textureDimensions(selection_tex);
  let packed_w = uniforms.selection_extent_packed & 0xffffu;
  let packed_h = (uniforms.selection_extent_packed >> 16u) & 0xffffu;
  let sel_w = select(selection_dims.x, packed_w, packed_w != 0u);
  let sel_h = select(selection_dims.y, packed_h, packed_h != 0u);
  let local_xy = document_xy - vec2<f32>(
    f32(uniforms.selection_origin.x),
    f32(uniforms.selection_origin.y)
  );
  if (
    local_xy.x < 0.0 ||
    local_xy.y < 0.0 ||
    local_xy.x >= f32(sel_w) ||
    local_xy.y >= f32(sel_h)
  ) {
    return 0.0;
  }
  let tex_x = select(
    min(i32(floor((local_xy.x * f32(selection_dims.x)) / f32(sel_w))), i32(selection_dims.x) - 1),
    min(i32(floor(local_xy.x)), i32(selection_dims.x) - 1),
    sel_w == selection_dims.x
  );
  let tex_y = select(
    min(i32(floor((local_xy.y * f32(selection_dims.y)) / f32(sel_h))), i32(selection_dims.y) - 1),
    min(i32(floor(local_xy.y)), i32(selection_dims.y) - 1),
    sel_h == selection_dims.y
  );
  return textureLoad(selection_tex, vec2<i32>(tex_x, tex_y), 0).r;
}

fn has_sampling_flag(flag: u32) -> bool {
  return (uniforms.sampling_flags & flag) != 0u;
}

fn resolve_source_selection_alpha(canvas_xy: vec2<f32>, src_xy: vec2<f32>) -> f32 {
  if (!has_sampling_flag(USE_SELECTION_MASK_FLAG)) {
    return 1.0;
  }
  if (has_sampling_flag(SAMPLE_SELECTION_MASK_AT_SOURCE_FLAG)) {
    return sample_selection_alpha(src_xy);
  }
  return sample_selection_alpha(canvas_xy);
}
fn destination_out(base: vec4<f32>, alpha: f32) -> vec4<f32> {
  let remaining_alpha = clamp(base.a, 0.0, 1.0) * (1.0 - clamp(alpha, 0.0, 1.0));
  if (remaining_alpha <= 1e-6) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(base.rgb, remaining_alpha);
}

fn project_to_source(canvas_xy: vec2<f32>) -> vec2<f32> {
  let projected = transform_to_source(canvas_xy);
  let inv_w = select(0.0, 1.0 / projected.z, abs(projected.z) > 1e-6);
  return projected.xy * inv_w;
}

fn orient2d(a: vec2<f32>, b: vec2<f32>, p: vec2<f32>) -> f32 {
  return (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
}

fn point_in_triangle(
  point: vec2<f32>,
  a: vec2<f32>,
  b: vec2<f32>,
  c: vec2<f32>
) -> bool {
  let eps = CELL_CLIP_EPSILON;
  let e0 = orient2d(a, b, point);
  let e1 = orient2d(b, c, point);
  let e2 = orient2d(c, a, point);
  let has_neg = (e0 < -eps) || (e1 < -eps) || (e2 < -eps);
  let has_pos = (e0 > eps) || (e1 > eps) || (e2 > eps);
  return !(has_neg && has_pos);
}

fn within_cell_quad(canvas_xy: vec2<f32>) -> bool {
  if (uniforms.cell_clip == 0u) {
    return true;
  }
  let q0 = uniforms.cell_quad_row0.xy;
  let q1 = uniforms.cell_quad_row0.zw;
  let q2 = uniforms.cell_quad_row1.xy;
  let q3 = uniforms.cell_quad_row1.zw;
  // Keep quad split aligned with warp mesh triangles (tr-bl diagonal).
  return point_in_triangle(canvas_xy, q0, q1, q3) || point_in_triangle(canvas_xy, q1, q2, q3);
}

fn load_transform_texel(pos: vec2<i32>) -> vec4<f32> {
  let pixel = textureLoad(source_tex, pos, 0);
  if (!has_sampling_flag(32u)) { return pixel; }
  let origin = vec2<f32>(uniforms.dst_to_src_row0.w, uniforms.dst_to_src_row1.w);
  let alpha = floor(pixel.a * sample_selection_alpha(origin + vec2<f32>(pos)) * 255.0 + 0.5) / 255.0;
  return vec4<f32>(pixel.rgb, alpha);
}

fn sample_bilinear_premul(src_xy: vec2<f32>) -> vec4<f32> {
  let dims = textureDimensions(source_tex);
  if (dims.x == 0u || dims.y == 0u) {
    return vec4<f32>(0.0);
  }

  let max_x = f32(max(i32(dims.x) - 1, 0));
  let max_y = f32(max(i32(dims.y) - 1, 0));
  let sample_x = clamp(src_xy.x, 0.0, max_x);
  let sample_y = clamp(src_xy.y, 0.0, max_y);
  let x0 = u32(floor(sample_x));
  let y0 = u32(floor(sample_y));
  let x1 = min(x0 + 1u, dims.x - 1u);
  let y1 = min(y0 + 1u, dims.y - 1u);
  let tx = sample_x - f32(x0);
  let ty = sample_y - f32(y0);

  let c00 = load_transform_texel(vec2<i32>(i32(x0), i32(y0)));
  let c10 = load_transform_texel(vec2<i32>(i32(x1), i32(y0)));
  let c01 = load_transform_texel(vec2<i32>(i32(x0), i32(y1)));
  let c11 = load_transform_texel(vec2<i32>(i32(x1), i32(y1)));

  let a0 = mix(c00.a, c10.a, tx);
  let a1 = mix(c01.a, c11.a, tx);
  let alpha = mix(a0, a1, ty);
  if (alpha <= 1e-6) {
    return vec4<f32>(0.0);
  }

  let p00 = c00.rgb * c00.a;
  let p10 = c10.rgb * c10.a;
  let p01 = c01.rgb * c01.a;
  let p11 = c11.rgb * c11.a;
  let p0 = mix(p00, p10, tx);
  let p1 = mix(p01, p11, tx);
  let premul = mix(p0, p1, ty);
  return vec4<f32>(premul, alpha);
}

fn sample_preview(src_xy: vec2<f32>) -> vec4<f32> {
  return sample_bilinear_premul(src_xy);
}

fn sample_commit(src_xy: vec2<f32>) -> vec4<f32> {
  // Placeholder for high-quality branch (e.g. bicubic taps) during commit pass.
  return sample_bilinear_premul(src_xy);
}

fn resolve_compositing_base(base: vec4<f32>, canvas_xy: vec2<f32>) -> vec4<f32> {
  let src_bounds_min = uniforms.source_bounds.xy;
  let src_bounds_max = max(src_bounds_min, uniforms.source_bounds.zw - vec2<f32>(1.0, 1.0));
  if (
    has_sampling_flag(MOVE_SOURCE_SELECTION_AND_HOLE_FLAG) &&
    canvas_xy.x >= src_bounds_min.x &&
    canvas_xy.y >= src_bounds_min.y &&
    canvas_xy.x <= src_bounds_max.x &&
    canvas_xy.y <= src_bounds_max.y
  ) {
    return destination_out(base, sample_selection_alpha(canvas_xy));
  }
  return base;
}

fn sample_transformed_source(canvas_xy: vec2<f32>) -> vec4<f32> {
  if (!within_cell_quad(canvas_xy) || has_sampling_flag(SKIP_DESTINATION_PASTE_FLAG)) {
    return vec4<f32>(0.0);
  }

  let src_bounds_min = uniforms.source_bounds.xy;
  let src_bounds_max = max(src_bounds_min, uniforms.source_bounds.zw - vec2<f32>(1.0, 1.0));
  let src_xy = project_to_source(canvas_xy);
  let source_edge_padding = max(0.0, uniforms.source_edge_padding_px);
  if (
    src_xy.x < src_bounds_min.x - source_edge_padding ||
    src_xy.y < src_bounds_min.y - source_edge_padding ||
    src_xy.x > src_bounds_max.x + source_edge_padding ||
    src_xy.y > src_bounds_max.y + source_edge_padding
  ) {
    return vec4<f32>(0.0);
  }

  var sampled_document_xy = src_xy;
  if (has_sampling_flag(CLAMP_SOURCE_SAMPLING_FLAG)) {
    sampled_document_xy = clamp(src_xy, src_bounds_min, src_bounds_max);
  }
  let source_texture_origin = vec2<f32>(
    uniforms.dst_to_src_row0.w,
    uniforms.dst_to_src_row1.w
  );
  let sampled_src_xy = sampled_document_xy - source_texture_origin;
  let sampled = select(
    sample_preview(sampled_src_xy),
    sample_commit(sampled_src_xy),
    uniforms.quality == 1u
  );
  let selection_alpha = resolve_source_selection_alpha(canvas_xy, src_xy);
  let src_alpha = sampled.a * selection_alpha;
  if (src_alpha <= 1e-6) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(sampled.rgb * selection_alpha, src_alpha);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(max(pos.x, 0.0)), u32(max(pos.y, 0.0)));
  let base = resolve_base(local_xy);
  let global_xy = to_canvas_global(local_xy);
  // Keep transform sampling space aligned with CPU rasterizer: pixel centers are integer canvas coords.
  let canvas_xy = vec2<f32>(f32(global_xy.x), f32(global_xy.y));
  if (!within_canvas(global_xy)) {
    return base;
  }

  let compositing_base = resolve_compositing_base(base, canvas_xy);
  let src_premul = sample_transformed_source(canvas_xy);
  return source_over_premul(compositing_base, src_premul);
}

@fragment
fn fs_sample_only(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(max(pos.x, 0.0)), u32(max(pos.y, 0.0)));
  let global_xy = to_canvas_global(local_xy);
  let canvas_xy = vec2<f32>(f32(global_xy.x), f32(global_xy.y));
  if (!within_canvas(global_xy)) {
    return vec4<f32>(0.0);
  }
  return sample_transformed_source(canvas_xy);
}

@fragment
fn fs_composite_cells(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(max(pos.x, 0.0)), u32(max(pos.y, 0.0)));
  let base = resolve_base(local_xy);
  let global_xy = to_canvas_global(local_xy);
  let canvas_xy = vec2<f32>(f32(global_xy.x), f32(global_xy.y));
  if (!within_canvas(global_xy)) {
    return base;
  }
  let source_dims = textureDimensions(source_tex);
  let source_x = min(local_xy.x, source_dims.x - 1u);
  let source_y = min(local_xy.y, source_dims.y - 1u);
  let src_premul = textureLoad(source_tex, vec2<i32>(i32(source_x), i32(source_y)), 0);
  return source_over_premul(resolve_compositing_base(base, canvas_xy), src_premul);
}
