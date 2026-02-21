struct TransformUniforms {
  dst_to_src: mat3x3<f32>;
  source_bounds: vec4<f32>;
  quality: u32;
  _pad0: u32;
  _pad1: u32;
  _pad2: u32;
};

@group(0) @binding(0) var source_tex: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;
@group(0) @binding(2) var selection_tex: texture_2d<f32>;
@group(0) @binding(3) var<uniform> uniforms: TransformUniforms;

struct VsOut {
  @builtin(position) position: vec4<f32>;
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

fn transform_to_source(canvas_xy: vec2<f32>) -> vec2<f32> {
  let projected = uniforms.dst_to_src * vec3<f32>(canvas_xy, 1.0);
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
  let global_xy = vec2<u32>(u32(max(pos.x, 0.0)), u32(max(pos.y, 0.0)));
  let selection_dims = textureDimensions(selection_tex);
  let sel_x = min(global_xy.x, selection_dims.x - 1u);
  let sel_y = min(global_xy.y, selection_dims.y - 1u);
  let selection_alpha = textureLoad(selection_tex, vec2<i32>(i32(sel_x), i32(sel_y)), 0).r;
  if (selection_alpha <= 0.0) {
    return vec4<f32>(0.0);
  }

  let src_xy = transform_to_source(pos.xy);
  let src_dims = vec2<f32>(textureDimensions(source_tex));
  if (
    src_xy.x < uniforms.source_bounds.x ||
    src_xy.y < uniforms.source_bounds.y ||
    src_xy.x >= uniforms.source_bounds.z ||
    src_xy.y >= uniforms.source_bounds.w
  ) {
    return vec4<f32>(0.0);
  }

  let uv = (src_xy + vec2<f32>(0.5, 0.5)) / src_dims;
  let sampled = select(sample_preview(uv), sample_commit(uv), uniforms.quality == 1u);
  return sampled * vec4<f32>(1.0, 1.0, 1.0, selection_alpha);
}
