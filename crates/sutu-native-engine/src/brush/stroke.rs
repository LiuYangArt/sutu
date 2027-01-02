//! Typed immutable stroke payload for the single document sequencer. Raw
//! reference inputs remain available to replay the old algorithm; the native
//! contact owner incrementally plans ordinary Round strokes once.
use super::{
    planner::MAX_STROKE_DABS, BrushPhase, BrushRecipe, BrushSample, RoundDab, RoundStrokePlanner,
};
use crate::{CanvasSize, EngineError, Limits, Stroke};
use std::{borrow::Cow, sync::Arc};

#[derive(Clone, Debug, PartialEq)]
enum RoundInput {
    Raw(Vec<BrushSample>),
    Planned(Arc<PlannedRound>),
}
#[derive(Clone, Debug, PartialEq)]
struct PlannedRound {
    first: BrushSample,
    last: BrushSample,
    sample_count: usize,
    dabs: Arc<Vec<RoundDab>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RoundStroke {
    recipe: BrushRecipe,
    input: RoundInput,
}

/// Bounded streaming planner for one physical contact. Each raw sample is
/// processed exactly once; only real emitted dabs and the two raw edge samples
/// survive. An immutable preview shares the dab buffer until a new dab arrives.
pub struct RoundStrokeBuilder {
    planner: RoundStrokePlanner,
    first: Option<BrushSample>,
    last: Option<BrushSample>,
    sample_count: usize,
    dabs: Arc<Vec<RoundDab>>,
}
impl RoundStrokeBuilder {
    pub fn new(recipe: BrushRecipe) -> Result<Self, EngineError> {
        Ok(Self {
            planner: RoundStrokePlanner::new(recipe, MAX_STROKE_DABS)?,
            first: None,
            last: None,
            sample_count: 0,
            dabs: Arc::new(Vec::new()),
        })
    }
    pub fn push(&mut self, sample: BrushSample) -> Result<(), EngineError> {
        let count = self
            .sample_count
            .checked_add(1)
            .ok_or(EngineError::BudgetExceeded)?;
        let next = self.planner.push(sample)?;
        if !next.is_empty() {
            Arc::make_mut(&mut self.dabs).extend(next);
        }
        self.first.get_or_insert(sample);
        self.last = Some(sample);
        self.sample_count = count;
        Ok(())
    }
    pub fn snapshot(&self) -> Option<RoundStroke> {
        Some(RoundStroke {
            recipe: self.planner.recipe().clone(),
            input: RoundInput::Planned(Arc::new(PlannedRound {
                first: self.first?,
                last: self.last?,
                sample_count: self.sample_count,
                dabs: self.dabs.clone(),
            })),
        })
    }
}

impl RoundStroke {
    pub fn new(recipe: BrushRecipe, samples: Vec<BrushSample>) -> Self {
        Self {
            recipe,
            input: RoundInput::Raw(samples),
        }
    }
    pub fn recipe(&self) -> &BrushRecipe {
        &self.recipe
    }
    /// Present only on the explicit reference/replay path, never a fabricated
    /// truncated sample slice for the streamed native payload.
    pub fn raw_samples(&self) -> Option<&[BrushSample]> {
        match &self.input {
            RoundInput::Raw(samples) => Some(samples),
            _ => None,
        }
    }
    pub fn first_sample(&self) -> Option<BrushSample> {
        match &self.input {
            RoundInput::Raw(samples) => samples.first().copied(),
            RoundInput::Planned(plan) => Some(plan.first),
        }
    }
    pub fn last_sample(&self) -> Option<BrushSample> {
        match &self.input {
            RoundInput::Raw(samples) => samples.last().copied(),
            RoundInput::Planned(plan) => Some(plan.last),
        }
    }
    pub fn sample_count(&self) -> usize {
        match &self.input {
            RoundInput::Raw(samples) => samples.len(),
            RoundInput::Planned(plan) => plan.sample_count,
        }
    }
    pub(crate) fn validate(
        &self,
        size: CanvasSize,
        limits: Limits,
        complete: bool,
    ) -> Result<(), EngineError> {
        let first = self.first_sample().ok_or(EngineError::InvalidStroke)?;
        let last = self.last_sample().ok_or(EngineError::InvalidStroke)?;
        first.validate()?;
        last.validate()?;
        if first.phase != BrushPhase::Down
            || (last.phase == BrushPhase::Up) != complete
            || (complete && self.sample_count() < 2)
        {
            return Err(EngineError::InvalidStroke);
        }
        if first.position[0] < 0.
            || first.position[1] < 0.
            || first.position[0] >= f64::from(size.width())
            || first.position[1] >= f64::from(size.height())
        {
            return Err(EngineError::OutOfBounds);
        }
        match &self.input {
            RoundInput::Raw(samples) => {
                if samples.len() > limits.max_points {
                    return Err(EngineError::InvalidStroke);
                }
                for (i, sample) in samples.iter().enumerate() {
                    sample.validate()?;
                    let expected = if i == 0 {
                        BrushPhase::Down
                    } else if complete && i == samples.len() - 1 {
                        BrushPhase::Up
                    } else {
                        BrushPhase::Move
                    };
                    if sample.phase != expected
                        || (i > 0 && sample.time_us <= samples[i - 1].time_us)
                    {
                        return Err(EngineError::InvalidStroke);
                    }
                }
            }
            // Only the builder can construct this lane. Its planner validates
            // every sample, time, phase, recipe and emitted dab before append.
            RoundInput::Planned(plan) => {
                if Self::dab_budget(limits) == 0 || plan.dabs.len() > Self::dab_budget(limits) {
                    return Err(EngineError::BudgetExceeded);
                }
            }
        }
        Ok(())
    }
    fn dab_budget(limits: Limits) -> usize {
        limits.max_raster_work.min(MAX_STROKE_DABS as u64) as usize
    }
    /// Prefix work is never finalized. The same exact Up rule in the planner
    /// produces the terminal suffix; the native worker never replays raw input.
    pub fn dabs(&self, limits: Limits) -> Result<Vec<RoundDab>, EngineError> {
        self.dab_view(limits).map(Cow::into_owned)
    }
    pub fn dab_view(&self, limits: Limits) -> Result<Cow<'_, [RoundDab]>, EngineError> {
        let budget = Self::dab_budget(limits);
        match &self.input {
            RoundInput::Raw(samples) => {
                let mut planner = RoundStrokePlanner::new(self.recipe.clone(), budget)?;
                let mut dabs = Vec::new();
                for sample in samples {
                    dabs.extend(planner.push(*sample)?);
                }
                Ok(Cow::Owned(dabs))
            }
            RoundInput::Planned(plan) => {
                if budget == 0 || plan.dabs.len() > budget {
                    return Err(EngineError::BudgetExceeded);
                }
                Ok(Cow::Borrowed(&plan.dabs))
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum PaintStroke {
    Reference(Stroke),
    Round(RoundStroke),
}
impl From<Stroke> for PaintStroke {
    fn from(stroke: Stroke) -> Self {
        Self::Reference(stroke)
    }
}
impl From<RoundStroke> for PaintStroke {
    fn from(stroke: RoundStroke) -> Self {
        Self::Round(stroke)
    }
}
impl PaintStroke {
    pub fn reference(&self) -> Option<&Stroke> {
        if let Self::Reference(stroke) = self {
            Some(stroke)
        } else {
            None
        }
    }
    pub fn round(&self) -> Option<&RoundStroke> {
        if let Self::Round(stroke) = self {
            Some(stroke)
        } else {
            None
        }
    }
    /// Keep the old raw prefix bound for reference input, and bound streamed
    /// preview by actual planned dabs, not the length of a held contact.
    pub(crate) fn preview_budget_ok<'a>(
        strokes: impl Iterator<Item = &'a PaintStroke>,
        limits: Limits,
    ) -> bool {
        let (mut raw, mut planned) = (0usize, 0usize);
        for stroke in strokes {
            match stroke {
                Self::Reference(s) => raw = raw.saturating_add(s.points.len()),
                Self::Round(s) => match &s.input {
                    RoundInput::Raw(samples) => raw = raw.saturating_add(samples.len()),
                    RoundInput::Planned(plan) => planned = planned.saturating_add(plan.dabs.len()),
                },
            }
        }
        raw <= limits.max_points && planned <= RoundStroke::dab_budget(limits)
    }
    pub(crate) fn validate(
        &self,
        size: CanvasSize,
        limits: Limits,
        complete: bool,
    ) -> Result<(), EngineError> {
        match self {
            Self::Reference(s) => s.validate(size, limits),
            Self::Round(s) => s.validate(size, limits, complete),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brush::{DabRecoveryMode, PressureLut, RoundBrushSettings, StrokeComposite};
    #[test]
    fn streamed_prefix_and_terminal_match_reference_with_frozen_pressure_and_smoothing() {
        for (scale, mode) in [
            (None, DabRecoveryMode::NoCompensation),
            (Some(1.25), DabRecoveryMode::NoCompensation),
            (None, DabRecoveryMode::Standard),
        ] {
            let recipe = BrushRecipe::round_v1(
                RoundBrushSettings {
                    size_px: 13.,
                    hardness: 0.65,
                    flow: 0.42,
                    pressure_size: true,
                    pressure_flow: true,
                    ..Default::default()
                },
                PressureLut::linear(),
            )
            .unwrap()
            .with_dab_recovery(mode)
            .with_basic_smoothing(scale)
            .unwrap()
            .with_composite(StrokeComposite::TransparentErase);
            let mut builder = RoundStrokeBuilder::new(recipe.clone()).unwrap();
            let samples = (0..8192)
                .map(|i| {
                    let t = f64::from(i) * 0.005;
                    BrushSample {
                        position: [400. + 80. * t.cos(), 400. + 60. * t.sin()],
                        pressure: if i == 8191 {
                            0.
                        } else {
                            0.4 + 0.35 * (t * 3.).sin()
                        },
                        tilt_deg: [12., -4.],
                        rotation_deg: 120.,
                        time_us: (i as u64 + 1) * 5000,
                        phase: if i == 0 {
                            BrushPhase::Down
                        } else if i == 8191 {
                            BrushPhase::Up
                        } else {
                            BrushPhase::Move
                        },
                    }
                })
                .collect::<Vec<_>>();
            let mut prior = None;
            for (i, &sample) in samples.iter().enumerate() {
                builder.push(sample).unwrap();
                if [63, 1023, 4095, 8190, 8191].contains(&i) {
                    let streaming = builder.snapshot().unwrap();
                    let oracle = RoundStroke::new(recipe.clone(), samples[..=i].to_vec());
                    assert_eq!(streaming.sample_count(), i + 1);
                    assert_eq!(streaming.first_sample(), Some(samples[0]));
                    assert_eq!(streaming.last_sample(), Some(sample));
                    assert!(streaming.raw_samples().is_none());
                    assert!(matches!(
                        streaming.dab_view(Limits::default()).unwrap(),
                        Cow::Borrowed(_)
                    ));
                    assert_eq!(
                        streaming.dabs(Limits::default()).unwrap(),
                        oracle.dabs(Limits::default()).unwrap()
                    );
                    if let Some((saved, expected)) = prior.take() {
                        let saved: RoundStroke = saved;
                        assert_eq!(saved.dabs(Limits::default()).unwrap(), expected);
                    }
                    prior = Some((
                        streaming.clone(),
                        streaming.dabs(Limits::default()).unwrap(),
                    ));
                }
            }
            let committed = builder.snapshot().unwrap();
            assert!(committed
                .validate(
                    CanvasSize::new(1024, 1024).unwrap(),
                    Limits::default(),
                    true
                )
                .is_ok());
            assert!(builder.push(samples[8191]).is_err());
        }
    }
}
