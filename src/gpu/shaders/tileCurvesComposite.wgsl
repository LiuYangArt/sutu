struct Uniforms {
  canvas_size: vec2<u32>,
  tile_origin: vec2<u32>,
  selection_origin: vec2<u32>,
  selection_mode: u32,
  selection_extent_packed: u32,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var dst_tex: texture_2d<f32>;
@group(0) @binding(2) var selection_tex: texture_2d<f32>;
@group(0) @binding(3) var lut_rgb: texture_2d<f32>;
@group(0) @binding(4) var lut_red: texture_2d<f32>;
@group(0) @binding(5) var lut_green: texture_2d<f32>;
@group(0) @binding(6) var lut_blue: texture_2d<f32>;

struct VertexOut {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VertexOut {
  var positions = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0)
  );

  var out: VertexOut;
  out.position = vec4<f32>(positions[vid], 0.0, 1.0);
  return out;
}

fn sample_lut(lut: texture_2d<f32>, value: f32) -> f32 {
  let scaled = clamp(value, 0.0, 1.0) * 255.0;
  let idx = i32(round(scaled));
  return textureLoad(lut, vec2<i32>(idx, 0), 0).r;
}

fn sample_selection_mask(global_xy: vec2<u32>) -> f32 {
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
  if (
    global_xy.x < uniforms.selection_origin.x ||
    global_xy.y < uniforms.selection_origin.y ||
    global_xy.x >= uniforms.selection_origin.x + sel_w ||
    global_xy.y >= uniforms.selection_origin.y + sel_h
  ) {
    return 0.0;
  }
  let local_x = global_xy.x - uniforms.selection_origin.x;
  let local_y = global_xy.y - uniforms.selection_origin.y;
  let tex_x = select(
    min(u32((f32(local_x) * f32(selection_dims.x)) / f32(sel_w)), selection_dims.x - 1u),
    min(local_x, selection_dims.x - 1u),
    sel_w == selection_dims.x
  );
  let tex_y = select(
    min(u32((f32(local_y) * f32(selection_dims.y)) / f32(sel_h)), selection_dims.y - 1u),
    min(local_y, selection_dims.y - 1u),
    sel_h == selection_dims.y
  );
  return textureLoad(selection_tex, vec2<i32>(i32(tex_x), i32(tex_y)), 0).r;
}

@fragment
fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(position.x), u32(position.y));
  let global_xy = vec2<u32>(
    uniforms.tile_origin.x + local_xy.x,
    uniforms.tile_origin.y + local_xy.y
  );

  if (global_xy.x >= uniforms.canvas_size.x || global_xy.y >= uniforms.canvas_size.y) {
    return vec4<f32>(0.0);
  }

  let dst_dims = textureDimensions(dst_tex);
  if (local_xy.x >= dst_dims.x || local_xy.y >= dst_dims.y) {
    return vec4<f32>(0.0);
  }

  let dst = textureLoad(dst_tex, vec2<i32>(i32(local_xy.x), i32(local_xy.y)), 0);
  let selection = sample_selection_mask(global_xy);
  if (selection <= 0.0) {
    return dst;
  }

  let channel_r = sample_lut(lut_red, dst.r);
  let channel_g = sample_lut(lut_green, dst.g);
  let channel_b = sample_lut(lut_blue, dst.b);
  let mapped = vec3<f32>(
    sample_lut(lut_rgb, channel_r),
    sample_lut(lut_rgb, channel_g),
    sample_lut(lut_rgb, channel_b)
  );

  let mixed = mix(dst.rgb, mapped, clamp(selection, 0.0, 1.0));
  return vec4<f32>(mixed, dst.a);
}
