// A single mask application to the final premultiplied stroke, not every dab.
@group(0) @binding(0) var base: texture_2d<f32>;
@group(0) @binding(1) var edited: texture_2d<f32>;
@group(0) @binding(2) var output: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<storage, read> mask: array<u32>;
@compute @workgroup_size(8,8)
fn apply_coverage(@builtin(global_invocation_id) id: vec3<u32>) {
    let p=vec2<i32>(id.xy);
    let i=id.y*256u+id.x;
    let value=(mask[1u+i/4u] >> (8u*(i%4u))) & 255u;
    let w=f32(value)/255.0;
    let before=textureLoad(base,p,0);
    let after=select(textureLoad(edited,p,0),vec4<f32>(0.0),mask[0]==1u);
    if(value==0u){textureStore(output,p,before);}
    else if(value==255u){textureStore(output,p,after);}
    else{textureStore(output,p,before+(after-before)*w);}
}
