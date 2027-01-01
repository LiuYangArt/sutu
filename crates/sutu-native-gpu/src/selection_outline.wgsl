struct Outline {
    lo: vec2<f32>,
    hi: vec2<f32>,
    extent: vec2<f32>,
    padding: vec2<f32>,
}
@group(0) @binding(0) var<uniform> outline: Outline;

@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) edge: u32) -> @builtin(position) vec4<f32> {
    let uv = array<vec2<f32>,6>(
        vec2<f32>(0,0), vec2<f32>(1,0), vec2<f32>(0,1),
        vec2<f32>(0,1), vec2<f32>(1,0), vec2<f32>(1,1)
    );
    let lo = outline.lo;
    let hi = outline.hi;
    var a = lo;
    var b = hi;
    // Four one-physical-pixel strips, rendered only on the actual edges.
    switch edge {
        case 0u: { b.y = min(hi.y, lo.y + 1.0); }
        case 1u: { a.y = max(lo.y, hi.y - 1.0); }
        case 2u: { b.x = min(hi.x, lo.x + 1.0); }
        default: { a.x = max(lo.x, hi.x - 1.0); }
    }
    let p = mix(a, b, uv[vertex]);
    let ndc = p / outline.extent * 2.0 - vec2<f32>(1.0);
    return vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    let dash = (u32(floor((p.x + p.y) / 4.0)) & 1u);
    return vec4<f32>(vec3<f32>(f32(dash)), 1.0);
}