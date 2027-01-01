struct Params {
    tile_origin: vec2<f32>,
    document_origin: vec2<f32>,
    target_size: vec2<f32>,
    zoom: f32,
    opacity: f32,
}
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: Params;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let corners = array<vec2<f32>, 6>(
        vec2<f32>(0,0), vec2<f32>(1,0), vec2<f32>(0,1),
        vec2<f32>(0,1), vec2<f32>(1,0), vec2<f32>(1,1)
    );
    let document = params.tile_origin + corners[index] * 256.0;
    let screen = (document - params.document_origin) * params.zoom;
    let normalized = screen / params.target_size;
    return vec4<f32>(normalized.x * 2.0 - 1.0, 1.0 - normalized.y * 2.0, 0, 1);
}
@fragment
fn fs(@builtin(position) screen: vec4<f32>) -> @location(0) vec4<f32> {
    let document = screen.xy / params.zoom + params.document_origin;
    let local = vec2<i32>(floor(document - params.tile_origin));
    return textureLoad(source, clamp(local, vec2<i32>(0), vec2<i32>(255)), 0) * params.opacity;
}
