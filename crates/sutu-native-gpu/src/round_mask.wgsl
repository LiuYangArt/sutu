struct Dab {
    center: vec2<f32>,
    radius: f32,
    hardness: f32,
    flow: f32,
    ceiling: f32,
    half_dims: vec2<f32>,
}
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

fn tip_mask(center:vec2<f32>,dab:Dab)->f32 {
    let delta = center-dab.center;
    let ratio = bitcast<f32>(params.operation.y);
    if (ratio == 1.0) { return mask_at(length(delta),dab.radius,dab.hardness); }
    let c = bitcast<f32>(params.operation.z);
    let s = bitcast<f32>(params.operation.w);
    let local = vec2<f32>(delta.x*c-delta.y*s, (delta.x*s+delta.y*c)/ratio);
    return mask_at(length(local),dab.radius,dab.hardness);
}
