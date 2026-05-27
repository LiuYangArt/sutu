#include <metal_stdlib>
using namespace metal;

struct BrushSampleUniform {
    float2 position;
    float pressure;
    float isPredicted;
};

struct BrushUniforms {
    float2 canvasSize;
    float2 tileOrigin;
    float2 tileSize;
    float brushSize;
    float opacity;
};

struct PresentUniforms {
    float2 canvasSize;
    float2 drawableSize;
};

struct TileCompositeUniforms {
    float2 canvasSize;
    float2 tileOrigin;
    float2 tileSize;
};

struct BrushVertexOut {
    float4 position [[position]];
    float2 local;
    float pressure;
    float isPredicted;
};

struct PresentVertexOut {
    float4 position [[position]];
    float2 uv;
};

constant float2 quadCorners[6] = {
    float2(-1.0, -1.0),
    float2( 1.0, -1.0),
    float2(-1.0,  1.0),
    float2( 1.0, -1.0),
    float2( 1.0,  1.0),
    float2(-1.0,  1.0)
};

vertex BrushVertexOut brushVertex(
    uint vertexId [[vertex_id]],
    uint instanceId [[instance_id]],
    constant BrushUniforms& uniforms [[buffer(1)]],
    constant BrushSampleUniform* samples [[buffer(2)]])
{
    BrushSampleUniform sample = samples[instanceId];
    float pressure = clamp(sample.pressure, 0.05, 1.0);
    float radius = max(1.0, uniforms.brushSize * (0.25 + pressure * 0.75));
    float2 local = quadCorners[vertexId];
    float2 pixelPosition = sample.position + local * radius;
    float2 tilePosition = pixelPosition - uniforms.tileOrigin;
    float2 clip = float2(
        tilePosition.x / uniforms.tileSize.x * 2.0 - 1.0,
        1.0 - tilePosition.y / uniforms.tileSize.y * 2.0
    );

    BrushVertexOut out;
    out.position = float4(clip, 0.0, 1.0);
    out.local = local;
    out.pressure = pressure;
    out.isPredicted = sample.isPredicted;
    return out;
}

vertex PresentVertexOut tileCompositeVertex(
    uint vertexId [[vertex_id]],
    constant TileCompositeUniforms& uniforms [[buffer(1)]])
{
    float2 local = quadCorners[vertexId];
    float2 tilePixel = (local + 1.0) * 0.5 * uniforms.tileSize;
    float2 canvasPixel = uniforms.tileOrigin + tilePixel;
    float2 clip = float2(
        canvasPixel.x / uniforms.canvasSize.x * 2.0 - 1.0,
        1.0 - canvasPixel.y / uniforms.canvasSize.y * 2.0
    );

    PresentVertexOut out;
    out.position = float4(clip, 0.0, 1.0);
    out.uv = float2((local.x + 1.0) * 0.5, (local.y + 1.0) * 0.5);
    return out;
}

fragment float4 tileCompositeFragment(PresentVertexOut in [[stage_in]], texture2d<float> tileTexture [[texture(0)]])
{
    constexpr sampler tileSampler(address::clamp_to_edge, filter::nearest);
    return tileTexture.sample(tileSampler, in.uv);
}

fragment float4 brushFragment(BrushVertexOut in [[stage_in]], constant BrushUniforms& uniforms [[buffer(1)]])
{
    float distanceFromCenter = length(in.local);
    if (distanceFromCenter > 1.0) {
        discard_fragment();
    }

    float edge = smoothstep(1.0, 0.72, distanceFromCenter);
    float alpha = edge * uniforms.opacity * (0.2 + in.pressure * 0.8);
    return float4(0.02, 0.018, 0.016, alpha);
}

vertex PresentVertexOut presentVertex(uint vertexId [[vertex_id]], constant PresentUniforms& uniforms [[buffer(1)]])
{
    float canvasAspect = uniforms.canvasSize.x / uniforms.canvasSize.y;
    float drawableAspect = uniforms.drawableSize.x / uniforms.drawableSize.y;
    float2 extent = float2(1.0, 1.0);

    if (drawableAspect > canvasAspect) {
        extent.x = canvasAspect / drawableAspect;
    } else {
        extent.y = drawableAspect / canvasAspect;
    }

    float2 local = quadCorners[vertexId];
    PresentVertexOut out;
    out.position = float4(local * extent, 0.0, 1.0);
    out.uv = float2((local.x + 1.0) * 0.5, (1.0 - local.y) * 0.5);
    return out;
}

fragment float4 presentFragment(PresentVertexOut in [[stage_in]], texture2d<float> canvasTexture [[texture(0)]])
{
    constexpr sampler canvasSampler(address::clamp_to_edge, filter::linear);
    return canvasTexture.sample(canvasSampler, in.uv);
}
