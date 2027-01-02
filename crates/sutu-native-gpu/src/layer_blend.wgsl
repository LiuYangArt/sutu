// Source and backdrop are immutable numeric premultiplied RGBA16F tiles.
// Alpha-only coverage and overlapping blend match the old Sutu CPU oracle.
struct Params {
    mode: u32,
    opacity: f32,
    valid_extent: vec2<u32>,
    reset: u32,
    origin_x:u32,
    origin_y:u32,
    padding2:u32,
}
@group(0) @binding(0) var backdrop: texture_2d<f32>;
@group(0) @binding(1) var source: texture_2d<f32>;
@group(0) @binding(2) var output_tile: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var<uniform> params: Params;

@compute @workgroup_size(8,8)
fn composite(@builtin(global_invocation_id) id:vec3<u32>){
    let coord=vec2<i32>(id.xy);
    if any(id.xy>=params.valid_extent) {
        textureStore(output_tile,coord,vec4<f32>(0.0));
        return;
    }
    var d=vec4<f32>(0.0);
    if params.reset==0u {d=textureLoad(backdrop,coord,0);}
    let s=textureLoad(source,coord,0);
    textureStore(output_tile,coord,composite_pixel(d,s,params.mode,params.opacity,vec2<u32>(params.origin_x,params.origin_y)+id.xy));
}
