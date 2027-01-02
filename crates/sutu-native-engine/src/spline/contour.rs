//! Legacy lassoSplineContourExporter.ts: preserve straight polygon segments
//! and anchor semantics, sample curved segments per arc length.
use super::*;
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ContourPoint {
    pub position: SplinePoint,
    pub polygonal: bool,
}
impl From<&SplineAnchor> for ContourPoint {
    fn from(a: &SplineAnchor) -> Self {
        Self {
            position: a.position,
            polygonal: a.kind == AnchorKind::Corner,
        }
    }
}
fn resolve_t(lut: &[f64; SUBDIVISIONS + 1], total: f64, s: f64) -> f64 {
    if total <= EPS {
        return s;
    }
    let right = lut
        .partition_point(|v| *v / total < s)
        .clamp(1, SUBDIVISIONS);
    let a = lut[right - 1] / total;
    let b = lut[right] / total;
    let t = (s - a) / (b - a).max(EPS);
    {
        let left_t = (right - 1) as f64 / SUBDIVISIONS as f64;
        let right_t = right as f64 / SUBDIVISIONS as f64;
        left_t + (right_t - left_t) * t
    }
}
pub fn export_contour(path: &SplinePath, spacing: f64) -> Result<Vec<ContourPoint>, EngineError> {
    if !spacing.is_finite() {
        return Err(EngineError::InvalidStroke);
    }
    let Some((first, _)) = path.segment(0) else {
        return Ok(vec![]);
    };
    let spacing = spacing.max(3.);
    let mut out = vec![ContourPoint::from(first)];
    for i in 0..path.segment_count() {
        let (a, b) = path.segment(i).unwrap();
        if distance(a.handle_out, a.position) <= 0.01 && distance(b.handle_in, b.position) <= 0.01 {
            if out.len() == crate::MAX_POLYGON_POINTS {
                return Err(EngineError::BudgetExceeded);
            }
            out.push(b.into());
            continue;
        }
        let mut lut = [0.; SUBDIVISIONS + 1];
        let mut previous = evaluate(a, b, 0.);
        for step in 1..=SUBDIVISIONS {
            let p = evaluate(a, b, step as f64 / SUBDIVISIONS as f64);
            lut[step] = lut[step - 1] + distance(p, previous);
            previous = p;
        }
        let total = lut[SUBDIVISIONS];
        let count = ((total / spacing).ceil() as usize).max(4);
        if count > crate::MAX_POLYGON_POINTS - out.len() {
            return Err(EngineError::BudgetExceeded);
        }
        for j in 1..count {
            let t = resolve_t(&lut, total, j as f64 / count as f64);
            out.push(ContourPoint {
                position: evaluate(a, b, t),
                polygonal: false,
            });
        }
        out.push(b.into());
    }
    if path.closed() {
        if out.len() == crate::MAX_POLYGON_POINTS {
            return Err(EngineError::BudgetExceeded);
        }
        out.push(out[0]);
    }
    Ok(out)
}
