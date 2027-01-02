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

@group(0) @binding(9) var<storage,read_write> accumulated: array<f32>;

// Identical ordered alpha-darken math for the one-pass reference and
// bounded batches. Scratch remains f32 between dispatches; no opacity is
// applied until the final composite against the immutable starting layer.
fn fold_alpha(initial:f32, center:vec2<f32>, range:vec2<u32>)->f32 {
    var scratch=initial;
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
    return scratch;
}

fn in_clip(pixel:vec2<u32>)->bool {
    return all(pixel<params.size)&&all(pixel>=params.clip.xy)&&all(pixel<params.clip.zw);
}

fn write_composite(local:vec2<i32>, pixel:vec2<u32>, scratch:f32) {
    if(any(pixel>=params.size)){
        textureStore(result,local,vec4<f32>(0.0));
        return;
    }
    let dst=textureLoad(previous,local,0);
    if(!in_clip(pixel)){
        textureStore(result,local,dst);
        return;
    }
    let a=scratch*params.color_opacity.a;
    if(params.operation.x==1u){
        textureStore(result,local,select(dst*(1.0-a),dst,a<=0.0001));
        return;
    }
    let value=vec4<f32>(params.color_opacity.rgb*a,a)+dst*(1.0-a);
    textureStore(result,local,value);
}

@compute @workgroup_size(8,8)
fn paint(@builtin(global_invocation_id) id:vec3<u32>,@builtin(workgroup_id) group:vec3<u32>){
    let pixel=id.xy+params.origin;
    var scratch=0.0;
    if(in_clip(pixel)){
        scratch=fold_alpha(0.0,vec2<f32>(pixel)+vec2<f32>(0.5),ranges[group.y*32u+group.x]);
    }
    write_composite(vec2<i32>(id.xy),pixel,scratch);
}

@compute @workgroup_size(8,8)
fn accumulate(@builtin(global_invocation_id) id:vec3<u32>,@builtin(workgroup_id) group:vec3<u32>){
    let pixel=id.xy+params.origin;
    if(!in_clip(pixel)){return;}
    let i=id.y*256u+id.x;
    accumulated[i]=fold_alpha(accumulated[i],vec2<f32>(pixel)+vec2<f32>(0.5),ranges[group.y*32u+group.x]);
}

@compute @workgroup_size(8,8)
fn composite(@builtin(global_invocation_id) id:vec3<u32>){
    write_composite(vec2<i32>(id.xy),id.xy+params.origin,accumulated[id.y*256u+id.x]);
}