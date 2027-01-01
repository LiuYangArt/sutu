@group(0) @binding(0) var frame: texture_2d<f32>;
@group(0) @binding(1) var lut: texture_3d<f32>;
@group(0) @binding(2) var linear_sampler: sampler;

@vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  return vec4f(f32((i << 1u) & 2u)*2.-1., f32(i & 2u)*2.-1., 0., 1.);
}
@fragment fn fs(@builtin(position) p:vec4f) -> @location(0) vec4f {
  let pixel = textureLoad(frame,vec2i(p.xy),0);
  let rgb = clamp(pixel.rgb / max(pixel.a, 1./255.), vec3f(0.),vec3f(1.));
  let edge = f32(textureDimensions(lut,0).x);
  let coord = (rgb*(edge-1.)+vec3f(0.5))/edge;
  return vec4f(textureSampleLevel(lut,linear_sampler,coord,0.).rgb*pixel.a,pixel.a);
}
