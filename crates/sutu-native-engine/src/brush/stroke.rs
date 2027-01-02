//! Typed immutable stroke payload for the single document sequencer. The
//! reference brush remains available for exact prior regression fixtures.
use super::{BrushPhase, BrushRecipe, BrushSample, RoundDab, RoundStrokePlanner};
use crate::{CanvasSize, EngineError, Limits, Stroke};

#[derive(Clone, Debug, PartialEq)]
pub struct RoundStroke {
    recipe: BrushRecipe,
    samples: Vec<BrushSample>,
}
impl RoundStroke {
    pub fn new(recipe: BrushRecipe, samples: Vec<BrushSample>) -> Self {
        Self { recipe, samples }
    }
    pub fn recipe(&self) -> &BrushRecipe {
        &self.recipe
    }
    pub fn samples(&self) -> &[BrushSample] {
        &self.samples
    }
    pub(crate) fn validate(
        &self,
        size: CanvasSize,
        limits: Limits,
        complete: bool,
    ) -> Result<(), EngineError> {
        if self.samples.is_empty() || self.samples.len() > limits.max_points {
            return Err(EngineError::InvalidStroke);
        }
        for (i, sample) in self.samples.iter().enumerate() {
            sample.validate()?;
            let expected = if i == 0 {
                BrushPhase::Down
            } else if complete && i == self.samples.len() - 1 {
                BrushPhase::Up
            } else {
                BrushPhase::Move
            };
            if sample.phase != expected {
                return Err(EngineError::InvalidStroke);
            }
            // Only the fresh Down must be inside. Held Move/Up preserve
            // signed document coordinates so the already bounded bin planner
            // clips the footprint instead of canceling or painting a clamped
            // path along the canvas edge.
            if i == 0
                && (sample.position[0] < 0.
                    || sample.position[1] < 0.
                    || sample.position[0] >= f64::from(size.width())
                    || sample.position[1] >= f64::from(size.height()))
            {
                return Err(EngineError::OutOfBounds);
            }
            if i > 0 && sample.time_us <= self.samples[i - 1].time_us {
                return Err(EngineError::InvalidStroke);
            }
        }
        if complete && self.samples.len() < 2 {
            return Err(EngineError::InvalidStroke);
        }
        Ok(())
    }
    /// Prefix work is never finalized. The Up sample of a complete stroke is
    /// the same terminal rule consumed by the planner in authoritative work.
    pub fn dabs(&self, limits: Limits) -> Result<Vec<RoundDab>, EngineError> {
        let mut planner = RoundStrokePlanner::new(
            self.recipe.clone(),
            limits.max_raster_work.min(65_536) as usize,
        )?;
        let mut dabs = Vec::new();
        for sample in &self.samples {
            dabs.extend(planner.push(*sample)?);
        }
        Ok(dabs)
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
    pub fn point_count(&self) -> usize {
        match self {
            Self::Reference(s) => s.points.len(),
            Self::Round(s) => s.samples.len(),
        }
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
