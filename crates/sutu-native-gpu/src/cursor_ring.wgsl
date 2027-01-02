// Screen-space draw-only round/eraser cursor. Annular mesh bounds prevent
// scanning the full viewport for a large brush; fragment coverage is analytic.
struct Params {
    center:vec2<f32>,
    extent:vec2<f32>,
    radius:f32,
    dpi:f32,
    segments:u32,
    pad:u32,
}
@group(0) @binding(0) var<uniform> p:Params;

@vertex
fn vs(@builtin(vertex_index) vertex:u32,@builtin(instance_index) segment:u32)->@builtin(position) vec4<f32>{
    let choices=array<vec2<u32>,6>(
        vec2<u32>(0,0),vec2<u32>(1,0),vec2<u32>(0,1),
        vec2<u32>(0,1),vec2<u32>(1,0),vec2<u32>(1,1));
    let choice=choices[vertex];
    let angle=f32(segment+choice.x)*6.283185307179586/f32(p.segments);
    // More than one pixel margin protects the analytic stroke from the mesh's
    // chord approximation. Works when most of a giant cursor is offscreen.
    let margin=p.dpi*0.75+1.5;
    let r=select(max(0.0,p.radius-margin),p.radius+margin,choice.y==1u);
    let xy=p.center+vec2<f32>(cos(angle),sin(angle))*r;
    let ndc=xy/p.extent*2.0-vec2<f32>(1.0);
    return vec4<f32>(ndc.x,-ndc.y,0.0,1.0);
}
@fragment
fn fs(@builtin(position) xy:vec4<f32>)->@location(0) vec4<f32>{
    let distance=abs(length(xy.xy-p.center)-p.radius);
    let outer=0.9*clamp(p.dpi*0.75+0.5-distance,0.0,1.0);
    let inner=0.8*clamp(p.dpi*0.5+0.5-distance,0.0,1.0);
    if outer<=0.0 && inner<=0.0 {discard;}
    // Black inner stroke over white outer stroke; premultiplied alpha.
    return vec4<f32>(vec3<f32>(outer*(1.0-inner)),inner+outer*(1.0-inner));
}
