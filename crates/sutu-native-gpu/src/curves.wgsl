// Legacy 256-step channel then RGB transfer in straight color. Native
// authoritative storage is premultiplied F16, so preserve alpha explicitly.
struct Params {origin:vec2<u32>,lower:vec2<u32>,upper:vec2<u32>,mode:u32,pad:u32}
@group(0) @binding(0) var base:texture_2d<f32>;
@group(0) @binding(1) var output:texture_storage_2d<rgba16float,write>;
@group(0) @binding(2) var<storage,read> lut:array<u32>;
@group(0) @binding(3) var<storage,read> mask:array<u32>;
@group(0) @binding(4) var<uniform> params:Params;
fn lookup(channel:u32,i:u32)->u32{
 let n=channel*256u+i;return (lut[n/4u]>>(8u*(n%4u)))&255u;
}
fn map_channel(channel:u32, input:f32)->f32 {
 let index=u32(round(clamp(input,0.,1.)*255.));
 return f32(lookup(0u,lookup(channel,index)))/255.;
}
@compute @workgroup_size(8,8)
fn apply_curves(@builtin(global_invocation_id) id:vec3<u32>){
 let p=id.xy+params.origin;
 let local=vec2<i32>(id.xy);
 let before=textureLoad(base,local,0);
 if(before.a<=0. || any(p<params.lower)||any(p>=params.upper)){textureStore(output,local,before);return;}
 var w=1.;
 if(params.mode==1u){
    let i=id.y*256u+id.x;w=f32((mask[i/4u]>>(8u*(i%4u)))&255u)/255.;
 }
 if(w<=0.){textureStore(output,local,before);return;}
 let rgb=before.rgb/before.a;
 let mapped=vec3<f32>(map_channel(1u,rgb.r),map_channel(2u,rgb.g),map_channel(3u,rgb.b))*before.a;
 let flags=lut[256u];
 let keep=vec3<bool>((flags&1u)!=0u,(flags&2u)!=0u,(flags&4u)!=0u);
 textureStore(output,local,vec4<f32>(select(mix(before.rgb,mapped,w),before.rgb,keep),before.a));
}
