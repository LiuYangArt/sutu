// Exact committed working-space color, not the screen/canvas background.
// Both scratch textures are at most the sample rectangle, not document tiles.
struct Params {
    mode:u32,
    opacity:f32,
    extent:vec2<u32>,
    source_offset:vec2<u32>,
    document_origin:vec2<u32>,
    reset:u32,
    padding0:u32,
    padding1:u32,
    padding2:u32,
}
@group(0) @binding(0) var backdrop:texture_2d<f32>;
@group(0) @binding(1) var source:texture_2d<f32>;
@group(0) @binding(2) var output_patch:texture_storage_2d<rgba16float,write>;
@group(0) @binding(3) var<uniform> params:Params;
@compute @workgroup_size(8,8)
fn pick(@builtin(global_invocation_id) id:vec3<u32>){
    if any(id.xy>=params.extent) {return;}
    let coord=vec2<i32>(id.xy);
    var d=vec4<f32>(0.0);
    if params.reset==0u {d=textureLoad(backdrop,coord,0);}
    let s=textureLoad(source,vec2<i32>(params.source_offset+id.xy),0);
    textureStore(output_patch,coord,composite_pixel(d,s,params.mode,params.opacity,params.document_origin+id.xy));
}
