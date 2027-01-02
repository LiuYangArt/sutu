// Immutable premultiplied RGBA16F source atlas; legacy integer-center
// bilinear sampling. The source rectangle is cut before compositing paste.
struct Params {
    origin: vec2<u32>,
    canvas: vec2<u32>,
    src_min: vec2<u32>,
    src_max: vec2<u32>,
    i0: vec4<f32>,
    i1: vec4<f32>,
    i2: vec4<f32>,
};
@group(0) @binding(0) var base_tex: texture_2d<f32>;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var out_tex: texture_storage_2d<rgba16float,write>;
@group(0) @binding(3) var<uniform> p: Params;
@group(0) @binding(4) var mask_tex: texture_2d<f32>;
fn coverage(at:vec2<i32>)->f32 {
    if p.i1.w==0. {return 1.;}
    return textureLoad(mask_tex,at,0).r;
}
fn masked_sample(at:vec2<i32>)->vec4<f32> {
    return textureLoad(atlas,at,0)*coverage(at);
}

fn sample_source(pos: vec2<f32>) -> vec4<f32> {
    // i0.w carries the selected-region pixel-center offset (zero for the
    // existing unrestricted layer convention).
    let offset=p.i0.w;
    let h=vec3<f32>(pos+vec2<f32>(offset),1.);
    let w=dot(p.i2.xyz,h);
    if abs(w)<1e-8 {return vec4<f32>(0.);}
    let xy=vec2<f32>(dot(p.i0.xyz,h),dot(p.i1.xyz,h))/w;
    let lo=vec2<f32>(p.src_min);
    let hi=vec2<f32>(p.src_max-vec2<u32>(1u));
    if offset>0. {
        if any(xy<lo-vec2<f32>(1e-4))||any(xy>=hi+vec2<f32>(1.-1e-4)){return vec4<f32>(0.);}
    } else if any(xy<lo-vec2<f32>(1e-4))||any(xy>hi+vec2<f32>(1e-4)){return vec4<f32>(0.);}
    let local=clamp(xy-vec2<f32>(offset),lo,hi)-lo;
    let a=vec2<i32>(floor(local));
    let b=min(a+vec2<i32>(1),vec2<i32>(textureDimensions(atlas))-vec2<i32>(1));
    let t=fract(local);
    let c00=masked_sample(a);
    let c10=masked_sample(vec2<i32>(b.x,a.y));
    let c01=masked_sample(vec2<i32>(a.x,b.y));
    let c11=masked_sample(b);
    return mix(mix(c00,c10,t.x),mix(c01,c11,t.x),t.y);
}
@compute @workgroup_size(8,8)
fn apply_transform(@builtin(global_invocation_id) tid:vec3<u32>){
    let global=tid.xy+p.origin;
    let local=vec2<i32>(tid.xy);
    var base=textureLoad(base_tex,local,0);
    if any(global>=p.canvas){textureStore(out_tex,local,base);return;}
    if all(global>=p.src_min)&&all(global<p.src_max){base*=1.-coverage(vec2<i32>(global-p.src_min));}
    let src=sample_source(vec2<f32>(global));
    textureStore(out_tex,local,src+base*(1.-clamp(src.a,0.,1.)));
}
