//! Stable modes for the existing Sutu layer compositing semantics and CPU oracle.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum LayerBlend {
    Normal = 0,
    Multiply = 1,
    Screen = 2,
    Overlay = 3,
    Darken = 4,
    Lighten = 5,
    Difference = 6,
    Exclusion = 7,
    HardLight = 8,
    SoftLight = 9,
    ColorBurn = 10,
    ColorDodge = 11,
    LinearBurn = 12,
    LinearDodge = 13,
    VividLight = 14,
    LinearLight = 15,
    PinLight = 16,
    Subtract = 17,
    Divide = 18,
}
impl LayerBlend {
    pub const fn code(self) -> u8 {
        self as u8
    }
    pub fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::Normal),
            1 => Some(Self::Multiply),
            2 => Some(Self::Screen),
            3 => Some(Self::Overlay),
            4 => Some(Self::Darken),
            5 => Some(Self::Lighten),
            6 => Some(Self::Difference),
            7 => Some(Self::Exclusion),
            8 => Some(Self::HardLight),
            9 => Some(Self::SoftLight),
            10 => Some(Self::ColorBurn),
            11 => Some(Self::ColorDodge),
            12 => Some(Self::LinearBurn),
            13 => Some(Self::LinearDodge),
            14 => Some(Self::VividLight),
            15 => Some(Self::LinearLight),
            16 => Some(Self::PinLight),
            17 => Some(Self::Subtract),
            18 => Some(Self::Divide),
            _ => None,
        }
    }
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Multiply => "multiply",
            Self::Screen => "screen",
            Self::Overlay => "overlay",
            Self::Darken => "darken",
            Self::Lighten => "lighten",
            Self::Difference => "difference",
            Self::Exclusion => "exclusion",
            Self::HardLight => "hard-light",
            Self::SoftLight => "soft-light",
            Self::ColorBurn => "color-burn",
            Self::ColorDodge => "color-dodge",
            Self::LinearBurn => "linear-burn",
            Self::LinearDodge => "linear-dodge",
            Self::VividLight => "vivid-light",
            Self::LinearLight => "linear-light",
            Self::PinLight => "pin-light",
            Self::Subtract => "subtract",
            Self::Divide => "divide",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "normal" => Some(Self::Normal),
            "multiply" => Some(Self::Multiply),
            "screen" => Some(Self::Screen),
            "overlay" => Some(Self::Overlay),
            "darken" => Some(Self::Darken),
            "lighten" => Some(Self::Lighten),
            "difference" => Some(Self::Difference),
            "exclusion" => Some(Self::Exclusion),
            "hard-light" => Some(Self::HardLight),
            "soft-light" => Some(Self::SoftLight),
            "color-burn" => Some(Self::ColorBurn),
            "color-dodge" => Some(Self::ColorDodge),
            "linear-burn" => Some(Self::LinearBurn),
            "linear-dodge" => Some(Self::LinearDodge),
            "vivid-light" => Some(Self::VividLight),
            "linear-light" => Some(Self::LinearLight),
            "pin-light" => Some(Self::PinLight),
            "subtract" => Some(Self::Subtract),
            "divide" => Some(Self::Divide),
            _ => None,
        }
    }
    fn blend(self, dst: f64, src: f64) -> f64 {
        match self {
            Self::Normal => src,
            Self::Multiply => dst * src,
            Self::Screen => 1. - (1. - dst) * (1. - src),
            Self::Overlay if dst < 0.5 => 2. * dst * src,
            Self::Overlay => 1. - 2. * (1. - dst) * (1. - src),
            Self::Darken => dst.min(src),
            Self::Lighten => dst.max(src),
            Self::Difference => (dst - src).abs(),
            Self::Exclusion => dst + src - 2. * dst * src,
            Self::HardLight if src < 0.5 => 2. * dst * src,
            Self::HardLight => 1. - 2. * (1. - dst) * (1. - src),
            Self::SoftLight if src <= 0.5 => dst - (1. - 2. * src) * dst * (1. - dst),
            Self::SoftLight => {
                let g = if dst > 0.25 {
                    dst.sqrt()
                } else {
                    ((16. * dst - 12.) * dst + 4.) * dst
                };
                dst + (2. * src - 1.) * (g - dst)
            }
            Self::ColorBurn => color_burn(dst, src),
            Self::ColorDodge => color_dodge(dst, src),
            Self::LinearBurn => (dst + src - 1.).clamp(0., 1.),
            Self::LinearDodge => (dst + src).clamp(0., 1.),
            Self::VividLight if src <= 0.5 => color_burn(dst, 2. * src),
            Self::VividLight => color_dodge(dst, 2. * (src - 0.5)),
            Self::LinearLight => (dst + 2. * src - 1.).clamp(0., 1.),
            Self::PinLight if src <= 0.5 => dst.min(2. * src),
            Self::PinLight => dst.max(2. * src - 1.),
            Self::Subtract => (dst - src).max(0.),
            Self::Divide if src <= 0.0001 => 1.,
            Self::Divide => (dst / src).clamp(0., 1.),
        }
    }
}
// Legacy Photoshop-aligned endpoint conventions from layerBlendMath.ts.
fn color_burn(dst: f64, src: f64) -> f64 {
    if dst >= 0.9999 {
        1.
    } else if src <= 0.0001 {
        0.
    } else {
        (1. - (1. - dst) / src).max(0.)
    }
}
fn color_dodge(dst: f64, src: f64) -> f64 {
    if src >= 0.9999 {
        1.
    } else {
        (dst / (1. - src).max(0.0001)).min(1.)
    }
}
/// Straight-color legacy blend applied only in the overlapping coverage.
/// Input and output are numeric premultiplied working RGB (no extra gamma
/// conversion); opacity attenuates source coverage and premultiplied color.
pub fn composite_layer_reference(
    mode: LayerBlend,
    dst: [f64; 4],
    src: [f64; 4],
    opacity: f64,
) -> [f64; 4] {
    let da = dst[3].clamp(0., 1.);
    let sa = (src[3].clamp(0., 1.) * opacity.clamp(0., 1.)).clamp(0., 1.);
    let straight = |p: [f64; 4], i: usize| {
        if p[3] > 0. {
            (p[i] / p[3]).clamp(0., 1.)
        } else {
            0.
        }
    };
    if sa <= 0.0001 {
        return [
            straight(dst, 0) * da,
            straight(dst, 1) * da,
            straight(dst, 2) * da,
            da,
        ];
    }
    let alpha = sa + da * (1. - sa);
    if alpha <= 0.0001 {
        return [0.; 4];
    }
    let rgb: [f64; 3] = std::array::from_fn(|i| {
        let d = straight(dst, i);
        let s = straight(src, i);
        let overlap = if da <= 0.5 / 255. {
            s
        } else {
            mode.blend(d, s)
        };
        (s * sa * (1. - da) + d * da * (1. - sa) + overlap * sa * da).clamp(0., alpha)
    });
    [rgb[0], rgb[1], rgb[2], alpha]
}

/// SDR interchange straight RGBA8, shared by native CPU oracle and strict
/// PSD/ORA codecs. Keep the historical integer normal path byte-exact.
pub fn composite_layer_rgba8(mode: LayerBlend, dst: [u8; 4], src: [u8; 4], opacity: u8) -> [u8; 4] {
    let sa = (u32::from(src[3]) * u32::from(opacity) + 127) / 255;
    if sa == 0 {
        return dst;
    }
    if mode == LayerBlend::Normal {
        let da = u32::from(dst[3]);
        let n = sa * 255 + da * (255 - sa);
        let rgb: [u8; 3] = std::array::from_fn(|k| {
            ((u32::from(src[k]) * sa * 255 + u32::from(dst[k]) * da * (255 - sa) + n / 2) / n) as u8
        });
        return [rgb[0], rgb[1], rgb[2], ((n + 127) / 255) as u8];
    }
    let premul = |p: [u8; 4]| {
        let a = f64::from(p[3]) / 255.;
        [
            f64::from(p[0]) / 255. * a,
            f64::from(p[1]) / 255. * a,
            f64::from(p[2]) / 255. * a,
            a,
        ]
    };
    let p = composite_layer_reference(mode, premul(dst), premul(src), f64::from(opacity) / 255.);
    let a = p[3];
    let value = |n: f64| (n * 255.).round().clamp(0., 255.) as u8;
    let rgb = |i: usize| if a > 0. { value(p[i] / a) } else { 0 };
    [rgb(0), rgb(1), rgb(2), value(a)]
}

#[cfg(test)]
mod tests {
    use super::*;
    fn array(s: &str) -> [f64; 4] {
        s.split(',')
            .map(|n| n.parse().unwrap())
            .collect::<Vec<_>>()
            .try_into()
            .unwrap()
    }
    fn premultiply(s: [f64; 4]) -> [f64; 4] {
        [s[0] * s[3], s[1] * s[3], s[2] * s[3], s[3]]
    }
    #[test]
    fn existing_sutu_oracle_exact_for_all_supported_reference_modes() {
        let mut count = 0;
        for line in include_str!("../tests/fixtures/layer-blend-v1.tsv")
            .lines()
            .filter(|l| !l.starts_with('#'))
        {
            let f: Vec<_> = line.split('\t').collect();
            let mode = LayerBlend::parse(f[0]).unwrap();
            let actual = composite_layer_reference(
                mode,
                premultiply(array(f[1])),
                premultiply(array(f[2])),
                f[3].parse().unwrap(),
            );
            let expected = array(f[4]);
            for i in 0..4 {
                assert!(
                    (actual[i] - expected[i]).abs() < 1e-12,
                    "{line} channel {i}: {} != {}",
                    actual[i],
                    expected[i]
                );
            }
            count += 1;
        }
        assert_eq!(count, 380);
        assert_eq!(LayerBlend::parse("unsupported"), None);
    }
}
