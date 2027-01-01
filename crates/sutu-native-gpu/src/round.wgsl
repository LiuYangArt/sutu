// Constant RGB round-tip subset of existing computeBrush.wgsl. The
// immutable RGBA16F target is written once per pixel after alpha-darken
// scratch, then document source-over with stroke opacity applied once.
struct Params {
    origin: vec2<u32>,
    size: vec2<u32>,
    color_opacity: vec4<f32>,
    operation: vec4<u32>,
    clip: vec4<u32>,
}
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage,read> dabs: array<Dab>;
@group(0) @binding(3) var<storage,read> ranges: array<vec2<u32>>;
@group(0) @binding(4) var<storage,read> indices: array<u32>;
@group(0) @binding(5) var<uniform> params: Params;

@compute @workgroup_size(8,8)
fn paint(@builtin(global_invocation_id) id:vec3<u32>,@builtin(workgroup_id) group:vec3<u32>){
    let local=vec2<i32>(id.xy);
    let pixel=id.xy+params.origin;
    if(any(pixel>=params.size)){
        textureStore(result,local,vec4<f32>(0.0));
        return;
    }
    if(any(pixel<params.clip.xy)||any(pixel>=params.clip.zw)){
        textureStore(result,local,textureLoad(previous,local,0));
        return;
    }
    let center=vec2<f32>(pixel)+vec2<f32>(0.5);
    let range=ranges[group.y*32u+group.x];
    var scratch=0.0;
    for(var i=0u;i<range.y;i++){
        let dab=dabs[indices[range.x+i]];
        let mask=tip_mask(center,dab);
        if(mask>=0.001){
            let headroom=max(scratch,dab.ceiling)-scratch;
            if(headroom>0.001){
                scratch=min(1.0,scratch+headroom*mask*dab.flow);
            }
        }
    }
    let dst=textureLoad(previous,local,0);
    let a=scratch*params.color_opacity.a;
    if(params.operation.x==1u){
        // Straight RGB is retained by the legacy erase shader; the native
        // root uses premultiplied RGB, so scale the complete vector.
        textureStore(result,local,select(dst*(1.0-a),dst,a<=0.0001));
        return;
    }
    let value=vec4<f32>(params.color_opacity.rgb*a,a)+dst*(1.0-a);
    textureStore(result,local,value);
}
