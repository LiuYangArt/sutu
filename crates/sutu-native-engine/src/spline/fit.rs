//! Legacy fitStrokeToCubicSpline.ts orchestration. A bounded, pure cold-path
//! operation; caller keeps the original stroke if fitting fails.
use super::{
    anchors::{add, dot, scale, signed_turn, sub},
    open_fit::{fit_open, perpendicular},
    *,
};
use std::f64::consts::PI;
#[derive(Clone, Copy, Debug)]
pub struct FitOptions {
    pub rdp_tolerance: f64,
    pub max_anchors: usize,
    pub close_threshold: f64,
    pub min_spacing: f64,
    pub smoothing_passes: usize,
    pub closed: Option<bool>,
    pub prefer_ellipse: bool,
}
impl Default for FitOptions {
    fn default() -> Self {
        Self {
            rdp_tolerance: 4.2,
            max_anchors: 9,
            close_threshold: 6.,
            min_spacing: 28.,
            smoothing_passes: 3,
            closed: None,
            prefer_ellipse: true,
        }
    }
}
#[derive(Clone, Debug)]
pub struct FitResult {
    pub path: SplinePath,
    pub auto_closed: bool,
    pub can_convert_to_circle: bool,
    pub converted_to_circle: bool,
    pub original_points: usize,
    pub simplified_points: usize,
    pub resampled_points: usize,
    pub smoothed_points: usize,
    pub max_error: f64,
    pub mean_error: f64,
    pub soft_budget_exceeded: bool,
}
fn smooth(mut p: Vec<SplinePoint>, closed: bool, passes: usize) -> Vec<SplinePoint> {
    if p.len() <= 2 {
        return p;
    }
    for _ in 0..passes {
        p = (0..p.len())
            .map(|i| {
                if !closed && (i == 0 || i + 1 == p.len()) {
                    return p[i];
                }
                let prev = p[(i + p.len() - 1) % p.len()];
                let next = p[(i + 1) % p.len()];
                std::array::from_fn(|j| prev[j] * 0.25 + p[i][j] * 0.5 + next[j] * 0.25)
            })
            .collect();
    }
    p
}
fn rdp_count(p: &[SplinePoint], tolerance: f64) -> usize {
    if p.len() <= 2 {
        return p.len();
    }
    // Same first-maximum split as TS, but no recursive stack/point copying.
    let mut count = 2;
    let mut stack = vec![(0, p.len() - 1)];
    while let Some((l, r)) = stack.pop() {
        let (mut max, mut split) = (0., l);
        for i in l + 1..r {
            let d = perpendicular(p[i], p[l], p[r]);
            if d > max {
                max = d;
                split = i;
            }
        }
        if max > tolerance && split > l {
            count += 1;
            stack.push((l, split));
            stack.push((split, r));
        }
    }
    count
}
fn can_close(p: &[SplinePoint]) -> bool {
    if p.len() <= 3 {
        return false;
    }
    let length = ArcLengthInfo::new(p).total;
    length >= 72.
        && distance(p[0], p[p.len() - 1]) / length <= 0.1
        && p.windows(3)
            .map(|w| signed_turn(w[0], w[1], w[2]).abs())
            .sum::<f64>()
            >= PI
}
fn bounds(p: &[SplinePoint], center: SplinePoint, axis: SplinePoint) -> [f64; 2] {
    p.iter()
        .fold([f64::INFINITY, f64::NEG_INFINITY], |b, &point| {
            let v = dot(sub(point, center), axis);
            [b[0].min(v), b[1].max(v)]
        })
}
fn ellipse(p: &[SplinePoint]) -> Vec<SplineAnchor> {
    let n = p.len() as f64;
    let mean = scale(p.iter().copied().fold([0., 0.], add), 1. / n);
    let (mut xx, mut xy, mut yy) = (0., 0., 0.);
    for point in p {
        let [x, y] = sub(*point, mean);
        xx += x * x;
        xy += x * y;
        yy += y * y;
    }
    let angle = 0.5 * (2. * xy / n).atan2(xx / n - yy / n);
    let u = [angle.cos(), angle.sin()];
    let v = [-u[1], u[0]];
    let bu = bounds(p, mean, u);
    let bv = bounds(p, mean, v);
    let ru = 4f64.max((bu[1] - bu[0]) * 0.5);
    let rv = 4f64.max((bv[1] - bv[0]) * 0.5);
    let center = add(
        add(mean, scale(u, (bu[1] + bu[0]) * 0.5)),
        scale(v, (bv[1] + bv[0]) * 0.5),
    );
    let k = 4. / 3. * (PI / 8.).tan();
    let hu = scale(u, k * ru);
    let hv = scale(v, k * rv);
    [
        (add(center, scale(u, ru)), hv),
        (add(center, scale(v, rv)), scale(hu, -1.)),
        (add(center, scale(u, -ru)), scale(hv, -1.)),
        (add(center, scale(v, -rv)), hu),
    ]
    .into_iter()
    .map(|(position, h)| SplineAnchor {
        position,
        handle_in: sub(position, h),
        handle_out: add(position, h),
        kind: AnchorKind::Smooth,
        role: AnchorRole::Turn,
    })
    .collect()
}
pub fn fit_stroke(points: &[SplinePoint], o: FitOptions) -> Result<FitResult, EngineError> {
    if points.len() > MAX_SPLINE_SOURCE || o.max_anchors > 64 || o.smoothing_passes > 16 {
        return Err(EngineError::BudgetExceeded);
    }
    if [o.rdp_tolerance, o.close_threshold, o.min_spacing]
        .iter()
        .any(|n| !n.is_finite())
    {
        return Err(EngineError::InvalidStroke);
    }
    let mut p = Vec::with_capacity(points.len());
    for &point in points {
        if !point.iter().all(|v| v.is_finite()) {
            continue;
        }
        if !valid_point(point) {
            return Err(EngineError::InvalidStroke);
        }
        if p.last().is_none_or(|&prev| distance(prev, point) > 0.35) {
            p.push(point);
        }
    }
    let n = p.len();
    let auto = n >= 3 && distance(p[0], p[n - 1]) <= o.close_threshold;
    let closed = n > 0 && o.closed.unwrap_or(auto);
    let mut result = FitResult {
        path: SplinePath::new(vec![], false)?,
        auto_closed: auto,
        can_convert_to_circle: false,
        converted_to_circle: false,
        original_points: n,
        simplified_points: 0,
        resampled_points: 0,
        smoothed_points: 0,
        max_error: 0.,
        mean_error: 0.,
        soft_budget_exceeded: false,
    };
    if n == 0 {
        return Ok(result);
    }
    if closed && p.len() >= 2 && distance(p[0], p[p.len() - 1]) <= o.close_threshold {
        p.pop();
    }
    if closed {
        result.resampled_points = p.len();
        let p = smooth(p, true, o.smoothing_passes);
        result.smoothed_points = p.len();
        result.simplified_points = rdp_count(&p, o.rdp_tolerance.max(0.));
        let count = o.max_anchors.max(3).min(p.len());
        let fit = if p.len() <= 3 {
            p
        } else {
            (0..count)
                .map(|i| p[((i as f64 / count as f64 * p.len() as f64).floor() as usize) % p.len()])
                .collect()
        };
        result.path = SplinePath::new(
            build_anchors(&fit, &vec![AnchorRole::Turn; fit.len()], true, None)?,
            true,
        )?;
        return Ok(result);
    }
    let p = resample_open(&p, 3.)?;
    result.resampled_points = p.len();
    let p = smooth(p, false, o.smoothing_passes);
    result.smoothed_points = p.len();
    result.simplified_points = p.len();
    result.can_convert_to_circle = can_close(&p);
    result.converted_to_circle = result.can_convert_to_circle && o.prefer_ellipse;
    if result.converted_to_circle {
        result.auto_closed = true;
        result.path = SplinePath::new(ellipse(&p), true)?;
        return Ok(result);
    }
    let (indices, roles) = if p.len() <= 2 {
        (
            (0..p.len()).collect::<Vec<_>>(),
            vec![AnchorRole::Endpoint; p.len()],
        )
    } else {
        let fit = fit_open(
            &p,
            o.rdp_tolerance.max(0.),
            o.max_anchors.max(2),
            o.min_spacing.max(0.),
        );
        result.max_error = fit.metrics.max;
        result.mean_error = fit.metrics.mean;
        result.soft_budget_exceeded = fit.soft_budget_exceeded;
        (fit.indices, fit.roles)
    };
    let fit = indices.iter().map(|&i| p[i]).collect::<Vec<_>>();
    result.path = SplinePath::new(
        build_anchors(&fit, &roles, false, Some((&p, &indices)))?,
        false,
    )?;
    Ok(result)
}
