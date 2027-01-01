struct Dab {
    center: vec2<f32>,
    radius: f32,
    hardness: f32,
    flow: f32,
    ceiling: f32,
    half_dims: vec2<f32>,
    inv_half_dims: vec2<f32>,
    effective_radius: f32,
    _pad: f32,
}
// Static tip subset of computeTextureBrush.wgsl. Shared ordered alpha
// darken and final premultiplied writeback remain in round.wgsl.
struct TipParams {
    inverse_rotation: vec2<f32>,
    roundness: f32,
    _pad: f32,
}
@group(0) @binding(6) var tip_texture: texture_2d<f32>;
@group(0) @binding(7) var tip_sampler: sampler;
@group(0) @binding(8) var<uniform> tip: TipParams;

fn compute_lod(dims:vec2<f32>,half_dims:vec2<f32>)->f32 {
    let ratio=min(dims.x/max(1.0,2.0*half_dims.x),dims.y/max(1.0,2.0*half_dims.y));
    return select(0.0,max(0.0,log2(ratio)-0.5),ratio>=1.5);
}
fn tip_mask(center:vec2<f32>,dab:Dab)->f32 {
    let offset=center-dab.center;
    if(length(offset)>dab.effective_radius+1.0){return 0.0;}
    let c=tip.inverse_rotation.x;
    let s=tip.inverse_rotation.y;
    let rotated=vec2<f32>(offset.x*c-offset.y*s,offset.x*s+offset.y*c);
    let uv=(rotated*dab.inv_half_dims+vec2<f32>(1.0))*0.5;
    let inside=all(uv>=vec2<f32>(0.0))&&all(uv<=vec2<f32>(1.0));
    if(dab.radius<3.0){
        let dist=length(vec2<f32>(rotated.x,rotated.y/max(tip.roundness,0.01)));
        let sigma=max(min(dab.half_dims.x,dab.half_dims.y),0.5)*1.2;
        var alpha=exp(-(dist*dist)/(2.0*sigma*sigma));
        if(dab.radius>=1.5 && inside){
            let lod=compute_lod(vec2<f32>(textureDimensions(tip_texture)),dab.half_dims);
            let mask=textureSampleLevel(tip_texture,tip_sampler,uv,lod).r;
            alpha=mix(alpha,mask,(dab.radius-1.5)/1.5);
        }
        return min(1.0,alpha);
    }
    if(!inside){return 0.0;}
    let lod=compute_lod(vec2<f32>(textureDimensions(tip_texture)),dab.half_dims);
    return textureSampleLevel(tip_texture,tip_sampler,uv,lod).r;
}
