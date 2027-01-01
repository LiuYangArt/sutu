struct Stamp {
    center: vec2<f32>,
    radius: f32,
    opacity: f32,
    color: vec4<f32>,
}
struct Params {
    origin_x: u32,
    origin_y: u32,
    count: u32,
    _pad: u32,
    width: u32,
    height: u32,
    _pad2: vec2<u32>,
    clip: vec4<u32>,
}
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read> stamps: array<Stamp>;
@group(0) @binding(3) var<uniform> params: Params;

@compute @workgroup_size(8, 8)
fn paint(@builtin(global_invocation_id) id: vec3<u32>) {
    let local = vec2<i32>(id.xy);
    let global = vec2<f32>(id.xy + vec2<u32>(params.origin_x, params.origin_y));
    // One invocation owns one pixel. Accumulate ordered coverage in f32 registers,
    // publish to the new immutable RGBA16F tile only once at the end of this stroke.
    if (global.x >= f32(params.width) || global.y >= f32(params.height)) {
        textureStore(result, local, vec4<f32>(0.0));
        return;
    }
    var value = textureLoad(previous, local, 0);
    let pixel = id.xy + vec2<u32>(params.origin_x,params.origin_y);
    if(any(pixel<params.clip.xy)||any(pixel>=params.clip.zw)){
        textureStore(result,local,value);
        return;
    }
    for (var i = 0u; i < params.count; i++) {
        let stamp = stamps[i];
        let d = global - stamp.center;
        if (dot(d, d) <= stamp.radius * stamp.radius) {
            let a = stamp.color.a * stamp.opacity;
            value = vec4<f32>(stamp.color.rgb * a, a) + value * (1.0 - a);
        }
    }
    textureStore(result, local, value);
}
