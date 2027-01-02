//! Round-tip, no-smoothing pressure pipeline. The ordering, short tap recovery
//! and terminal rules follow KritaPressurePipeline.processDirectSample.
//! Optional legacy renderer recovery is applied after the unchanged sampler.
//! Smoothing and additional dynamics remain separate gates.
use super::{
    BrushRecipe, DabAttributes, DabRecoveryMode, LeashSmoothingSession, LeashSmoothingSettings,
    SegmentRequest, SegmentSampler,
};
use crate::EngineError;

const EPSILON: f64 = 1e-6;
const LOW_PRESSURE_INITIAL_DAB_MAX: f64 = 0.08;
const BUILDUP_INTERVAL_US: f64 = 200_000.;
pub(super) const MAX_STROKE_DABS: usize = 65_536;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BrushPhase {
    Down,
    Move,
    Up,
}

/// Document-space subpixel position and the original normalized input
/// attributes. Shape dynamics can later read these without a new input path.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BrushSample {
    pub position: [f64; 2],
    pub pressure: f64,
    pub tilt_deg: [f64; 2],
    pub rotation_deg: f64,
    pub time_us: u64,
    pub phase: BrushPhase,
}
impl BrushSample {
    pub fn validate(self) -> Result<(), EngineError> {
        if self
            .position
            .into_iter()
            .any(|v| !v.is_finite() || !(-15_000. ..=30_000.).contains(&v))
            || !self.pressure.is_finite()
            || !(0. ..=1.).contains(&self.pressure)
            || self
                .tilt_deg
                .into_iter()
                .any(|v| !v.is_finite() || !(-90. ..=90.).contains(&v))
            || !self.rotation_deg.is_finite()
            || !(0. ..=360.).contains(&self.rotation_deg)
            || self.time_us == 0
        {
            return Err(EngineError::InvalidStroke);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RoundDab {
    pub position: [f64; 2],
    pub pressure: f64,
    pub time_us: u64,
    pub attributes: DabAttributes,
}

#[derive(Clone, Copy)]
struct PaintInfo {
    position: [f64; 2],
    pressure: f64,
    time_us: u64,
}
impl PaintInfo {
    fn mix(self, to: Self, t: f64) -> Self {
        let t = t.clamp(0., 1.);
        Self {
            position: std::array::from_fn(|i| {
                self.position[i] + (to.position[i] - self.position[i]) * t
            }),
            pressure: self.pressure + (to.pressure - self.pressure) * t,
            time_us: self.time_us + (((to.time_us - self.time_us) as f64) * t).round() as u64,
        }
    }
    fn terminal_differs(self, to: Self) -> bool {
        self.position
            .into_iter()
            .zip(to.position)
            .any(|(a, b)| (a - b).abs() > EPSILON)
            || self.time_us.abs_diff(to.time_us) > 1
            || (self.pressure - to.pressure).abs() > EPSILON
    }
}

#[derive(Clone)]
pub struct RoundStrokePlanner {
    recipe: BrushRecipe,
    sampler: SegmentSampler,
    previous: Option<PaintInfo>,
    smoothing: Option<LeashSmoothingSession>,
    last_raw_time: u64,
    ended: bool,
    emitted: usize,
    // The old pressure pipeline and actual brush renderer count separately.
    pipeline_emitted: usize,
    budget: usize,
}

impl RoundStrokePlanner {
    pub fn new(recipe: BrushRecipe, budget: usize) -> Result<Self, EngineError> {
        if budget == 0 || budget > MAX_STROKE_DABS {
            return Err(EngineError::BudgetExceeded);
        }
        let smoothing = recipe
            .basic_smoothing_scale()
            .map(|scale| {
                LeashSmoothingSettings::basic(recipe.settings().size_px, scale)
                    .map(LeashSmoothingSession::new)
            })
            .transpose()?;
        Ok(Self {
            recipe,
            sampler: SegmentSampler::default(),
            previous: None,
            smoothing,
            last_raw_time: 0,
            ended: false,
            emitted: 0,
            pipeline_emitted: 0,
            budget,
        })
    }
    pub fn recipe(&self) -> &BrushRecipe {
        &self.recipe
    }
    pub fn ended(&self) -> bool {
        self.ended
    }
    pub fn emitted(&self) -> usize {
        self.emitted
    }
    pub fn push(&mut self, sample: BrushSample) -> Result<Vec<RoundDab>, EngineError> {
        sample.validate()?;
        if self.ended
            || ((self.last_raw_time == 0) != (sample.phase == BrushPhase::Down))
            || sample.time_us <= self.last_raw_time
        {
            return Err(EngineError::InvalidStroke);
        }
        let raw = PaintInfo {
            position: sample.position,
            pressure: self.recipe.pressure_lut().sample(sample.pressure),
            time_us: sample.time_us,
        };
        // Legacy processPoint computes spacing from the raw sample before
        // calling ToolSmoothingSession, not independently per smoothed point.
        let spacing_px = self.recipe.spacing_at(raw.pressure);
        let mut smoothing = self.smoothing.clone();
        let samples = if let Some(session) = smoothing.as_mut() {
            session.push(sample)?
        } else {
            vec![sample]
        };
        let mut sampler = self.sampler;
        let mut previous = self.previous;
        let mut next_pipeline_count = self.pipeline_emitted;
        let mut infos = Vec::new();
        for s in samples {
            let next = PaintInfo {
                position: s.position,
                pressure: self.recipe.pressure_lut().sample(s.pressure),
                time_us: s.time_us,
            };
            let mut step = Vec::new();
            if let Some(from) = previous {
                // Multiple committed smoother samples intentionally share the
                // triggering raw timestamp; ingress still rejects raw duplicate time.
                if next.time_us < from.time_us {
                    return Err(EngineError::InvalidStroke);
                }
                let distance = (next.position[0] - from.position[0])
                    .hypot(next.position[1] - from.position[1]);
                let ts = sampler.sample(SegmentRequest {
                    distance_px: distance,
                    duration_us: (next.time_us - from.time_us) as f64,
                    spacing_px,
                    max_interval_us: BUILDUP_INTERVAL_US,
                    timed: self.recipe.settings().buildup,
                })?;
                step.extend(ts.into_iter().map(|t| from.mix(next, t)));
                if s.phase == BrushPhase::Up {
                    if next_pipeline_count == 0
                        && from.pressure > EPSILON
                        && !step.iter().any(|p| p.pressure > EPSILON)
                    {
                        step.insert(0, from);
                    }
                    if step.last().is_none_or(|tail| tail.terminal_differs(next)) {
                        step.push(next);
                    }
                }
            } else if self.recipe.dab_recovery() != DabRecoveryMode::NoCompensation
                && next.pressure > EPSILON
                && next.pressure <= LOW_PRESSURE_INITIAL_DAB_MAX
            {
                step.push(next);
            }
            next_pipeline_count = next_pipeline_count
                .checked_add(step.len())
                .ok_or(EngineError::BudgetExceeded)?;
            if self
                .emitted
                .checked_add(infos.len())
                .and_then(|n| n.checked_add(step.len()))
                .is_none_or(|n| n > self.budget)
            {
                return Err(EngineError::BudgetExceeded);
            }
            infos.extend(step);
            previous = Some(next);
        }
        // Exactly the legacy processPoint recovery lane: only when the
        // sampler yielded no dabs, on real Down/Move and positive raw pressure.
        // In native V3 every accepted sample has a unique sequence; no
        // duplicate pointIndex needs a second guard in the brush.
        let mode = self.recipe.dab_recovery();
        let inject = infos.is_empty()
            && sample.phase != BrushPhase::Up
            && match mode {
                DabRecoveryMode::NoCompensation | DabRecoveryMode::DirectReference => false,
                DabRecoveryMode::Standard => sample.pressure > 0. && sample.pressure <= 0.08,
                DabRecoveryMode::NativeFallback => sample.pressure > 0. && sample.pressure <= 0.2,
                DabRecoveryMode::Guarantee => sample.pressure > 0.,
            };
        if inject {
            infos.push(raw);
        }
        let count = self
            .emitted
            .checked_add(infos.len())
            .ok_or(EngineError::BudgetExceeded)?;
        if count > self.budget {
            return Err(EngineError::BudgetExceeded);
        }
        let floor_enabled = matches!(
            mode,
            DabRecoveryMode::Standard | DabRecoveryMode::NativeFallback
        );
        let result = infos
            .into_iter()
            .enumerate()
            .map(|(i, p)| {
                let mut attributes = self.recipe.dab_at(p.pressure);
                // Legacy visibility floor follows subpixel coverage and transfer;
                // it does not alter per-dab flow or the final whole-stroke opacity.
                if floor_enabled
                    && (inject
                        || (self.emitted == 0 && i == 0 && p.pressure > 0. && p.pressure <= 0.08))
                {
                    attributes.ceiling = attributes.ceiling.max(0.03);
                }
                RoundDab {
                    position: p.position,
                    pressure: p.pressure,
                    time_us: p.time_us,
                    attributes,
                }
            })
            .collect();
        self.sampler = sampler;
        self.previous = previous;
        self.smoothing = smoothing;
        self.last_raw_time = sample.time_us;
        self.emitted = count;
        self.pipeline_emitted = next_pipeline_count;
        self.ended = sample.phase == BrushPhase::Up;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brush::{PressureLut, RoundBrushSettings};

    fn sample(phase: BrushPhase, x: f64, p: f64, t: u64) -> BrushSample {
        BrushSample {
            position: [x, 125.25],
            pressure: p,
            tilt_deg: [22., -14.],
            rotation_deg: 270.,
            time_us: t,
            phase,
        }
    }

    #[test]
    fn held_prefix_is_not_finalized_and_recipe_stays_frozen() {
        let recipe =
            BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear()).unwrap();
        let samples = [
            sample(BrushPhase::Down, 250.25, 0.3, 1000),
            sample(BrushPhase::Move, 260.25, 0.7, 2000),
            sample(BrushPhase::Up, 262.25, 0., 3000),
        ];
        let mut full = RoundStrokePlanner::new(recipe.clone(), 64).unwrap();
        let expected: Vec<_> = samples
            .into_iter()
            .flat_map(|s| full.push(s).unwrap())
            .collect();
        let mut prefix = RoundStrokePlanner::new(recipe, 64).unwrap();
        assert!(prefix.push(samples[0]).unwrap().is_empty());
        let first = prefix.push(samples[1]).unwrap();
        assert!(!prefix.ended());
        let mut rest = first.clone();
        rest.extend(prefix.clone().push(samples[2]).unwrap());
        assert_eq!(rest, expected);
        let tail = prefix.push(samples[2]).unwrap();
        assert_eq!([first, tail].concat(), expected);
        assert!(prefix.ended());
        assert!(prefix.push(samples[2]).is_err());
    }

    #[test]
    fn native_no_compensation_preserves_spacing_transfer_and_short_taps() {
        let recipe = BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())
            .unwrap()
            .with_dab_recovery(DabRecoveryMode::NoCompensation);
        let mut p = RoundStrokePlanner::new(recipe.clone(), 64).unwrap();
        assert!(p
            .push(sample(BrushPhase::Down, 10., 0.01, 1000))
            .unwrap()
            .is_empty());
        assert!(p
            .push(sample(BrushPhase::Move, 11., 0.015, 2000))
            .unwrap()
            .is_empty());
        let dabs = p.push(sample(BrushPhase::Move, 16., 0.02, 3000)).unwrap();
        assert_eq!(dabs.len(), 1);
        assert!((dabs[0].position[0] - 15.).abs() < 1e-9);
        assert!(dabs[0].attributes.ceiling > 0. && dabs[0].attributes.ceiling < 0.03);
        assert_eq!(dabs[0].attributes, recipe.dab_at(dabs[0].pressure));
        p.push(sample(BrushPhase::Up, 16., 0., 4000)).unwrap();

        let mut tap = RoundStrokePlanner::new(recipe.clone(), 64).unwrap();
        assert!(tap
            .push(sample(BrushPhase::Down, 10., 0.01, 1000))
            .unwrap()
            .is_empty());
        let dabs = tap.push(sample(BrushPhase::Up, 10., 0., 2000)).unwrap();
        assert_eq!(dabs.len(), 2);
        assert_eq!(
            dabs[0].attributes,
            recipe.dab_at(recipe.pressure_lut().sample(0.01))
        );
        assert!(dabs[0].attributes.ceiling < 0.03);
        assert_eq!(dabs[1].attributes.ceiling, 0.);
    }

    #[test]
    fn rejected_batch_does_not_consume_recipe_or_sampling_carry() {
        let recipe =
            BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear()).unwrap();
        let mut p = RoundStrokePlanner::new(recipe, 2).unwrap();
        p.push(sample(BrushPhase::Down, 0., 0.4, 1000)).unwrap();
        assert_eq!(
            p.push(sample(BrushPhase::Move, 200., 0.4, 2000)),
            Err(EngineError::BudgetExceeded)
        );
        assert_eq!(p.emitted(), 0);
        let tap = p.push(sample(BrushPhase::Up, 0., 0., 3000)).unwrap();
        assert_eq!(tap.len(), 2);
        assert_eq!(tap[0].pressure, 0.4);
        assert!(p.ended());
    }
}
