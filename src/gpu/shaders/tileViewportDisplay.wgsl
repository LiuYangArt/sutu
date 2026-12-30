struct ViewportDisplayUniforms {
  ndc_rect: vec4<f32>,
  uv_rect: vec4<f32>,
  uv_clamp: vec4<f32>,
  texel_clamp: vec4<u32>,
  flags: vec4<u32>,
};

@group(0) @binding(0) var<uniform> uniforms: ViewportDisplayUniforms;
@group(0) @binding(1) var tile_tex: texture_2d<f32>;
@group(0) @binding(2) var tile_sampler: sampler;

struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VertexOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0)
  );
  let c = corners[vid];
  let ndc_x = mix(uniforms.ndc_rect.x, uniforms.ndc_rect.z, c.x);
  let ndc_y = mix(uniforms.ndc_rect.y, uniforms.ndc_rect.w, c.y);
  let uv_x = mix(uniforms.uv_rect.x, uniforms.uv_rect.z, c.x);
  let uv_y = mix(uniforms.uv_rect.y, uniforms.uv_rect.w, c.y);

  var out: VertexOut;
  out.position = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  out.uv = vec2<f32>(uv_x, uv_y);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let clamped_uv = clamp(in.uv, uniforms.uv_clamp.xy, uniforms.uv_clamp.zw);
  let sampled = textureSampleLevel(tile_tex, tile_sampler, clamped_uv, 0.0);

  // Premultiplied bilinear path for semi-transparent edges under linear filtering
  // prevents dark fringing against transparent texels on straight-alpha tile caches.
  if (uniforms.flags.x == 1u && sampled.a > 0.001 && sampled.a < 0.999) {
    let tile_size_f = f32(uniforms.flags.y);
    let texel_pos = clamped_uv * tile_size_f - vec2<f32>(0.5, 0.5);
    let base_f = floor(texel_pos);
    let frac = clamp(texel_pos - base_f, vec2<f32>(0.0), vec2<f32>(1.0));
    let min_t = vec2<i32>(i32(uniforms.texel_clamp.x), i32(uniforms.texel_clamp.y));
    let max_t = vec2<i32>(i32(uniforms.texel_clamp.z), i32(uniforms.texel_clamp.w));
    let p0 = clamp(vec2<i32>(i32(base_f.x), i32(base_f.y)), min_t, max_t);
    let p1 = clamp(p0 + vec2<i32>(1, 1), min_t, max_t);

    let c00 = textureLoad(tile_tex, vec2<i32>(p0.x, p0.y), 0);
    let c10 = textureLoad(tile_tex, vec2<i32>(p1.x, p0.y), 0);
    let c01 = textureLoad(tile_tex, vec2<i32>(p0.x, p1.y), 0);
    let c11 = textureLoad(tile_tex, vec2<i32>(p1.x, p1.y), 0);

    let pm00 = vec4<f32>(c00.rgb * c00.a, c00.a);
    let pm10 = vec4<f32>(c10.rgb * c10.a, c10.a);
    let pm01 = vec4<f32>(c01.rgb * c01.a, c01.a);
    let pm11 = vec4<f32>(c11.rgb * c11.a, c11.a);

    let top = mix(pm00, pm10, frac.x);
    let bottom = mix(pm01, pm11, frac.x);
    return mix(top, bottom, frac.y);
  }

  // Canvas context uses alphaMode='premultiplied'; output premultiplied RGB.
  return vec4<f32>(sampled.rgb * sampled.a, sampled.a);
}
