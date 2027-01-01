// Immutable hard selection clear: coordinates are half-open document pixels.
struct Params {
    origin: vec2<u32>,
    extent: vec2<u32>,
    min_corner: vec2<u32>,
    max_corner: vec2<u32>,
}
@group(0) @binding(0) var base: texture_2d<f32>;
@group(0) @binding(1) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> params: Params;
@compute @workgroup_size(8,8)
fn clear(@builtin(global_invocation_id) id: vec3<u32>) {
    let local=vec2<i32>(id.xy);
    let p=id.xy+params.origin;
    if(any(p>=params.extent) || (all(p>=params.min_corner)&&all(p<params.max_corner))){
        textureStore(output,local,vec4<f32>(0.0));
    }else{
        textureStore(output,local,textureLoad(base,local,0));
    }
}
