struct TransformUniforms {
  tile_origin: vec2<u32>,
  canvas_size: vec2<u32>,
  dst_to_src_row0: vec4<f32>,
  dst_to_src_row1: vec4<f32>,
  dst_to_src_row2: vec4<f32>,
  source_bounds: vec4<f32>,
  quality: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> uniforms: TransformUniforms;
@group(0) @binding(1) var base_tex: texture_2d<f32>;
@group(0) @binding(2) var source_tex: texture_2d<f32>;
@group(0) @binding(3) var source_sampler: sampler;
@group(0) @binding(4) var selection_tex: texture_2d<f32>;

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

fn source_over(base: vec4<f32>, src: vec4<f32>) -> vec4<f32> {
  let src_alpha = clamp(src.a, 0.0, 1.0);
  if (src_alpha <= 1e-6) {
    return base;
  }
  let dst_alpha = clamp(base.a, 0.0, 1.0);
  let out_alpha = src_alpha + dst_alpha * (1.0 - src_alpha);
  if (out_alpha <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let out_rgb =
    (src.rgb * src_alpha + base.rgb * dst_alpha * (1.0 - src_alpha)) / out_alpha;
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

fn clamp_selection_alpha(global_xy: vec2<u32>) -> f32 {
  let selection_dims = textureDimensions(selection_tex);
  let sel_x = min(global_xy.x, selection_dims.x - 1u);
  let sel_y = min(global_xy.y, selection_dims.y - 1u);
  return textureLoad(selection_tex, vec2<i32>(i32(sel_x), i32(sel_y)), 0).r;
}

fn project_to_source(canvas_xy: vec2<f32>) -> vec2<f32> {
  let projected = transform_to_source(canvas_xy);
  let inv_w = select(0.0, 1.0 / projected.z, abs(projected.z) > 1e-6);
  return projected.xy * inv_w;
}

fn sample_preview(uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(source_tex, source_sampler, uv, 0.0);
}

fn sample_commit(uv: vec2<f32>) -> vec4<f32> {
  // Placeholder for high-quality branch (e.g. bicubic taps) during commit pass.
  return textureSampleLevel(source_tex, source_sampler, uv, 0.0);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(max(pos.x, 0.0)), u32(max(pos.y, 0.0)));
  let base = resolve_base(local_xy);
  let global_xy = to_canvas_global(local_xy);
  if (!within_canvas(global_xy)) {
    return base;
  }

  let selection_alpha = clamp_selection_alpha(global_xy);
  if (selection_alpha <= 0.0) {
    return base;
  }

  let src_xy = project_to_source(vec2<f32>(f32(global_xy.x), f32(global_xy.y)));
  let src_dims = vec2<f32>(textureDimensions(source_tex));
  if (
    src_xy.x < uniforms.source_bounds.x ||
    src_xy.y < uniforms.source_bounds.y ||
    src_xy.x >= uniforms.source_bounds.z ||
    src_xy.y >= uniforms.source_bounds.w
  ) {
    return base;
  }

  let uv = (src_xy + vec2<f32>(0.5, 0.5)) / src_dims;
  let sampled = select(sample_preview(uv), sample_commit(uv), uniforms.quality == 1u);
  let src = vec4<f32>(sampled.rgb, sampled.a * selection_alpha);
  return source_over(base, src);
}
