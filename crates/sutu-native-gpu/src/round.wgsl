// Constant RGB round-tip subset of existing computeBrush.wgsl. The
// immutable RGBA16F target is written once per pixel after alpha-darken
// scratch, then document source-over with stroke opacity applied once.
struct Dab {
    center: vec2<f32>,
    radius: f32,
    hardness: f32,
    flow: f32,
    ceiling: f32,
    _pad: vec2<f32>,
}
struct Params {
    origin: vec2<u32>,
    size: vec2<u32>,
    color_opacity: vec4<f32>,
}
@group(0) @binding(0) var previous: texture_2d<f32>;
@group(0) @binding(1) var result: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage,read> dabs: array<Dab>;
@group(0) @binding(3) var<storage,read> ranges: array<vec2<u32>>;
@group(0) @binding(4) var<storage,read> indices: array<u32>;
@group(0) @binding(5) var<uniform> params: Params;

fn effective_radius(radius:f32, hardness:f32)->f32 {
    if(radius<2.0){return max(1.5,radius+1.0);}
    if(hardness>=0.99){return radius*1.1;}
    return radius*1.8;
}
fn mask_at(dist:f32,radius:f32,hardness:f32)->f32 {
    if(dist>effective_radius(radius,hardness)){return 0.0;}
    if(hardness>=0.99){return 1.0-smoothstep(radius-0.5,radius+0.5,dist);}
    let n=dist/max(radius,1e-6);
    if(n>1.8){return 0.0;}
    if(n<=hardness){return 1.0;}
    let t=(n-hardness)/max(1e-6,1.0-hardness);
    var a=exp(-2.3*t*t);
    if(n>1.5){a*=1.0-smoothstep(1.5,1.8,n);}
    return clamp(a,0.0,1.0);
}

@compute @workgroup_size(8,8)
fn paint(@builtin(global_invocation_id) id:vec3<u32>,@builtin(workgroup_id) group:vec3<u32>){
    let local=vec2<i32>(id.xy);
    let pixel=id.xy+params.origin;
    if(any(pixel>=params.size)){
        textureStore(result,local,vec4<f32>(0.0));
        return;
    }
    let center=vec2<f32>(pixel)+vec2<f32>(0.5);
    let range=ranges[group.y*32u+group.x];
    var scratch=0.0;
    for(var i=0u;i<range.y;i++){
        let dab=dabs[indices[range.x+i]];
        let mask=mask_at(length(center-dab.center),dab.radius,dab.hardness);
        if(mask>=0.001){
            let headroom=max(scratch,dab.ceiling)-scratch;
            if(headroom>0.001){
                scratch=min(1.0,scratch+headroom*mask*dab.flow);
            }
        }
    }
    let dst=textureLoad(previous,local,0);
    let a=scratch*params.color_opacity.a;
    let value=vec4<f32>(params.color_opacity.rgb*a,a)+dst*(1.0-a);
    textureStore(result,local,value);
}
