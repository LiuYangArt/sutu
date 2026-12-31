struct Uniforms {
  canvas_size: vec2<u32>,
  tile_origin: vec2<u32>,
  fill_color: vec4<f32>,
  selection_origin: vec2<u32>,
  selection_mode: u32,
  selection_extent_packed: u32,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var dst_tex: texture_2d<f32>;
@group(0) @binding(2) var selection_tex: texture_2d<f32>;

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
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let local_xy = vec2<u32>(u32(pos.x), u32(pos.y));
  let global_xy = local_xy + uniforms.tile_origin;

  if (global_xy.x >= uniforms.canvas_size.x || global_xy.y >= uniforms.canvas_size.y) {
    return vec4<f32>(0.0);
  }

  let dst_dims = textureDimensions(dst_tex);
  if (local_xy.x >= dst_dims.x || local_xy.y >= dst_dims.y) {
    return vec4<f32>(0.0);
  }

  let dst = textureLoad(dst_tex, vec2<i32>(i32(local_xy.x), i32(local_xy.y)), 0);
  let mask = sample_selection_mask(global_xy);

  let src_alpha = clamp(uniforms.fill_color.a * mask, 0.0, 1.0);
  if (src_alpha <= 0.0001) {
    return dst;
  }

  let dst_alpha = dst.a;
  let out_alpha = src_alpha + dst_alpha * (1.0 - src_alpha);
  if (out_alpha <= 0.0001) {
    return vec4<f32>(0.0);
  }

  let out_rgb =
    (uniforms.fill_color.rgb * src_alpha + dst.rgb * dst_alpha * (1.0 - src_alpha)) / out_alpha;
  return vec4<f32>(clamp(out_rgb, vec3<f32>(0.0), vec3<f32>(1.0)), out_alpha);
}

@fragment
fn fs_clear(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let xy = vec2<u32>(pos.xy);
  let dst = textureLoad(dst_tex, vec2<i32>(xy), 0);
  let global_xy = xy + uniforms.tile_origin;
  if (any(global_xy >= uniforms.canvas_size)) { return dst; }
  let mask = sample_selection_mask(global_xy);
  if (mask == 0.0) { return dst; }
  let alpha = round(dst.a * (1.0 - mask) * 255.0);
  if (alpha == 0.0) { return vec4<f32>(0.0); }
  return vec4<f32>(dst.rgb, alpha / 255.0);
}
