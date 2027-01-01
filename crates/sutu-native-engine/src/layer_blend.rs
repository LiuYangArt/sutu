//! Stable modes for the existing Sutu layer compositing semantics and CPU oracle.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum LayerBlend {
    Normal = 0,
    Multiply = 1,
    Screen = 2,
    Overlay = 3,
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
            _ => None,
        }
    }
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Multiply => "multiply",
            Self::Screen => "screen",
            Self::Overlay => "overlay",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "normal" => Some(Self::Normal),
            "multiply" => Some(Self::Multiply),
            "screen" => Some(Self::Screen),
            "overlay" => Some(Self::Overlay),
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
        }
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
        assert_eq!(count, 48);
        assert_eq!(LayerBlend::parse("unsupported"), None);
    }
}
