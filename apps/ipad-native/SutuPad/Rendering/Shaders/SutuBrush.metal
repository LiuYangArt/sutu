#include <metal_stdlib>
using namespace metal;

struct BrushSampleUniform {
    float2 position;
    float pressure;
    float size;
    float opacity;
    float flow;
    float3 color;
};

struct BrushUniforms {
    float2 canvasSize;
    float2 tileOrigin;
    float2 tileSize;
    uint sampleCount;
};

struct PresentUniforms {
    float2 canvasSize;
    float2 drawableSize;
    float zoom;
    float2 offset;
};

struct TileCompositeUniforms {
    float2 canvasSize;
    float2 tileOrigin;
    float2 tileSize;
    float opacity;
};

struct StrokeCommitUniforms {
    float opacity;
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

fragment float4 tileCompositeFragment(
    PresentVertexOut in [[stage_in]],
    constant TileCompositeUniforms& uniforms [[buffer(1)]],
    texture2d<float> tileTexture [[texture(0)]])
{
    constexpr sampler tileSampler(address::clamp_to_edge, filter::nearest);
    float4 color = tileTexture.sample(tileSampler, in.uv);
    float opacity = clamp(uniforms.opacity, 0.0, 1.0);
    float alpha = color.a * opacity;
    return float4(color.rgb * alpha, alpha);
}

fragment float4 tileClearFragment(PresentVertexOut in [[stage_in]], constant TileCompositeUniforms& uniforms [[buffer(1)]])
{
    return float4(1.0, 1.0, 1.0, 1.0);
}

fragment float4 strokeCompositeFragment(
    PresentVertexOut in [[stage_in]],
    constant TileCompositeUniforms& uniforms [[buffer(1)]],
    texture2d<float> tileTexture [[texture(0)]])
{
    constexpr sampler tileSampler(address::clamp_to_edge, filter::nearest);
    float4 color = tileTexture.sample(tileSampler, in.uv);
    float opacity = clamp(uniforms.opacity, 0.0, 1.0);
    float alpha = color.a * opacity;
    return float4(color.rgb * alpha, alpha);
}

static float4 alphaDarkenBlend(float4 dst, float3 srcColor, float srcAlpha, float ceiling)
{
    float effectiveCeiling = max(dst.a, ceiling);
    float alphaHeadroom = effectiveCeiling - dst.a;

    if (alphaHeadroom <= 0.001) {
        if (srcAlpha > 0.001 && dst.a > 0.001) {
            float3 rgb = dst.rgb + (srcColor - dst.rgb) * srcAlpha;
            return float4(rgb, dst.a);
        }
        return dst;
    }

    float newAlpha = min(1.0, dst.a + alphaHeadroom * srcAlpha);
    float3 newRgb = dst.a > 0.001 ? dst.rgb + (srcColor - dst.rgb) * srcAlpha : srcColor;
    return float4(newRgb, newAlpha);
}

kernel void brushCompute(
    texture2d<float, access::read> tileTexture [[texture(0)]],
    texture2d<float, access::write> outTexture [[texture(1)]],
    constant BrushUniforms& uniforms [[buffer(0)]],
    constant BrushSampleUniform* samples [[buffer(1)]],
    uint2 gid [[thread_position_in_grid]])
{
    if (gid.x >= outTexture.get_width() || gid.y >= outTexture.get_height()) {
        return;
    }

    float4 color = tileTexture.read(gid);
    float2 pixel = uniforms.tileOrigin + float2(gid) + 0.5;

    for (uint i = 0; i < uniforms.sampleCount; i++) {
        BrushSampleUniform sample = samples[i];
        float radius = max(1.0, sample.size * 0.5);
        float2 local = (pixel - sample.position) / radius;
        float distanceFromCenter = length(local);
        if (distanceFromCenter > 1.0) {
            continue;
        }

        float mask = smoothstep(1.0, 0.72, distanceFromCenter);
        // Match the desktop GPU brush: flow controls per-dab accumulation, opacity is the alpha ceiling.
        float srcAlpha = mask * clamp(sample.flow, 0.0, 1.0);
        float ceiling = clamp(sample.opacity, 0.0, 1.0);
        color = alphaDarkenBlend(color, sample.color, srcAlpha, ceiling);
    }

    outTexture.write(color, gid);
}

kernel void strokeCommitCompute(
    texture2d<float, access::read> layerTexture [[texture(0)]],
    texture2d<float, access::read> strokeTexture [[texture(1)]],
    texture2d<float, access::write> outTexture [[texture(2)]],
    constant StrokeCommitUniforms& uniforms [[buffer(0)]],
    uint2 gid [[thread_position_in_grid]])
{
    if (gid.x >= outTexture.get_width() || gid.y >= outTexture.get_height()) {
        return;
    }

    float4 dst = layerTexture.read(gid);
    float4 src = strokeTexture.read(gid);
    float srcAlpha = clamp(src.a * uniforms.opacity, 0.0, 1.0);
    if (srcAlpha <= 0.0001) {
        outTexture.write(dst, gid);
        return;
    }

    float dstAlpha = dst.a;
    float outAlpha = srcAlpha + dstAlpha * (1.0 - srcAlpha);
    float3 outRgb = float3(0.0);
    if (outAlpha > 0.0001) {
        outRgb = (src.rgb * srcAlpha + dst.rgb * dstAlpha * (1.0 - srcAlpha)) / outAlpha;
    }

    outTexture.write(float4(clamp(outRgb, 0.0, 1.0), outAlpha), gid);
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
    float2 drawableOffset = float2(
        uniforms.offset.x / max(uniforms.drawableSize.x, 1.0) * 2.0,
        -uniforms.offset.y / max(uniforms.drawableSize.y, 1.0) * 2.0
    );
    PresentVertexOut out;
    out.position = float4(local * extent * uniforms.zoom + drawableOffset, 0.0, 1.0);
    out.uv = float2((local.x + 1.0) * 0.5, (1.0 - local.y) * 0.5);
    return out;
}

fragment float4 presentFragment(PresentVertexOut in [[stage_in]], texture2d<float> canvasTexture [[texture(0)]])
{
    constexpr sampler canvasSampler(address::clamp_to_edge, filter::linear);
    return canvasTexture.sample(canvasSampler, in.uv);
}
