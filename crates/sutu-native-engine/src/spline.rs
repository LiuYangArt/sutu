//! Geometry of a held-stroke / lasso editable cubic path. No document,
//! input owner, GPU or UI side effects. Distinct from pressure/tone curves.
mod anchors;
mod contour;
mod fit;
mod open_fit;
mod wave;
pub use anchors::{build_anchors, is_turn_role};
pub use fit::{fit_stroke, FitOptions, FitResult};
mod resample;
mod sampling;
pub use contour::{export_contour, ContourPoint};
pub use resample::{resample_open, ArcLengthInfo};
pub use sampling::{
    sample_stroke, Pose, PoseCurve, PoseSample, SplineStrokePoint, MAX_SPLINE_SAMPLES,
};

use crate::EngineError;
pub type SplinePoint = [f64; 2];
pub const MAX_SPLINE_SOURCE: usize = 8192;
pub const MAX_SPLINE_ANCHORS: usize = 8192;
const SUBDIVISIONS: usize = 28;
const EPS: f64 = 1e-6;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AnchorKind {
    Smooth,
    Corner,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AnchorRole {
    Endpoint,
    Turn,
    Support,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SplineAnchor {
    pub position: SplinePoint,
    pub handle_in: SplinePoint,
    pub handle_out: SplinePoint,
    pub kind: AnchorKind,
    pub role: AnchorRole,
}
impl SplineAnchor {
    pub fn corner(position: SplinePoint, role: AnchorRole) -> Self {
        Self {
            position,
            handle_in: position,
            handle_out: position,
            kind: AnchorKind::Corner,
            role,
        }
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct SplinePath {
    anchors: Vec<SplineAnchor>,
    closed: bool,
}
impl SplinePath {
    pub fn new(anchors: Vec<SplineAnchor>, closed: bool) -> Result<Self, EngineError> {
        if anchors.len() > MAX_SPLINE_ANCHORS {
            return Err(EngineError::BudgetExceeded);
        }
        if anchors.iter().any(|a| {
            ![a.position, a.handle_in, a.handle_out]
                .into_iter()
                .all(valid_point)
        }) {
            return Err(EngineError::InvalidStroke);
        }
        Ok(Self { anchors, closed })
    }
    pub fn anchors(&self) -> &[SplineAnchor] {
        &self.anchors
    }
    pub fn closed(&self) -> bool {
        self.closed
    }
    pub fn segment_count(&self) -> usize {
        if self.anchors.len() < 2 {
            0
        } else {
            self.anchors.len() - usize::from(!self.closed)
        }
    }
    pub fn segment(&self, index: usize) -> Option<(&SplineAnchor, &SplineAnchor)> {
        if index >= self.segment_count() {
            return None;
        }
        Some((
            &self.anchors[index],
            &self.anchors[(index + 1) % self.anchors.len()],
        ))
    }
    pub fn evaluate(&self, index: usize, t: f64) -> Option<SplinePoint> {
        let (a, b) = self.segment(index)?;
        Some(evaluate(a, b, t))
    }
}
fn valid_point(point: SplinePoint) -> bool {
    point
        .into_iter()
        .all(|v| v.is_finite() && v.abs() <= 65536.)
}
fn distance(a: SplinePoint, b: SplinePoint) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}
fn evaluate(a: &SplineAnchor, b: &SplineAnchor, t: f64) -> SplinePoint {
    let t = t.clamp(0., 1.);
    std::array::from_fn(|i| {
        let inv = 1. - t;
        inv * inv * inv * a.position[i]
            + 3. * inv * inv * t * a.handle_out[i]
            + 3. * inv * t * t * b.handle_in[i]
            + t * t * t * b.position[i]
    })
}
