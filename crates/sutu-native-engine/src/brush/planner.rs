//! Round-tip, no-smoothing pressure pipeline. The ordering, short tap recovery
//! and terminal rules follow KritaPressurePipeline.processDirectSample.
//! Optional legacy renderer recovery is applied after the unchanged sampler.
//! Smoothing and additional dynamics remain separate gates.
use super::{BrushRecipe, DabAttributes, DabRecoveryMode, SegmentRequest, SegmentSampler};
use crate::EngineError;

const EPSILON: f64 = 1e-6;
const LOW_PRESSURE_INITIAL_DAB_MAX: f64 = 0.08;
const BUILDUP_INTERVAL_US: f64 = 200_000.;
const MAX_STROKE_DABS: usize = 65_536;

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
            .any(|v| !v.is_finite() || !(0. ..=15_000.).contains(&v))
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
        Ok(Self {
            recipe,
            sampler: SegmentSampler::default(),
            previous: None,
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
        if self.ended || (self.previous.is_none() != (sample.phase == BrushPhase::Down)) {
            return Err(EngineError::InvalidStroke);
        }
        let next = PaintInfo {
            position: sample.position,
            pressure: self.recipe.pressure_lut().sample(sample.pressure),
            time_us: sample.time_us,
        };
        let mut sampler = self.sampler;
        let mut infos = Vec::new();
        if let Some(from) = self.previous {
            if next.time_us <= from.time_us {
                return Err(EngineError::InvalidStroke);
            }
            let d =
                (next.position[0] - from.position[0]).hypot(next.position[1] - from.position[1]);
            let ts = sampler.sample(SegmentRequest {
                distance_px: d,
                duration_us: (next.time_us - from.time_us) as f64,
                spacing_px: self.recipe.spacing_at(next.pressure),
                max_interval_us: BUILDUP_INTERVAL_US,
                timed: self.recipe.settings().buildup,
            })?;
            infos.extend(ts.into_iter().map(|t| from.mix(next, t)));
            if sample.phase == BrushPhase::Up {
                if self.pipeline_emitted == 0
                    && from.pressure > EPSILON
                    && !infos.iter().any(|p| p.pressure > EPSILON)
                {
                    infos.insert(0, from);
                }
                if infos.last().is_none_or(|tail| tail.terminal_differs(next)) {
                    infos.push(next);
                }
            }
        } else if next.pressure > EPSILON && next.pressure <= LOW_PRESSURE_INITIAL_DAB_MAX {
            infos.push(next);
        }
        let next_pipeline_count = self
            .pipeline_emitted
            .checked_add(infos.len())
            .ok_or(EngineError::BudgetExceeded)?;
        // Exactly the legacy processPoint recovery lane: only when the
        // sampler yielded no dabs, on real Down/Move and positive raw pressure.
        // In native V3 every accepted sample has a unique sequence; no
        // duplicate pointIndex needs a second guard in the brush.
        let mode = self.recipe.dab_recovery();
        let inject = infos.is_empty()
            && sample.phase != BrushPhase::Up
            && match mode {
                DabRecoveryMode::DirectReference => false,
                DabRecoveryMode::Standard => sample.pressure > 0. && sample.pressure <= 0.08,
                DabRecoveryMode::NativeFallback => sample.pressure > 0. && sample.pressure <= 0.2,
                DabRecoveryMode::Guarantee => sample.pressure > 0.,
            };
        if inject {
            infos.push(next);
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
        self.previous = Some(next);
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
