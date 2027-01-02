//! Versioned Class A round-brush parameter contract. It deliberately
//! excludes jitter and feedback until their own parity
//! tests exist. All renderer values originate in this immutable recipe.
use crate::EngineError;
use std::sync::Arc;

/// Current bounded single-transaction Class A diameter, not the final legacy 5000px limit.
pub const MAX_ROUND_DIAMETER: u16 = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ColorMixModel {
    RgbV1,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PressureLut(Arc<[f32]>);

impl PressureLut {
    pub fn linear() -> Self {
        Self((0..=1024).map(|i| i as f32 / 1024.).collect())
    }
    /// Preserve the Float32 samples of the existing Sutu pressure curve;
    /// do not replace a user curve by a preset or re-fit another spline.
    pub fn from_curve_points(points: &[[u8; 2]]) -> Result<Self, EngineError> {
        // Legacy pressureCurve.ts normalizes points to byte coordinates in
        // buildCurveEvaluator, then samples natural/control_points at 1025
        // positions as Float32; don't reuse the quantized image LUT.
        if !(2..=32).contains(&points.len()) || points.windows(2).any(|v| v[0][0] >= v[1][0]) {
            return Err(EngineError::InvalidStroke);
        }
        let curve = sutu_core_color::curves::NaturalCurve::new(
            points,
            sutu_core_color::curves::CurveEndpoints::ControlPoints,
        );
        Self::from_samples(
            (0..=1024)
                .map(|i| (curve.evaluate(f64::from(i) / 1024. * 255.) / 255.).clamp(0., 1.) as f32)
                .collect(),
        )
    }
    pub fn from_samples(samples: Vec<f32>) -> Result<Self, EngineError> {
        if !(2..=2048).contains(&samples.len())
            || samples
                .iter()
                .any(|v| !v.is_finite() || !(0. ..=1.).contains(v))
        {
            return Err(EngineError::InvalidStroke);
        }
        Ok(Self(samples.into()))
    }
    pub fn sample(&self, raw: f64) -> f64 {
        if !raw.is_finite() {
            return 0.;
        }
        let pos = raw.clamp(0., 1.) * (self.0.len() - 1) as f64;
        let lo = pos.floor() as usize;
        let hi = (lo + 1).min(self.0.len() - 1);
        let a = f64::from(self.0[lo]);
        let b = f64::from(self.0[hi]);
        (a + (b - a) * (pos - lo as f64)).clamp(0., 1.)
    }
    pub fn samples(&self) -> &[f32] {
        &self.0
    }
}

/// The old UI distinguishes flow per dab, opacity of the completed stroke,
/// and pressure-controlled dab alpha ceiling. They are not interchangeable.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RoundBrushSettings {
    pub size_px: f64,
    pub spacing: f64,
    pub flow: f64,
    pub opacity: f64,
    pub hardness: f64,
    pub color: [u8; 3],
    pub pressure_size: bool,
    pub pressure_flow: bool,
    pub pressure_opacity: bool,
    pub buildup: bool,
}
impl Default for RoundBrushSettings {
    fn default() -> Self {
        // src/stores/tool.ts, unchanged default round RGB control semantics.
        Self {
            size_px: 20.,
            spacing: 0.25,
            flow: 1.,
            opacity: 1.,
            hardness: 1.,
            color: [0; 3],
            pressure_size: false,
            pressure_flow: false,
            pressure_opacity: true,
            buildup: false,
        }
    }
}

/// The legacy renderer has a recovery lane above the direct sampler. Keep
/// that choice in the frozen recipe rather than guessing from pressure.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DabRecoveryMode {
    /// Native production path: only normal spacing and terminal tap recovery.
    NoCompensation,
    DirectReference,
    Standard,
    NativeFallback,
    Guarantee,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum StrokeComposite {
    #[default]
    Paint,
    TransparentErase,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BrushRecipe {
    composite: StrokeComposite,
    settings: RoundBrushSettings,
    pressure: PressureLut,
    dab_recovery: DabRecoveryMode,
    basic_smoothing_scale: Option<f64>,
    static_tip: Option<super::StaticTip>,
    tip_roundness: f64,
    tip_angle: f64,
    tip_inverse_rotation: [f32; 2],
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DabAttributes {
    pub radius: f64,
    pub hardness: f64,
    pub flow: f64,
    pub ceiling: f64,
}

impl BrushRecipe {
    pub fn round_v1(
        settings: RoundBrushSettings,
        pressure: PressureLut,
    ) -> Result<Self, EngineError> {
        if ![
            settings.size_px,
            settings.spacing,
            settings.flow,
            settings.opacity,
            settings.hardness,
        ]
        .into_iter()
        .all(f64::is_finite)
            || !(1. ..=f64::from(MAX_ROUND_DIAMETER)).contains(&settings.size_px)
            || !(0.01..=10.).contains(&settings.spacing)
            || [settings.flow, settings.opacity, settings.hardness]
                .into_iter()
                .any(|x| !(0. ..=1.).contains(&x))
        {
            return Err(EngineError::InvalidStroke);
        }
        Ok(Self {
            composite: StrokeComposite::Paint,
            settings,
            pressure,
            dab_recovery: DabRecoveryMode::DirectReference,
            basic_smoothing_scale: None,
            static_tip: None,
            tip_roundness: 1.,
            tip_angle: 0.,
            tip_inverse_rotation: [1., 0.],
        })
    }
    pub fn with_dab_recovery(mut self, mode: DabRecoveryMode) -> Self {
        self.dab_recovery = mode;
        self
    }
    pub fn dab_recovery(&self) -> DabRecoveryMode {
        self.dab_recovery
    }
    pub fn with_composite(mut self, composite: StrokeComposite) -> Self {
        self.composite = composite;
        self
    }
    pub fn composite(&self) -> StrokeComposite {
        self.composite
    }
    pub fn reconfigure(&self, settings: RoundBrushSettings) -> Result<Self, EngineError> {
        Self::round_v1(settings, self.pressure.clone())?
            .with_composite(self.composite)
            .with_dab_recovery(self.dab_recovery)
            .with_basic_smoothing(self.basic_smoothing_scale)
            .and_then(|v| {
                v.with_static_tip(self.static_tip.clone())
                    .with_tip_geometry(self.tip_roundness, self.tip_angle)
            })
    }
    pub fn with_basic_smoothing(mut self, scale: Option<f64>) -> Result<Self, EngineError> {
        if let Some(s) = scale {
            super::LeashSmoothingSettings::basic(self.settings.size_px, s)?;
        }
        self.basic_smoothing_scale = scale;
        Ok(self)
    }
    pub fn with_static_tip(mut self, tip: Option<super::StaticTip>) -> Self {
        if let Some(tip) = &tip {
            let [roundness, angle] = tip.geometry();
            self.tip_roundness = roundness;
            self.tip_angle = angle;
            self.tip_inverse_rotation = tip.inverse_rotation();
        }
        self.static_tip = tip;
        self
    }
    pub fn with_tip_geometry(mut self, roundness: f64, angle: f64) -> Result<Self, EngineError> {
        if !roundness.is_finite() || !(0.01..=1.).contains(&roundness) || !angle.is_finite() {
            return Err(EngineError::InvalidStroke);
        }
        let angle = angle.rem_euclid(std::f64::consts::TAU);
        if let Some(tip) = &self.static_tip {
            self.static_tip = Some(super::StaticTip::new(
                tip.texture().clone(),
                roundness,
                angle,
            )?);
        }
        self.tip_roundness = roundness;
        self.tip_angle = angle;
        self.tip_inverse_rotation = [(-angle).cos() as f32, (-angle).sin() as f32];
        Ok(self)
    }
    pub fn tip_roundness(&self) -> f64 {
        self.tip_roundness
    }
    pub fn tip_angle(&self) -> f64 {
        self.tip_angle
    }
    pub fn tip_inverse_rotation(&self) -> [f32; 2] {
        self.tip_inverse_rotation
    }

    pub fn static_tip(&self) -> Option<&super::StaticTip> {
        self.static_tip.as_ref()
    }
    pub fn basic_smoothing_scale(&self) -> Option<f64> {
        self.basic_smoothing_scale
    }
    pub fn version(&self) -> u16 {
        1
    }
    pub fn mix_model(&self) -> ColorMixModel {
        ColorMixModel::RgbV1
    }
    pub fn settings(&self) -> RoundBrushSettings {
        self.settings
    }
    pub fn with_pressure_lut(mut self, pressure: PressureLut) -> Self {
        self.pressure = pressure;
        self
    }
    pub fn pressure_lut(&self) -> &PressureLut {
        &self.pressure
    }
    fn controlled_size(&self, mapped_pressure: f64) -> f64 {
        if self.settings.pressure_size {
            (self.settings.size_px * mapped_pressure).max(0.05)
        } else {
            self.settings.size_px
        }
    }
    /// Matches computeControlledSize/computeTipDimensions for a round tip.
    pub fn spacing_at(&self, mapped_pressure: f64) -> f64 {
        let size = self.controlled_size(if mapped_pressure.is_finite() {
            mapped_pressure.clamp(0., 1.)
        } else {
            0.
        });
        let base = self
            .static_tip
            .as_ref()
            .map_or(size.max(1.) * self.tip_roundness, |tip| {
                tip.spacing_base(size)
            });
        (base * self.settings.spacing).max(0.5)
    }
    /// A mapped, interpolated pressure value (not a second LUT application).
    /// Subpixel size turns into a 1 px dab with squared coverage, as in
    /// resolveRenderableDabSizeAndOpacity.
    pub fn dab_at(&self, mapped_pressure: f64) -> DabAttributes {
        let p = if mapped_pressure.is_finite() {
            mapped_pressure.clamp(0., 1.)
        } else {
            0.
        };
        let size = self.controlled_size(p);
        let subpixel = if size >= 1. {
            1.
        } else {
            size.max(0.01).powi(2)
        };
        let opacity = if self.settings.opacity <= 1e-6 {
            0.
        } else if self.settings.pressure_opacity {
            p
        } else {
            1.
        };
        DabAttributes {
            radius: size.max(1.) * 0.5,
            hardness: self.settings.hardness,
            flow: self.settings.flow * if self.settings.pressure_flow { p } else { 1. },
            ceiling: opacity * subpixel,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_round_default_controls_and_frozen_custom_lut() {
        let custom = PressureLut::from_samples(vec![0., 0.25, 1.]).unwrap();
        assert_eq!(custom.sample(0.25), 0.125);
        assert_eq!(custom.sample(0.75), 0.625);
        let mut settings = RoundBrushSettings::default();
        let recipe = BrushRecipe::round_v1(settings, custom).unwrap();
        settings.size_px = 100.;
        settings.opacity = 0.4;
        assert_eq!(recipe.version(), 1);
        assert_eq!(recipe.mix_model(), ColorMixModel::RgbV1);
        assert_eq!(recipe.spacing_at(0.125), 5.);
        assert_eq!(
            recipe.dab_at(0.125),
            DabAttributes {
                radius: 10.,
                hardness: 1.,
                flow: 1.,
                ceiling: 0.125
            }
        );
        assert_eq!(recipe.settings().size_px, 20.);
        assert_eq!(recipe.settings().opacity, 1.);
        let edited = BrushRecipe::round_v1(settings, PressureLut::linear()).unwrap();
        assert_eq!(edited.settings().opacity, 0.4);
        assert_eq!(edited.dab_at(0.5).ceiling, 0.5);
    }

    #[test]
    fn static_geometry_edit_reuses_original_asset_and_survives_reconfigure() {
        use crate::brush::{StaticTip, TipTexture};
        let texture = TipTexture::new(9, 5, vec![255; 45]).unwrap();
        let recipe = BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())
            .unwrap()
            .with_static_tip(Some(StaticTip::new(texture.clone(), 0.5, 0.2).unwrap()));
        assert_eq!(recipe.tip_roundness(), 0.5);
        assert_eq!(recipe.tip_angle(), 0.2);
        let next = recipe.clone().with_tip_geometry(0.35, 0.8).unwrap();
        let tip = next.static_tip().unwrap();
        assert!(tip.texture().same_asset(&texture));
        assert_eq!(tip.roundness(), 0.35);
        assert_eq!(tip.inverse_rotation(), next.tip_inverse_rotation());
        assert_eq!(next.reconfigure(next.settings()).unwrap(), next);
        assert_eq!(recipe.static_tip().unwrap().roundness(), 0.5);
    }
    #[test]
    fn pressure_size_and_flow_subpixel_coverage_dont_change_stroke_opacity() {
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 10.,
                spacing: 0.25,
                flow: 0.8,
                opacity: 0.3,
                pressure_size: true,
                pressure_flow: true,
                pressure_opacity: true,
                ..RoundBrushSettings::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        assert_eq!(recipe.spacing_at(0.05), 0.5);
        let dab = recipe.dab_at(0.05);
        assert_eq!(dab.radius, 0.5);
        assert!((dab.flow - 0.04).abs() < 1e-12);
        assert!((dab.ceiling - 0.0125).abs() < 1e-12);
        assert_eq!(recipe.settings().opacity, 0.3);
        assert_eq!(recipe.spacing_at(1.), 2.5);
        assert!(PressureLut::from_samples(vec![0., f32::NAN]).is_err());
        assert!(BrushRecipe::round_v1(
            RoundBrushSettings {
                spacing: 0.,
                ..RoundBrushSettings::default()
            },
            PressureLut::linear()
        )
        .is_err());
    }
}
