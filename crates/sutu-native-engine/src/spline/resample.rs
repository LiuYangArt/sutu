//! Legacy openStrokeResample.ts, geometric points only. The original fitter
//! discards all non-position properties for fitting; pose stays on capture.
use super::*;
#[derive(Clone, Debug)]
pub struct ArcLengthInfo {
    pub cumulative: Vec<f64>,
    pub total: f64,
}
impl ArcLengthInfo {
    pub fn new(points: &[SplinePoint]) -> Self {
        let mut cumulative = vec![0.; points.len()];
        let mut total = 0.;
        for (i, pair) in points.windows(2).enumerate() {
            total += distance(pair[0], pair[1]);
            cumulative[i + 1] = total;
        }
        Self { cumulative, total }
    }
    pub fn nearest_index(&self, target: f64) -> usize {
        // Old linear scan chooses the first equal distance. Sorted arc
        // lengths allow exactly the same result without full scans.
        if self.cumulative.is_empty() {
            return 0;
        }
        let right = self.cumulative.partition_point(|v| *v < target);
        if right == 0 {
            return 0;
        }
        let i = if right >= self.cumulative.len() {
            self.cumulative.len() - 1
        } else if (target - self.cumulative[right - 1]).abs()
            <= (self.cumulative[right] - target).abs()
        {
            right - 1
        } else {
            right
        };
        let value = self.cumulative[i];
        self.cumulative.partition_point(|v| *v < value)
    }
}
pub fn resample_open(points: &[SplinePoint], step: f64) -> Result<Vec<SplinePoint>, EngineError> {
    if points.len() > MAX_SPLINE_SOURCE {
        return Err(EngineError::BudgetExceeded);
    }
    if !step.is_finite() || points.iter().any(|p| !valid_point(*p)) {
        return Err(EngineError::InvalidStroke);
    }
    if points.len() <= 2 {
        return Ok(points.to_vec());
    }
    let step = step.max(0.5);
    let arc = ArcLengthInfo::new(points);
    if arc.total < 6. || arc.total <= step * 2. {
        return Ok(points.to_vec());
    }
    if (arc.total / step).ceil() >= MAX_SPLINE_SOURCE as f64 {
        return Err(EngineError::BudgetExceeded);
    }
    let mut result = vec![points[0]];
    let mut i = 1;
    let mut target = step;
    while target < arc.total - EPS {
        while i < points.len() - 1 && arc.cumulative[i] < target {
            i += 1;
        }
        let t = ((target - arc.cumulative[i - 1])
            / (arc.cumulative[i] - arc.cumulative[i - 1]).max(EPS))
        .clamp(0., 1.);
        result.push(std::array::from_fn(|axis| {
            points[i - 1][axis] + (points[i][axis] - points[i - 1][axis]) * t
        }));
        target += step;
    }
    result.push(*points.last().unwrap());
    Ok(result)
}
