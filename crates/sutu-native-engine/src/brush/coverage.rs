//! Constant RGB round-tip reference matching the old computeBrush.wgsl
//! hard AA, soft Gaussian mask and alpha-darken scratch ceiling. A completed
//! stroke applies opacity once to the existing premultiplied document pixel.
use super::{BrushRecipe, RoundDab};

pub const HARD_BRUSH_THRESHOLD: f32 = 0.99;
pub const SOFT_MASK_MAX_EXTENT: f32 = 1.8;
const SOFT_MASK_EXPONENT: f32 = 2.3;
const SOFT_MASK_FEATHER_WIDTH: f32 = 0.3;

fn smoothstep(lo: f32, hi: f32, v: f32) -> f32 {
    let t = ((v - lo) / (hi - lo)).clamp(0., 1.);
    t * t * (3. - 2. * t)
}
pub fn effective_radius(radius: f32, hardness: f32) -> f32 {
    if radius < 2. {
        (radius + 1.).max(1.5)
    } else if hardness >= HARD_BRUSH_THRESHOLD {
        radius * 1.1
    } else {
        radius * SOFT_MASK_MAX_EXTENT
    }
}
pub fn round_mask(distance: f32, radius: f32, hardness: f32) -> f32 {
    if distance > effective_radius(radius, hardness) {
        return 0.;
    }
    if hardness >= HARD_BRUSH_THRESHOLD {
        return 1. - smoothstep(radius - 0.5, radius + 0.5, distance);
    }
    let n = distance / radius.max(1e-6);
    if n > SOFT_MASK_MAX_EXTENT {
        return 0.;
    }
    if n <= hardness {
        return 1.;
    }
    let t = (n - hardness) / (1. - hardness).max(1e-6);
    let mut a = (-SOFT_MASK_EXPONENT * t * t).exp();
    let feather = (SOFT_MASK_MAX_EXTENT - SOFT_MASK_FEATHER_WIDTH).max(1.);
    if n > feather {
        a *= 1. - smoothstep(feather, SOFT_MASK_MAX_EXTENT, n);
    }
    a.clamp(0., 1.)
}
/// Pixel center, not its upper-left integer corner. The old shader uses
/// a constant source color for this Class A subset; only scratch alpha varies.
pub fn dab_mask(pixel: [u32; 2], dab: RoundDab) -> f32 {
    let dx = pixel[0] as f32 + 0.5 - dab.position[0] as f32;
    let dy = pixel[1] as f32 + 0.5 - dab.position[1] as f32;
    round_mask(
        (dx * dx + dy * dy).sqrt(),
        dab.attributes.radius as f32,
        dab.attributes.hardness as f32,
    )
}
fn shaped_dab_mask(recipe: &BrushRecipe, pixel: [u32; 2], dab: RoundDab) -> f32 {
    if recipe.tip_roundness() == 1. {
        return dab_mask(pixel, dab);
    }
    let dx = pixel[0] as f32 + 0.5 - dab.position[0] as f32;
    let dy = pixel[1] as f32 + 0.5 - dab.position[1] as f32;
    let [c, s] = recipe.tip_inverse_rotation();
    let x = dx * c - dy * s;
    let y = (dx * s + dy * c) / recipe.tip_roundness() as f32;
    round_mask(
        (x * x + y * y).sqrt(),
        dab.attributes.radius as f32,
        dab.attributes.hardness as f32,
    )
}
pub fn alpha_darken(alpha: f32, mask: f32, flow: f32, ceiling: f32) -> f32 {
    if mask < 0.001 {
        return alpha;
    }
    let headroom = ceiling.max(alpha) - alpha;
    if headroom <= 0.001 {
        return alpha;
    }
    (alpha + headroom * mask * flow).min(1.)
}
pub fn round_pixel(
    recipe: &BrushRecipe,
    dabs: impl IntoIterator<Item = RoundDab>,
    pixel: [u32; 2],
    dst: [f32; 4],
) -> [f32; 4] {
    let mut scratch = 0.;
    for dab in dabs {
        scratch = alpha_darken(
            scratch,
            recipe.static_tip().map_or_else(
                || shaped_dab_mask(recipe, pixel, dab),
                |tip| tip.mask(pixel, dab),
            ),
            dab.attributes.flow as f32,
            dab.attributes.ceiling as f32,
        );
    }
    let a = scratch * recipe.settings().opacity as f32;
    if a == 0. {
        return dst;
    }
    if recipe.composite() == super::StrokeComposite::TransparentErase {
        // Legacy tileComposite stores straight RGB and reduces alpha; on
        // a premultiplied root all four channels must be attenuated together.
        return if a <= 0.0001 {
            dst
        } else {
            dst.map(|v| v * (1. - a))
        };
    }
    let color = recipe.settings().color.map(|v| f32::from(v) / 255.);
    [
        color[0] * a + dst[0] * (1. - a),
        color[1] * a + dst[1] * (1. - a),
        color[2] * a + dst[2] * (1. - a),
        a + dst[3] * (1. - a),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brush::{PressureLut, RoundBrushSettings};

    #[test]
    fn ellipse_uses_old_short_axis_spacing_and_inverse_rotation() {
        let round =
            BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear()).unwrap();
        let horizontal = round.clone().with_tip_geometry(0.25, 0.).unwrap();
        let vertical = horizontal
            .clone()
            .with_tip_geometry(0.25, std::f64::consts::FRAC_PI_2)
            .unwrap();
        let dab = RoundDab {
            position: [20.5, 20.5],
            pressure: 1.,
            time_us: 0,
            attributes: round.dab_at(1.),
        };
        assert_eq!(horizontal.spacing_at(1.), 1.25);
        assert_eq!(round_pixel(&horizontal, [dab], [27, 20], [0.; 4])[3], 1.);
        assert_eq!(round_pixel(&horizontal, [dab], [20, 27], [0.; 4])[3], 0.);
        assert_eq!(round_pixel(&vertical, [dab], [27, 20], [0.; 4])[3], 0.);
        assert_eq!(round_pixel(&vertical, [dab], [20, 27], [0.; 4])[3], 1.);
        assert_eq!(vertical.reconfigure(vertical.settings()).unwrap(), vertical);
        assert!(round.with_tip_geometry(0., 0.).is_err());
    }
    #[test]
    fn hard_aa_soft_extent_and_old_effective_small_radius() {
        assert_eq!(round_mask(0., 10., 1.), 1.);
        assert_eq!(round_mask(10., 10., 1.), 0.5);
        assert_eq!(round_mask(11., 10., 1.), 0.);
        assert_eq!(round_mask(4., 10., 0.4), 1.);
        assert!((round_mask(10., 10., 0.4) - (-2.3f32).exp()).abs() < 1e-6);
        assert!(round_mask(16., 10., 0.) > 0.);
        assert_eq!(round_mask(18., 10., 0.), 0.);
        assert_eq!(effective_radius(0.5, 1.), 1.5);
    }
    #[test]
    fn transparent_erase_preserves_unassociated_color_without_a_floor() {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                flow: 0.5,
                opacity: 0.5,
                color: [255, 0, 0],
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )
        .unwrap()
        .with_composite(super::super::StrokeComposite::TransparentErase);
        let dab = RoundDab {
            position: [10.5, 10.5],
            pressure: 0.5,
            time_us: 1,
            attributes: recipe.dab_at(0.5),
        };
        let dst = [0.1, 0.2, 0.3, 0.5];
        let expected = dst.map(|v| v * (1. - 0.4375 * 0.5));
        assert_eq!(round_pixel(&recipe, [dab; 3], [10, 10], dst), expected);
        assert_eq!(round_pixel(&recipe, [dab; 3], [10, 10], [0.; 4]), [0.; 4]);
        assert_eq!(round_pixel(&recipe, [dab; 3], [100, 100], dst), dst);
        let tiny = RoundDab {
            attributes: recipe.dab_at(0.0001),
            ..dab
        };
        assert_eq!(round_pixel(&recipe, [tiny], [10, 10], dst), dst);
        assert_eq!(
            recipe.reconfigure(recipe.settings()).unwrap().composite(),
            super::super::StrokeComposite::TransparentErase
        );
    }
    #[test]
    fn flow_accumulates_to_dab_ceiling_and_stroke_opacity_only_once() {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                color: [255, 0, 0],
                flow: 0.5,
                opacity: 0.5,
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        let dab = RoundDab {
            position: [10.5, 10.5],
            pressure: 0.5,
            time_us: 1,
            attributes: recipe.dab_at(0.5),
        };
        let a = alpha_darken(0., 1., 0.5, 0.5);
        assert_eq!(a, 0.25);
        assert_eq!(alpha_darken(a, 1., 0.5, 0.5), 0.375);
        assert_eq!(alpha_darken(0.6, 1., 1., 0.1), 0.6);
        let dst = [0.1, 0.2, 0.3, 0.5];
        let expected_a = 0.4375 * 0.5;
        let v = round_pixel(&recipe, [dab; 3], [10, 10], dst);
        assert_eq!(
            v,
            [
                expected_a + 0.1 * (1. - expected_a),
                0.2 * (1. - expected_a),
                0.3 * (1. - expected_a),
                expected_a + 0.5 * (1. - expected_a)
            ]
        );
        let far = round_pixel(&recipe, [dab; 3], [100, 100], dst);
        assert_eq!(far, dst);
    }
}
