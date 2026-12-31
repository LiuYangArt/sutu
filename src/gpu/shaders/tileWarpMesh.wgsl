
override tile_extent: f32 = 512.0;
struct WarpVertex {
  @builtin(position) position: vec4<f32>,
  @location(0) document_source: vec2<f32>,
}
@vertex
fn warp_vertex(@location(0) point: vec4<f32>, @builtin(instance_index) packed_origin: u32) -> WarpVertex {
  let origin = vec2<f32>(f32(packed_origin & 65535u),f32(packed_origin >> 16u));
  let uv = (point.xy - origin + vec2<f32>(0.5)) / tile_extent;
  return WarpVertex(vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0),point.zw);
}
@fragment
fn warp_fragment(input: WarpVertex) -> @location(0) vec4<f32> {
  let p = input.document_source;
  let low = uniforms.source_bounds.xy;
  let high = max(low,uniforms.source_bounds.zw - vec2<f32>(1.0));
  let padding = vec2<f32>(max(0.0, uniforms.source_edge_padding_px));
  if (any(p < low-padding) || any(p > high+padding)) { return vec4<f32>(0.0); }
  let src = select(p,clamp(p,low,high),has_sampling_flag(CLAMP_SOURCE_SAMPLING_FLAG));
  return sample_bilinear_premul(src-vec2<f32>(uniforms.dst_to_src_row0.w,uniforms.dst_to_src_row1.w));
}
