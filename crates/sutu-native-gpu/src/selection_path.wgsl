struct View { extent:vec2<f32>, pad:vec2<f32> }
@group(0) @binding(0) var<uniform> viewport:View;
struct Out { @builtin(position) pos:vec4<f32>, @location(0) distance:f32 }
@vertex fn vs(@builtin(vertex_index) i:u32,@location(0) line:vec4<f32>)->Out {
    let corners=array<vec2<f32>,6>(vec2(0.,-1.),vec2(1.,-1.),vec2(1.,1.),vec2(0.,-1.),vec2(1.,1.),vec2(0.,1.));
    let delta=line.zw-line.xy;
    let len=max(length(delta),0.001);
    let dir=delta/len;
    let side=vec2(-dir.y,dir.x);
    let corner=corners[i];
    let p=line.xy+delta*corner.x+side*corner.y*0.65;
    var o:Out;
    o.pos=vec4(p.x/viewport.extent.x*2.-1.,1.-p.y/viewport.extent.y*2.,0.,1.);
    o.distance=corner.x*len+abs(line.x)+abs(line.y);
    return o;
}
@fragment fn fs(input:Out)->@location(0) vec4<f32>{
    let v=select(0.,1.,u32(input.distance/4.)%2u==0u);
    return vec4(v,v,v,1.);
}
