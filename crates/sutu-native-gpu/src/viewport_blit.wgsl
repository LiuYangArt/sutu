// Exact mip0 texel load, no filtering/color conversion. The cache and output
// have identical extent and format. No document textures are sampled here.
@group(0) @binding(0) var base:texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4<f32>{
    let pos=array<vec2<f32>,3>(vec2<f32>(-1.,-1.),vec2<f32>(3.,-1.),vec2<f32>(-1.,3.));
    return vec4<f32>(pos[i],0.,1.);
}
@fragment
fn fs(@builtin(position) p:vec4<f32>)->@location(0) vec4<f32>{
    return textureLoad(base,vec2<i32>(floor(p.xy)),0);
}
