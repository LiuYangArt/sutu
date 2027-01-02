//! Immutable static grayscale brush tips. The NPOT mip chain preserves the
//! old rgba8unorm red channel and polyphase footprint, including odd edges.
use super::RoundDab;
use crate::EngineError;
use std::sync::Arc;

#[derive(Debug, PartialEq)]
pub struct TipLevel {
    pub width: u32,
    pub height: u32,
    pub gray: Box<[u8]>,
}

#[derive(Clone)]
pub struct TipTexture(Arc<[TipLevel]>);

impl std::fmt::Debug for TipTexture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let base = &self.0[0];
        f.debug_struct("TipTexture")
            .field("size", &[base.width, base.height])
            .field("levels", &self.0.len())
            .finish()
    }
}

impl PartialEq for TipTexture {
    fn eq(&self, other: &Self) -> bool {
        self.same_asset(other) || self.0 == other.0
    }
}

impl TipTexture {
    pub fn new(width: u32, height: u32, gray: Vec<u8>) -> Result<Self, EngineError> {
        if width == 0
            || height == 0
            || width > 4096
            || height > 4096
            || gray.len() != (width as usize) * (height as usize)
        {
            return Err(EngineError::InvalidStroke);
        }
        let mut levels = vec![TipLevel {
            width,
            height,
            gray: gray.into_boxed_slice(),
        }];
        while let Some(src) = levels.last() {
            if src.width == 1 && src.height == 1 {
                break;
            }
            let width = (src.width / 2).max(1);
            let height = (src.height / 2).max(1);
            let mut gray = Vec::with_capacity((width * height) as usize);
            for y in 0..height {
                let wy = polyphase(src.height, y);
                for x in 0..width {
                    let wx = polyphase(src.width, x);
                    let mut value = 0.;
                    for (iy, w_y) in wy.into_iter().enumerate() {
                        let sy = (y * 2 + iy as u32).min(src.height - 1);
                        let mut row = 0.;
                        for (ix, w_x) in wx.into_iter().enumerate() {
                            let sx = (x * 2 + ix as u32).min(src.width - 1);
                            row += f32::from(src.gray[(sy * src.width + sx) as usize]) / 255. * w_x;
                        }
                        value += row * w_y;
                    }
                    gray.push((value * 255.).round_ties_even().clamp(0., 255.) as u8);
                }
            }
            levels.push(TipLevel {
                width,
                height,
                gray: gray.into_boxed_slice(),
            });
        }
        Ok(Self(levels.into()))
    }

    pub fn levels(&self) -> &[TipLevel] {
        &self.0
    }

    /// GPU resource reuse is based on immutable asset identity, not a mutable ID.
    pub fn same_asset(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    fn sample(&self, uv: [f32; 2], lod: f32) -> f32 {
        let lod = lod.clamp(0., (self.0.len() - 1) as f32);
        let lo = lod.floor() as usize;
        let hi = (lo + 1).min(self.0.len() - 1);
        let a = sample_level(&self.0[lo], uv);
        let b = sample_level(&self.0[hi], uv);
        a + (b - a) * lod.fract()
    }
}

pub fn polyphase(n: u32, i: u32) -> [f32; 3] {
    if n <= 1 {
        [1., 0., 0.]
    } else if n & 1 == 0 {
        [0.5, 0.5, 0.]
    } else {
        let d = n / 2;
        let i = i.min(d - 1);
        let inv = 1. / n as f32;
        [(d - i) as f32 * inv, d as f32 * inv, (i + 1) as f32 * inv]
    }
}

fn sample_level(level: &TipLevel, uv: [f32; 2]) -> f32 {
    let x = uv[0] * level.width as f32 - 0.5;
    let y = uv[1] * level.height as f32 - 0.5;
    let xf = x.floor();
    let yf = y.floor();
    let fetch = |x: f32, y: f32| {
        let x = x.clamp(0., (level.width - 1) as f32) as u32;
        let y = y.clamp(0., (level.height - 1) as f32) as u32;
        f32::from(level.gray[(y * level.width + x) as usize]) / 255.
    };
    let lerp = |a: f32, b: f32, t: f32| a + (b - a) * t;
    lerp(
        lerp(fetch(xf, yf), fetch(xf + 1., yf), x - xf),
        lerp(fetch(xf, yf + 1.), fetch(xf + 1., yf + 1.), x - xf),
        y - yf,
    )
}

#[derive(Clone, Debug, PartialEq)]
pub struct StaticTip {
    texture: TipTexture,
    roundness: f64,
    angle: f64,
}

impl StaticTip {
    pub fn new(texture: TipTexture, roundness: f64, angle: f64) -> Result<Self, EngineError> {
        if !roundness.is_finite() || !(0.01..=1.).contains(&roundness) || !angle.is_finite() {
            return Err(EngineError::InvalidStroke);
        }
        Ok(Self {
            texture,
            roundness,
            angle: angle.rem_euclid(std::f64::consts::TAU),
        })
    }

    pub fn texture(&self) -> &TipTexture {
        &self.texture
    }

    pub(super) fn geometry(&self) -> [f64; 2] {
        [self.roundness, self.angle]
    }

    pub fn roundness(&self) -> f32 {
        self.roundness as f32
    }

    pub fn inverse_rotation(&self) -> [f32; 2] {
        [(-self.angle).cos() as f32, (-self.angle).sin() as f32]
    }

    pub fn half_dims(&self, diameter: f64) -> [f64; 2] {
        let base = &self.texture.levels()[0];
        let aspect = f64::from(base.width) / f64::from(base.height);
        let r = diameter * 0.5;
        if aspect >= 1. {
            [r, r / aspect * self.roundness]
        } else {
            [r * aspect, r * self.roundness]
        }
    }

    pub fn spacing_base(&self, size: f64) -> f64 {
        let [w, h] = self.half_dims(size.max(1.));
        2. * w.min(h)
    }

    pub fn extent(&self, diameter: f64) -> f32 {
        let [w, h] = self.half_dims(diameter);
        w.hypot(h) as f32 + 1.
    }

    pub fn mask(&self, pixel: [u32; 2], dab: RoundDab) -> f32 {
        let dx = pixel[0] as f32 + 0.5 - dab.position[0] as f32;
        let dy = pixel[1] as f32 + 0.5 - dab.position[1] as f32;
        let radius = dab.attributes.radius as f32;
        if (dx * dx + dy * dy).sqrt() > self.extent(dab.attributes.radius * 2.) {
            return 0.;
        }
        let [c, s] = self.inverse_rotation();
        let x = dx * c - dy * s;
        let y = dx * s + dy * c;
        let dims = self.half_dims(dab.attributes.radius * 2.);
        let [w, h] = dims.map(|v| v as f32);
        let [iw, ih] = dims.map(|v| (1. / v) as f32);
        let uv = [(x * iw + 1.) * 0.5, (y * ih + 1.) * 0.5];
        let inside = uv.into_iter().all(|v| (0. ..=1.).contains(&v));
        let base = &self.texture.levels()[0];
        let sample = || {
            self.texture
                .sample(uv, mip_lod(base.width, base.height, w, h))
        };
        if radius < 3. {
            let dist = x * x + (y / self.roundness().max(0.01)).powi(2);
            let sigma = w.min(h).max(0.5) * 1.2;
            let gaussian = (-dist / (2. * sigma * sigma)).exp();
            if radius >= 1.5 && inside {
                let blend = (radius - 1.5) / 1.5;
                (gaussian + (sample() - gaussian) * blend).min(1.)
            } else {
                gaussian.min(1.)
            }
        } else if inside {
            sample()
        } else {
            0.
        }
    }
}

pub fn mip_lod(width: u32, height: u32, w: f32, h: f32) -> f32 {
    let ratio = (width as f32 / (2. * w).max(1.)).min(height as f32 / (2. * h).max(1.));
    if ratio < 1.5 {
        0.
    } else {
        (ratio.log2() - 0.5).max(0.)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn odd_mips_include_edges_and_keep_asset_identity() {
        let t = TipTexture::new(5, 3, vec![0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255]).unwrap();
        assert_eq!(
            t.levels()
                .iter()
                .map(|l| (l.width, l.height))
                .collect::<Vec<_>>(),
            [(5, 3), (2, 1), (1, 1)]
        );
        assert_eq!(&*t.levels()[1].gray, &[0, 34]);
        assert_eq!(&*t.levels()[2].gray, &[17]);
        assert!(t.same_asset(&t.clone()));
        assert!(!t.same_asset(&TipTexture::new(5, 3, t.levels()[0].gray.to_vec()).unwrap()));
        assert!(TipTexture::new(0, 1, vec![]).is_err());
        assert!(TipTexture::new(4097, 1, vec![0; 4097]).is_err());
        assert!(TipTexture::new(3, 3, vec![0; 8]).is_err());
    }

    #[test]
    fn texture_geometry_uses_short_axis_and_anisotropic_lod() {
        let tip = StaticTip::new(TipTexture::new(5, 3, vec![255; 15]).unwrap(), 0.5, 0.).unwrap();
        assert_eq!(tip.half_dims(20.), [10., 3.]);
        assert_eq!(tip.spacing_base(20.), 6.);
        assert_eq!(mip_lod(300, 200, 150., 1.), 0.);
        assert_eq!(mip_lod(256, 256, 16., 16.), 2.5);
        assert!(StaticTip::new(tip.texture.clone(), 0., 0.).is_err());
    }
}
