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

fn straight(p: vec4<f32>) -> vec3<f32> {
    if p.a <= 0.0 { return vec3<f32>(0.0); }
    return clamp(p.rgb / p.a, vec3<f32>(0.0), vec3<f32>(1.0));
}
fn color_burn(d:vec3<f32>,s:vec3<f32>)->vec3<f32>{
    let burned=max(vec3<f32>(0.0),1.0-(1.0-d)/max(vec3<f32>(0.0001),s));
    return select(select(burned,vec3<f32>(0.0),s<=vec3<f32>(0.0001)),vec3<f32>(1.0),d>=vec3<f32>(0.9999));
}
fn color_dodge(d:vec3<f32>,s:vec3<f32>)->vec3<f32>{
    return select(min(vec3<f32>(1.0),d/max(vec3<f32>(0.0001),1.0-s)),vec3<f32>(1.0),s>=vec3<f32>(0.9999));
}
fn rgb_sum(c:vec3<f32>)->f32{return c.r+c.g+c.b;}
fn rgb_to_hsl(c:vec3<f32>)->vec3<f32>{
    let cmax=max(max(c.r,c.g),c.b);
    let cmin=min(min(c.r,c.g),c.b);
    let delta=cmax-cmin;
    let l=(cmax+cmin)*0.5;
    if delta<=0.0001 {return vec3<f32>(0.0,0.0,l);}
    let s=delta/max(0.0001,1.0-abs(2.0*l-1.0));
    var h:f32;
    if cmax==c.r {h=(c.g-c.b)/delta+select(0.0,6.0,c.g<c.b);}
    else if cmax==c.g {h=(c.b-c.r)/delta+2.0;}
    else {h=(c.r-c.g)/delta+4.0;}
    return vec3<f32>(h/6.0,s,l);
}
fn hue_to_rgb(p:f32,q:f32,t_value:f32)->f32{
    var t=t_value;
    if t<0.0 {t+=1.0;} if t>1.0 {t-=1.0;}
    if t<1.0/6.0 {return p+(q-p)*6.0*t;}
    if t<0.5 {return q;}
    if t<2.0/3.0 {return p+(q-p)*(2.0/3.0-t)*6.0;}
    return p;
}
fn hsl_to_rgb(c:vec3<f32>)->vec3<f32>{
    let h=c.x;let s=c.y;let l=c.z;
    if s<=0.0001 {return vec3<f32>(l);}
    let q=select(l*(1.0+s),l+s-l*s,l>=0.5);
    let p=2.0*l-q;
    return vec3<f32>(hue_to_rgb(p,q,h+1.0/3.0),hue_to_rgb(p,q,h),hue_to_rgb(p,q,h-1.0/3.0));
}
fn lum(c:vec3<f32>)->f32{return c.r*0.3+c.g*0.59+c.b*0.11;}
fn set_lum(c:vec3<f32>,target_luma:f32)->vec3<f32>{
    var out=c+vec3<f32>(target_luma-lum(c));
    let l=lum(out);
    let n=min(min(out.r,out.g),out.b);
    let x=max(max(out.r,out.g),out.b);
    if n<0.0 {out=l+((out-l)*l)/max(0.0001,l-n);}
    if x>1.0 {out=l+((out-l)*(1.0-l))/max(0.0001,x-l);}
    return clamp(out,vec3<f32>(0.0),vec3<f32>(1.0));
}
fn overlap(d:vec3<f32>,s:vec3<f32>)->vec3<f32>{
    switch params.mode {
        case 1u: {return d*s;}
        case 2u: {return vec3<f32>(1.0)-(vec3<f32>(1.0)-d)*(vec3<f32>(1.0)-s);}
        case 3u: {return select(1.0-2.0*(1.0-d)*(1.0-s),2.0*d*s,d<vec3<f32>(0.5));}
        case 4u: {return min(d,s);}
        case 5u: {return max(d,s);}
        case 6u: {return abs(d-s);}
        case 7u: {return d+s-2.0*d*s;}
        case 8u: {return select(1.0-2.0*(1.0-d)*(1.0-s),2.0*d*s,s<vec3<f32>(0.5));}
        case 9u: {
            let g=select(((16.0*d-12.0)*d+4.0)*d,sqrt(d),d>vec3<f32>(0.25));
            return select(d+(2.0*s-1.0)*(g-d),d-(1.0-2.0*s)*d*(1.0-d),s<=vec3<f32>(0.5));
        }
        case 10u: {return color_burn(d,s);}
        case 11u: {return color_dodge(d,s);}
        case 12u: {return clamp(d+s-1.0,vec3<f32>(0.0),vec3<f32>(1.0));}
        case 13u: {return clamp(d+s,vec3<f32>(0.0),vec3<f32>(1.0));}
        case 14u: {return select(color_dodge(d,2.0*(s-0.5)),color_burn(d,2.0*s),s<=vec3<f32>(0.5));}
        case 15u: {return clamp(d+2.0*s-1.0,vec3<f32>(0.0),vec3<f32>(1.0));}
        case 16u: {return select(max(d,2.0*s-1.0),min(d,2.0*s),s<=vec3<f32>(0.5));}
        case 17u: {return max(vec3<f32>(0.0),d-s);}
        case 18u: {return select(clamp(d/max(vec3<f32>(0.0001),s),vec3<f32>(0.0),vec3<f32>(1.0)),vec3<f32>(1.0),s<=vec3<f32>(0.0001));}
        case 19u: {
            let vivid=select(color_dodge(d,2.0*(s-0.5)),color_burn(d,2.0*s),s<=vec3<f32>(0.5));
            return select(vec3<f32>(0.0),vec3<f32>(1.0),vivid>=vec3<f32>(0.5));
        }
        case 20u: {return select(d,s,rgb_sum(s)<rgb_sum(d));}
        case 21u: {return select(d,s,rgb_sum(s)>rgb_sum(d));}
        case 22u: {let dh=rgb_to_hsl(d);let sh=rgb_to_hsl(s);return hsl_to_rgb(vec3<f32>(sh.x,dh.y,dh.z));}
        case 23u: {let dh=rgb_to_hsl(d);let sh=rgb_to_hsl(s);return hsl_to_rgb(vec3<f32>(dh.x,sh.y,dh.z));}
        case 24u: {return set_lum(s,lum(d));}
        case 25u: {return set_lum(d,lum(s));}
        default: {return s;}
    }
}
fn dissolve_alpha(alpha:f32,xy:vec2<u32>)->f32{
    if alpha<=0.0001 {return 0.0;}
    if alpha>=0.9999 {return 1.0;}
    let n=xy.x*1973u+xy.y*9277u+89173u;
    let m=(n<<13u)^n;
    let t=m*(m*m*15731u+789221u)+1376312589u;
    let noise=f32(t&0x00ffffffu)/16777215.0;
    return clamp(select(1.0-2.0*(1.0-alpha)*(1.0-noise),2.0*alpha*noise,alpha<0.5),0.0,1.0);
}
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
    let da=clamp(d.a,0.0,1.0);
    var sa=clamp(s.a,0.0,1.0)*params.opacity;
    if params.mode==26u {sa=dissolve_alpha(sa,vec2<u32>(params.origin_x,params.origin_y)+id.xy);}
    let dc=straight(d);
    if sa<=0.0001 {
        textureStore(output_tile,coord,vec4<f32>(dc*da,da));
        return;
    }
    let sc=straight(s);
    let a=sa+da*(1.0-sa);
    if a<=0.0001 {
        textureStore(output_tile,coord,vec4<f32>(0.0));
        return;
    }
    let mixed=select(overlap(dc,sc),sc,da<=0.5/255.0);
    let rgb=sc*sa*(1.0-da)+dc*da*(1.0-sa)+mixed*sa*da;
    textureStore(output_tile,coord,vec4<f32>(clamp(rgb,vec3<f32>(0.0),vec3<f32>(a)),a));
}