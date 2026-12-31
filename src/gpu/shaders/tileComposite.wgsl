struct Uniforms {
  canvas_size: vec2<u32>,
  tile_origin: vec2<u32>,
  position_origin: vec2<u32>,
  stroke_opacity: f32,
  apply_dither: u32,
  dither_strength: f32,
  render_scale: f32,
  composite_mode: u32,
  selection_mode: u32,
  selection_origin: vec2<u32>,
  selection_extent_packed: u32,
  tone_gain: f32,
  scratch_origin: vec2<u32>,
  tone_range: u32,
  _scratch_pad: u32,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var layer_tex: texture_2d<f32>;
@group(0) @binding(2) var scratch_tex: texture_2d<f32>;
@group(0) @binding(3) var selection_tex: texture_2d<f32>;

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

fn bayer4x4(x: u32, y: u32) -> f32 {
  let xi = x & 3u;
  let yi = y & 3u;
  let idx = yi * 4u + xi;
  let table = array<f32, 16>(
    0.0, 8.0, 2.0, 10.0,
    12.0, 4.0, 14.0, 6.0,
    3.0, 11.0, 1.0, 9.0,
    15.0, 7.0, 13.0, 5.0
  );
  return (table[idx] / 16.0) - 0.5;
}

fn apply_dither(color: vec3<f32>, x: u32, y: u32, strength: f32) -> vec3<f32> {
  let dither = bayer4x4(x, y) * (strength / 255.0);
  return clamp(color + vec3<f32>(dither, dither, dither), vec3<f32>(0.0), vec3<f32>(1.0));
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

// Matches tonePixel in utils/toneStroke.ts. Range 0/1/2 = midtones/shadows/highlights.
fn tone_weight(v: vec3<f32>) -> vec3<f32> {
  if (uniforms.tone_range == 1u) { return 1.0 - v; }
  if (uniforms.tone_range == 2u) { return v; }
  return vec3<f32>(1.0);
}

fn tone_rgb(rgb: vec3<f32>) -> vec3<f32> {
  let gain = uniforms.tone_gain;
  let lift = gain > 0.0;
  if (uniforms.composite_mode == 3u) {
    let delta = gain * tone_weight(rgb) * select(1.0 - rgb, rgb, lift);
    return clamp(rgb + delta, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let luma = dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
  let k = abs(gain) * tone_weight(vec3<f32>(luma)).x * select(1.0 - luma, luma, lift);
  return mix(rgb, vec3<f32>(select(0.0, 1.0, lift)), k / (1.0 + k));
}

fn composite_pixel(pos: vec4<f32>) -> vec4<f32> {
  let pos_u = vec2<u32>(u32(pos.x), u32(pos.y));
  let global = pos_u + uniforms.position_origin;

  if (global.x >= uniforms.canvas_size.x || global.y >= uniforms.canvas_size.y) {
    return vec4<f32>(0.0);
  }

  let tile_origin_i = vec2<i32>(i32(uniforms.tile_origin.x), i32(uniforms.tile_origin.y));
  let global_i = vec2<i32>(i32(global.x), i32(global.y));
  let local_i = global_i - tile_origin_i;

  let tile_dims = textureDimensions(layer_tex);
  if (local_i.x < 0 || local_i.y < 0) {
    return vec4<f32>(0.0);
  }
  if (local_i.x >= i32(tile_dims.x) || local_i.y >= i32(tile_dims.y)) {
    return vec4<f32>(0.0);
  }

  let dst = textureLoad(layer_tex, local_i, 0);

  let scratch_dims = textureDimensions(scratch_tex);
  let effective_scratch_w = max(1u, u32(floor(f32(uniforms.canvas_size.x) * uniforms.render_scale)));
  let effective_scratch_h = max(1u, u32(floor(f32(uniforms.canvas_size.y) * uniforms.render_scale)));
  let scaled_x = min(u32(floor(f32(global.x) * uniforms.render_scale)), effective_scratch_w - 1u);
  let scaled_y = min(u32(floor(f32(global.y) * uniforms.render_scale)), effective_scratch_h - 1u);
  let scratch_local_x = i32(scaled_x) - i32(uniforms.scratch_origin.x);
  let scratch_local_y = i32(scaled_y) - i32(uniforms.scratch_origin.y);
  let in_scratch =
    scratch_local_x >= 0 &&
    scratch_local_y >= 0 &&
    scratch_local_x < i32(scratch_dims.x) &&
    scratch_local_y < i32(scratch_dims.y);
  let src = select(
    vec4<f32>(0.0),
    textureLoad(
      scratch_tex,
      vec2<i32>(
        clamp(scratch_local_x, 0, max(0, i32(scratch_dims.x) - 1)),
        clamp(scratch_local_y, 0, max(0, i32(scratch_dims.y) - 1))
      ),
      0
    ),
    in_scratch
  );
  let mask = sample_selection_mask(global);

  let src_alpha = clamp(src.a * uniforms.stroke_opacity * mask, 0.0, 1.0);
  if (src_alpha <= 0.0001) {
    return dst;
  }

  if (uniforms.composite_mode == 1u) {
    let out_alpha = dst.a * (1.0 - src_alpha);
    return vec4<f32>(dst.rgb, out_alpha);
  }

  if (uniforms.composite_mode >= 2u) {
    if (dst.a == 0.0) { return dst; }
    return vec4<f32>(mix(dst.rgb, tone_rgb(dst.rgb), src_alpha), dst.a);
  }

  let dst_alpha = dst.a;
  let out_alpha = src_alpha + dst_alpha * (1.0 - src_alpha);

  var out_rgb: vec3<f32>;
  if (out_alpha > 0.0001) {
    out_rgb = (src.rgb * src_alpha + dst.rgb * dst_alpha * (1.0 - src_alpha)) / out_alpha;
  } else {
    out_rgb = vec3<f32>(0.0);
  }

  if (uniforms.apply_dither != 0u) {
    out_rgb = apply_dither(out_rgb, global.x, global.y, uniforms.dither_strength);
  }

  return vec4<f32>(out_rgb, out_alpha);
}

@fragment
fn fs_main(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  // Storage layers keep straight alpha for CPU/GPU blending parity.
  return composite_pixel(pos);
}

@fragment
fn fs_display(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  // Canvas context uses alphaMode='premultiplied'; display path must output premultiplied RGB.
  let out = composite_pixel(pos);
  return vec4<f32>(out.rgb * out.a, out.a);
}
