// ============================================================================
// Compute Dual Texture Mask Shader - Secondary Brush Mask Accumulation (Texture)
// ============================================================================
//
// Outputs a single-channel mask (stored in .r) using Alpha Darken accumulation.
// Matches CPU TextureMaskCache + StrokeAccumulator.stampSecondaryDab().
// ============================================================================

// Total: 16 floats = 64 bytes per dab (matches textureDabPacker.ts)
struct TextureDabData {
  center_x: f32,
  center_y: f32,
  size: f32,
  roundness: f32,
  cos_neg_angle: f32,
  sin_neg_angle: f32,
  color_r: f32,
  color_g: f32,
  color_b: f32,
  dab_opacity: f32,
  flow: f32,
  half_width: f32,
  half_height: f32,
  inv_half_width: f32,
  inv_half_height: f32,
  effective_radius: f32,
};

struct Uniforms {
  bbox_offset: vec2<u32>,
  bbox_size: vec2<u32>,
  canvas_size: vec2<u32>,
  dab_count: u32,
  padding: u32,
  tex_origin: vec2<u32>,
  _tex_pad: vec2<u32>,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> dabs: array<TextureDabData>;
@group(0) @binding(2) var input_tex: texture_2d<f32>;
@group(0) @binding(3) var output_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var brush_texture: texture_2d<f32>;
@group(0) @binding(5) var brush_sampler: sampler;

const MAX_SHARED_DABS: u32 = 128u;
var<workgroup> shared_dabs: array<TextureDabData, MAX_SHARED_DABS>;
var<workgroup> shared_dab_count: u32;

fn compute_texture_lod(tex_dims: vec2<f32>, half_width: f32, half_height: f32) -> f32 {
  let min_texels_per_px = min(
    tex_dims.x / max(1.0, 2.0 * half_width),
    tex_dims.y / max(1.0, 2.0 * half_height)
  );
  return select(0.0, max(0.0, log2(min_texels_per_px) - 0.5), min_texels_per_px >= 1.5);
}

fn compute_texture_mask(pixel: vec2<f32>, dab: TextureDabData, tex_dims: vec2<f32>) -> f32 {
  let offset = pixel - vec2<f32>(dab.center_x, dab.center_y);

  let rotated = vec2<f32>(
    offset.x * dab.cos_neg_angle - offset.y * dab.sin_neg_angle,
    offset.x * dab.sin_neg_angle + offset.y * dab.cos_neg_angle
  );

  let radius = dab.size * 0.5;
  let SMALL_BRUSH_THRESHOLD = 3.0;

  if (radius < SMALL_BRUSH_THRESHOLD) {
    let scaled_offset = vec2<f32>(rotated.x, rotated.y / max(dab.roundness, 0.01));
    let dist = length(scaled_offset);

    let min_half_dim = min(dab.half_width, dab.half_height);
    let base_sigma = max(min_half_dim, 0.5);
    let sigma = base_sigma * 1.2;

    var alpha = exp(-(dist * dist) / (2.0 * sigma * sigma));

    if (radius >= 1.5) {
      let normalized = vec2<f32>(rotated.x * dab.inv_half_width, rotated.y * dab.inv_half_height);
      let uv = (normalized + 1.0) * 0.5;

      if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
        let lod = compute_texture_lod(tex_dims, dab.half_width, dab.half_height);
        let tex_mask = textureSampleLevel(brush_texture, brush_sampler, uv, lod).r;
        let blend = (radius - 1.5) / 1.5;
        alpha = mix(alpha, tex_mask, blend);
      }
    }

    return min(1.0, alpha);
  }

  let normalized = vec2<f32>(rotated.x * dab.inv_half_width, rotated.y * dab.inv_half_height);
  let uv = (normalized + 1.0) * 0.5;

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return 0.0;
  }

  let lod = compute_texture_lod(tex_dims, dab.half_width, dab.half_height);
  return textureSampleLevel(brush_texture, brush_sampler, uv, lod).r;
}

fn alpha_darken_mask(dst: f32, src: f32) -> f32 {
  if (src <= 0.001) {
    return dst;
  }
  if (dst >= 0.999) {
    return dst;
  }
  return dst + (1.0 - dst) * src;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_index) local_idx: u32
) {
  let dabs_to_load = min(uniforms.dab_count, MAX_SHARED_DABS);
  if (local_idx == 0u) {
    shared_dab_count = dabs_to_load;
  }
  workgroupBarrier();

  let threads_per_workgroup = 64u;
  var load_idx = local_idx;
  while (load_idx < dabs_to_load) {
    shared_dabs[load_idx] = dabs[load_idx];
    load_idx += threads_per_workgroup;
  }
  workgroupBarrier();

  let local_x = gid.x;
  let local_y = gid.y;

  if (local_x >= uniforms.bbox_size.x || local_y >= uniforms.bbox_size.y) {
    return;
  }

  let pixel_x = uniforms.bbox_offset.x + local_x;
  let pixel_y = uniforms.bbox_offset.y + local_y;

  if (pixel_x >= uniforms.canvas_size.x || pixel_y >= uniforms.canvas_size.y) {
    return;
  }

  let pixel = vec2<f32>(f32(pixel_x) + 0.5, f32(pixel_y) + 0.5);
  let brush_tex_dims = vec2<f32>(textureDimensions(brush_texture, 0));
  let pixel_coord = vec2<i32>(
    i32(pixel_x) - i32(uniforms.tex_origin.x),
    i32(pixel_y) - i32(uniforms.tex_origin.y)
  );
  let input_dims = vec2<i32>(textureDimensions(input_tex));
  let in_input =
    pixel_coord.x >= 0 &&
    pixel_coord.y >= 0 &&
    pixel_coord.x < input_dims.x &&
    pixel_coord.y < input_dims.y;
  var mask_value = select(
    0.0,
    textureLoad(
      input_tex,
      vec2<i32>(
        clamp(pixel_coord.x, 0, max(0, input_dims.x - 1)),
        clamp(pixel_coord.y, 0, max(0, input_dims.y - 1))
      ),
      0
    ).r,
    in_input
  );

  for (var i = 0u; i < shared_dab_count; i++) {
    let dab = shared_dabs[i];
    let dab_center = vec2<f32>(dab.center_x, dab.center_y);
    let dist = distance(pixel, dab_center);
    if (dist > dab.effective_radius + 1.0) {
      continue;
    }

    let mask = compute_texture_mask(pixel, dab, brush_tex_dims);
    if (mask < 0.001) {
      continue;
    }

    mask_value = alpha_darken_mask(mask_value, mask);
    if (mask_value >= 0.999) {
      break;
    }
  }

  textureStore(output_tex, pixel_coord, vec4<f32>(mask_value, 0.0, 0.0, 0.0));
}
