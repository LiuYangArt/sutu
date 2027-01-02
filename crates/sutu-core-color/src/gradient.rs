//! Shared original gradient sampling and geometry, independent of a canvas,
//! preset storage, GPU and UI. Color and opacity have independent stop rails.
use std::sync::Arc;
pub const RAMP_SIZE: usize = 4096;
pub const MAX_GRADIENT_STOPS: usize = 32;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum GradientShape {
    Linear = 0,
    Radial = 1,
    Angle = 2,
    Reflected = 3,
    Diamond = 4,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ColorSource {
    Fixed,
    Foreground,
    Background,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ColorStop {
    pub position: f64,
    pub midpoint: f64,
    pub source: ColorSource,
    pub rgb: [u8; 3],
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OpacityStop {
    pub position: f64,
    pub midpoint: f64,
    pub opacity: f64,
}
#[derive(Clone, Debug, PartialEq)]
pub struct GradientRamp {
    color: Vec<(f64, f64, [f64; 3])>,
    opacity: Vec<(f64, f64, f64)>,
    reverse: bool,
    transparency: bool,
}
fn clamp(v: f64) -> f64 {
    if v.is_finite() {
        v.clamp(0., 1.)
    } else {
        0.
    }
}
fn midpoint(v: f64) -> f64 {
    if v.is_finite() {
        v.clamp(0.05, 0.95)
    } else {
        0.5
    }
}
fn sample<T: Copy>(stops: &[(f64, f64, T)], t: f64, project: impl Fn(T) -> f64) -> f64 {
    if t <= stops[0].0 {
        return project(stops[0].2);
    }
    for pair in stops.windows(2) {
        let (a, _, left) = pair[0];
        let (b, m, right) = pair[1];
        if t > b {
            continue;
        }
        let frac = clamp((t - a) / (b - a).max(1e-6));
        let gamma = 0.5f64.ln() / m.ln();
        let blend = clamp(frac.powf(gamma));
        let l = project(left);
        return l + (project(right) - l) * blend;
    }
    project(stops.last().unwrap().2)
}
impl GradientRamp {
    pub fn new(
        colors: &[ColorStop],
        opacity: &[OpacityStop],
        fg: [u8; 3],
        bg: [u8; 3],
        reverse: bool,
        transparency: bool,
    ) -> Option<Self> {
        if !(2..=MAX_GRADIENT_STOPS).contains(&colors.len())
            || !(2..=MAX_GRADIENT_STOPS).contains(&opacity.len())
        {
            return None;
        }
        let mut color = colors
            .iter()
            .map(|s| {
                let rgb = match s.source {
                    ColorSource::Fixed => s.rgb,
                    ColorSource::Foreground => fg,
                    ColorSource::Background => bg,
                };
                (
                    clamp(s.position),
                    midpoint(s.midpoint),
                    rgb.map(|v| f64::from(v) / 255.),
                )
            })
            .collect::<Vec<_>>();
        let mut opacity = opacity
            .iter()
            .map(|s| (clamp(s.position), midpoint(s.midpoint), clamp(s.opacity)))
            .collect::<Vec<_>>();
        color.sort_by(|a, b| a.0.total_cmp(&b.0));
        opacity.sort_by(|a, b| a.0.total_cmp(&b.0));
        Some(Self {
            color,
            opacity,
            reverse,
            transparency,
        })
    }
    pub fn sample(&self, t: f64) -> [f64; 4] {
        let t = if self.reverse {
            1. - clamp(t)
        } else {
            clamp(t)
        };
        [
            sample(&self.color, t, |c| c[0]),
            sample(&self.color, t, |c| c[1]),
            sample(&self.color, t, |c| c[2]),
            if self.transparency {
                sample(&self.opacity, t, |a| a)
            } else {
                1.
            },
        ]
    }
    /// The original RGBA8 4096-entry GPU ramp, driven by identical sampling.
    pub fn lut(&self) -> Arc<[[u8; 4]]> {
        (0..RAMP_SIZE)
            .map(|i| {
                self.sample(i as f64 / (RAMP_SIZE - 1) as f64)
                    .map(|v| (clamp(v) * 255.).round() as u8)
            })
            .collect::<Vec<_>>()
            .into()
    }
}
pub fn gradient_t(shape: GradientShape, point: [f64; 2], start: [f64; 2], end: [f64; 2]) -> f64 {
    let [dx, dy] = [end[0] - start[0], end[1] - start[1]];
    let length = dx.hypot(dy);
    let sq = length * length;
    if sq <= 1e-6 || length <= 1e-6 {
        return 0.;
    }
    let [px, py] = [point[0] - start[0], point[1] - start[1]];
    let dot = px * dx + py * dy;
    clamp(match shape {
        GradientShape::Linear => dot / sq,
        GradientShape::Radial => px.hypot(py) / length,
        GradientShape::Angle => {
            (py.atan2(px) - dy.atan2(dx)).rem_euclid(std::f64::consts::TAU) / std::f64::consts::TAU
        }
        GradientShape::Reflected => (dot / sq).abs(),
        GradientShape::Diamond => {
            ((px * (dx / length) + py * (dy / length)).abs()
                + (px * (-dy / length) + py * (dx / length)).abs())
                / length
        }
    })
}
/// Match a normalized linear texture sample at texel centers, including the
/// clamp-to-edge rule at 0 and 1.
pub fn sample_lut(lut: &[[u8; 4]], t: f64) -> [f64; 4] {
    let n = lut.len();
    let pos = (clamp(t) * n as f64 - 0.5).clamp(0., (n - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = (lo + 1).min(n - 1);
    let w = pos - lo as f64;
    std::array::from_fn(|i| {
        (f64::from(lut[lo][i]) + (f64::from(lut[hi][i]) - f64::from(lut[lo][i])) * w) / 255.
    })
}
