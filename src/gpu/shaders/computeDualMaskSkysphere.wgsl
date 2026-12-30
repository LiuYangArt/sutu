// ============================================================================
// Compute Dual Mask Shader - Skysphere Projective Secondary Mask
// ============================================================================

struct DabData {
  center_x: f32,
  center_y: f32,
  radius: f32,
  hardness: f32,
  color_r: f32,
  color_g: f32,
  color_b: f32,
  dab_opacity: f32,
  flow: f32,
  roundness: f32,
  angle_cos: f32,
  angle_sin: f32,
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

struct SkysphereProjectionUniforms {
  cos_yaw: f32,
  sin_yaw: f32,
  cos_pitch: f32,
  sin_pitch: f32,
  tan_half_fov: f32,
  aspect: f32,
  doc_w: f32,
  doc_h: f32,
  surface_w: f32,
  surface_h: f32,
  _pad0: f32,
  _pad1: f32,
};

struct SkysphereProjectionResult {
  surf: vec2<f32>,
  visible: bool,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> dabs: array<DabData>;
@group(0) @binding(2) var input_tex: texture_2d<f32>;
@group(0) @binding(3) var output_tex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var<storage, read> gaussian_table: array<f32>;
@group(0) @binding(5) var<uniform> sky_projection: SkysphereProjectionUniforms;

const MAX_SHARED_DABS: u32 = 128u;
var<workgroup> shared_dabs: array<DabData, MAX_SHARED_DABS>;
var<workgroup> shared_dab_count: u32;

fn erf_approx(x: f32) -> f32 {
  let sign_x = sign(x);
  let ax = abs(x);
  let MAX_VAL = 4.0;
  let SCALE = 256.0;

  if (ax >= MAX_VAL) {
    return sign_x;
  }

  let idx = ax * SCALE;
  let i = u32(idx);
  let frac = fract(idx);
  return sign_x * mix(gaussian_table[i], gaussian_table[i + 1u], frac);
}

fn calculate_effective_radius(radius: f32, hardness: f32) -> f32 {
  if (radius < 2.0) {
    return max(1.5, radius + 1.0);
  }
  if (hardness >= 0.99) {
    return radius * 1.1;
  }
  let geometric_fade = (1.0 - hardness) * 2.5;
  return radius * max(1.1, 1.0 + geometric_fade);
}

fn compute_ellipse_distance(pixel: vec2<f32>, dab: DabData) -> f32 {
  let offset = pixel - vec2<f32>(dab.center_x, dab.center_y);
  let rotated = vec2<f32>(
    offset.x * dab.angle_cos - offset.y * dab.angle_sin,
    offset.x * dab.angle_sin + offset.y * dab.angle_cos
  );
  return length(vec2<f32>(rotated.x, rotated.y / max(0.01, dab.roundness)));
}

fn compute_mask(dist: f32, radius: f32, hardness: f32) -> f32 {
  if (radius < 1.5) {
    let sigma = max(0.5, radius * 0.75);
    return exp(-(dist * dist) / (2.0 * sigma * sigma));
  }

  if (hardness >= 0.99 && radius >= 1.5) {
    let sharp_alpha = 1.0 - smoothstep(radius - 0.5, radius + 0.5, dist);
    if (hardness >= 0.999) {
      return sharp_alpha;
    }
    let base_sigma = max(0.5, radius * 0.75);
    let sigma = base_sigma * max(0.1, 1.0 - hardness);
    let soft_alpha = exp(-(dist * dist) / (2.0 * sigma * sigma));
    let blend = (radius - 1.5) / 1.5;
    return mix(soft_alpha, sharp_alpha, blend * hardness);
  }

  let safe_fade = max(1e-6, min(2.0, (1.0 - hardness) * 2.0));
  let SQRT_2 = 1.41421356;
  let center = (2.5 * (6761.0 * safe_fade - 10000.0)) / (SQRT_2 * 6761.0 * safe_fade);
  let alphafactor = 1.0 / (2.0 * erf_approx(center));
  let distfactor = (SQRT_2 * 12500.0) / (6761.0 * safe_fade * radius);
  let scaled_dist = dist * distfactor;
  return saturate(alphafactor * (erf_approx(scaled_dist + center) - erf_approx(scaled_dist - center)));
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

fn positive_modulo_f32(value: f32, modulo: f32) -> f32 {
  return value - floor(value / modulo) * modulo;
}

fn project_doc_to_image_plane(doc_pixel: vec2<f32>) -> SkysphereProjectionResult {
  let render_scale = f32(uniforms.canvas_size.x) / max(sky_projection.doc_w, 1.0);
  let logical_doc_pixel = doc_pixel / max(render_scale, 0.0001);
  let u = positive_modulo_f32(logical_doc_pixel.x / max(sky_projection.doc_w, 1.0), 1.0);
  let v = clamp(logical_doc_pixel.y / max(sky_projection.doc_h, 1.0), 0.0, 1.0);
  let phi = (u - 0.5) * 6.28318530718;
  let theta = v * 3.14159265359;
  let sin_theta = sin(theta);
  let dir = vec3<f32>(sin_theta * sin(phi), cos(theta), sin_theta * cos(phi));

  let yaw_x = dir.x * sky_projection.cos_yaw - dir.z * sky_projection.sin_yaw;
  let yaw_z = dir.x * sky_projection.sin_yaw + dir.z * sky_projection.cos_yaw;
  let view_y = dir.y * sky_projection.cos_pitch + yaw_z * sky_projection.sin_pitch;
  let view_z = -dir.y * sky_projection.sin_pitch + yaw_z * sky_projection.cos_pitch;

  let ndc_x = yaw_x / (sky_projection.tan_half_fov * sky_projection.aspect * view_z);
  let ndc_y = view_y / (sky_projection.tan_half_fov * view_z);
  let surf = vec2<f32>(
    (ndc_x + 1.0) * 0.5 * sky_projection.surface_w * render_scale,
    (1.0 - ndc_y) * 0.5 * sky_projection.surface_h * render_scale
  );
  let visible = view_z > 0.0 && ndc_x >= -1.0 && ndc_x <= 1.0 && ndc_y >= -1.0 && ndc_y <= 1.0;
  return SkysphereProjectionResult(surf, visible);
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

  let pixel = vec2<f32>(f32(pixel_x) + 0.5, f32(pixel_y) + 0.5);
  let projected = project_doc_to_image_plane(pixel);
  if (!projected.visible) {
    textureStore(output_tex, pixel_coord, vec4<f32>(mask_value, 0.0, 0.0, 0.0));
    return;
  }

  for (var i = 0u; i < shared_dab_count; i++) {
    let dab = shared_dabs[i];
    let effective_radius = calculate_effective_radius(dab.radius, dab.hardness);
    if (distance(projected.surf, vec2<f32>(dab.center_x, dab.center_y)) > effective_radius) {
      continue;
    }

    let dist = compute_ellipse_distance(projected.surf, dab);
    let mask = compute_mask(dist, dab.radius, dab.hardness);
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
