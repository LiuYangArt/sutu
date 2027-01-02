// Separate GPU gradient operator, original 4096 ramp + five geometries.
// Shared compositing math is injected before this module.
struct Params{
 origin:vec2<u32>,lower:vec2<u32>,upper:vec2<u32>,start:vec2<f32>,end:vec2<f32>,
 shape:u32,mode:u32,opacity:f32,dither:u32,mask_mode:u32,pad:u32
}
@group(0) @binding(0) var base:texture_2d<f32>;
@group(0) @binding(1) var output:texture_storage_2d<rgba16float,write>;
@group(0) @binding(2) var ramp:texture_2d<f32>;
@group(0) @binding(3) var ramp_sampler:sampler;
@group(0) @binding(4) var<storage,read> mask:array<u32>;
@group(0) @binding(5) var<uniform> params:Params;
fn gradient_t(point:vec2<f32>)->f32{
 let delta=params.end-params.start;let q=point-params.start;
 let length_sq=dot(delta,delta);let len=sqrt(length_sq);
 if(length_sq<=1e-6||len<=1e-6){return 0.;}
 var t=dot(q,delta)/length_sq;
 switch params.shape{
  case 1u:{t=length(q)/len;}
  case 2u:{let tau=6.283185307179586;t=((atan2(q.y,q.x)-atan2(delta.y,delta.x))%tau+tau)%tau/tau;}
  case 3u:{t=abs(t);}
  case 4u:{let u=delta/len;let v=vec2(-u.y,u.x);t=(abs(dot(q,u))+abs(dot(q,v)))/len;}
  default:{}
 }
 return clamp(t,0.,1.);
}
@compute @workgroup_size(8,8)
fn apply_gradient(@builtin(global_invocation_id) id:vec3<u32>){
 let p=id.xy+params.origin;let local=vec2<i32>(id.xy);let before=textureLoad(base,local,0);
 if(any(p<params.lower)||any(p>=params.upper)){textureStore(output,local,before);return;}
 var w=1.;
 if(params.mask_mode==1u){let i=id.y*256u+id.x;w=f32((mask[i/4u]>>(8u*(i%4u)))&255u)/255.;}
 if(w<=0.){textureStore(output,local,before);return;}
 let t=gradient_t(vec2<f32>(p)+vec2<f32>(0.5));
 var src=textureSampleLevel(ramp,ramp_sampler,vec2(t,0.5),0.);
 if(params.dither==1u){
  let table=array<f32,16>(0.,8.,2.,10.,12.,4.,14.,6.,3.,11.,1.,9.,15.,7.,13.,5.);
  let d=(table[(p.y&3u)*4u+(p.x&3u)]/16.-0.5)/255.;
  src=vec4(clamp(src.rgb+vec3(d),vec3(0.),vec3(1.)),src.a);
 }
 if(src.a*params.opacity*w<=0.0001){textureStore(output,local,before);return;}
 textureStore(output,local,composite_pixel(before,vec4(src.rgb*src.a,src.a),params.mode,params.opacity*w,p));
}
