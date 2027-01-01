// Source and backdrop are immutable numeric premultiplied RGBA16F tiles.
// Alpha-only coverage and overlapping blend match the old Sutu CPU oracle.
struct Params {
    mode: u32,
    opacity: f32,
    valid_extent: vec2<u32>,
    reset: u32,
    padding0:u32,
    padding1:u32,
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
        default: {return s;}
    }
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
    let sa=clamp(s.a,0.0,1.0)*params.opacity;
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