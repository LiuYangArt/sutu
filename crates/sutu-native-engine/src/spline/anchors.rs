//! Legacy fitStrokeToCubicSplineAnchors.ts. Handle geometry, role-aware
//! tangent and curve-fold damping; source arc lengths are computed once.
use super::*;
pub(super) fn sub(a: SplinePoint, b: SplinePoint) -> SplinePoint {
    [a[0] - b[0], a[1] - b[1]]
}
pub(super) fn add(a: SplinePoint, b: SplinePoint) -> SplinePoint {
    [a[0] + b[0], a[1] + b[1]]
}
pub(super) fn scale(a: SplinePoint, s: f64) -> SplinePoint {
    [a[0] * s, a[1] * s]
}
pub(super) fn dot(a: SplinePoint, b: SplinePoint) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}
pub(super) fn norm(a: SplinePoint) -> Option<SplinePoint> {
    let l = a[0].hypot(a[1]);
    (l > EPS).then(|| [a[0] / l, a[1] / l])
}
pub(super) fn signed_turn(previous: SplinePoint, point: SplinePoint, next: SplinePoint) -> f64 {
    let a = sub(point, previous);
    let b = sub(next, point);
    if a[0].hypot(a[1]) <= EPS || b[0].hypot(b[1]) <= EPS {
        0.
    } else {
        (a[0] * b[1] - a[1] * b[0]).atan2(dot(a, b))
    }
}
fn tangent(previous: SplinePoint, point: SplinePoint, next: SplinePoint) -> SplinePoint {
    norm(sub(next, previous))
        .or_else(|| norm(sub(next, point)))
        .or_else(|| norm(sub(point, previous)))
        .unwrap_or([1., 0.])
}
fn bounds(length: f64, ratio: f64) -> [f64; 2] {
    let max = 0.01f64.max(length * ratio);
    [max.min(0.01f64.max(3.5).max(length * 0.16)), max]
}
fn turn_ratio(angle: f64, previous: f64, next: f64) -> f64 {
    let severity = (angle / std::f64::consts::PI).clamp(0., 1.);
    let short = 0.01f64.max(previous.min(next));
    let long = short.max(previous.max(next));
    let balance = short / long;
    let average = 0.01f64.max((previous + next) * 0.5);
    let density = angle / average;
    let curvature = (1. / (1. + density * 18.)).clamp(0.42, 1.);
    ((0.74 * (1. - severity) + 0.14 * severity) * (0.82 + balance * 0.18) * curvature)
        .clamp(0.12, 0.68)
}
fn along(point: SplinePoint, tangent: SplinePoint, length: f64, direction: f64) -> SplinePoint {
    [
        point[0] + tangent[0] * length * direction,
        point[1] + tangent[1] * length * direction,
    ]
}
fn mirrored(
    previous: SplinePoint,
    point: SplinePoint,
    next: SplinePoint,
    ratio: f64,
) -> [SplinePoint; 2] {
    let tangent = tangent(previous, point, next);
    let short = 0.01f64.max(distance(previous, point).min(distance(point, next)));
    let [min, max] = bounds(short, 0.9);
    let length = (short * ratio).clamp(min, max);
    [
        sub(point, scale(tangent, length)),
        add(point, scale(tangent, length)),
    ]
}
fn nearest_with_fallback(arc: &ArcLengthInfo, target: f64, fallback: usize) -> usize {
    let fallback = fallback.min(arc.cumulative.len() - 1);
    let best = arc.nearest_index(target);
    if (arc.cumulative[best] - target).abs() < (arc.cumulative[fallback] - target).abs() {
        best
    } else {
        fallback
    }
}
struct Source<'a> {
    points: &'a [SplinePoint],
    arc: ArcLengthInfo,
}
impl<'a> Source<'a> {
    fn new(points: &'a [SplinePoint]) -> Self {
        Self {
            points,
            arc: ArcLengthInfo::new(points),
        }
    }
    fn neighbors(&self, index: usize) -> [usize; 2] {
        let index = index.min(self.points.len() - 1);
        let center = self.arc.cumulative[index];
        [
            nearest_with_fallback(&self.arc, (center - 12.).max(0.), index.saturating_sub(1)),
            nearest_with_fallback(
                &self.arc,
                (center + 12.).min(self.arc.total),
                (index + 1).min(self.points.len() - 1),
            ),
        ]
    }
    fn local_turn(&self, index: usize) -> f64 {
        if self.points.len() <= 2 {
            return 0.;
        }
        let [a, b] = self.neighbors(index);
        if a >= index || b <= index || a == b {
            return 0.;
        }
        signed_turn(self.points[a], self.points[index], self.points[b]).abs()
    }
    fn density(&self, index: usize, left: bool) -> f64 {
        if self.points.len() <= 2 {
            return 0.;
        }
        let [a, b] = self.neighbors(index);
        let boundary = if left { a } else { b };
        let start = index.min(boundary);
        let end = index.max(boundary);
        if end - start < 2 {
            return 0.;
        }
        let total = (start + 1..end)
            .map(|i| signed_turn(self.points[i - 1], self.points[i], self.points[i + 1]).abs())
            .sum::<f64>();
        total
            / (self.arc.cumulative[end] - self.arc.cumulative[start])
                .abs()
                .max(1e-3)
    }
    fn local_tangent(&self, index: usize, chord: SplinePoint) -> SplinePoint {
        if self.points.len() <= 2 {
            return chord;
        }
        let [a, b] = self.neighbors(index);
        let local = norm(sub(self.points[b], self.points[a])).unwrap_or(chord);
        let aligned = if dot(local, chord) >= 0. {
            local
        } else {
            scale(local, -1.)
        };
        norm(add(scale(aligned, 0.65), scale(chord, 0.35))).unwrap_or(aligned)
    }
}
fn handle_lengths(
    previous: SplinePoint,
    point: SplinePoint,
    next: SplinePoint,
    source: Option<(&Source<'_>, usize)>,
) -> [f64; 2] {
    let p = distance(previous, point);
    let n = distance(point, next);
    let [pmin, pmax] = bounds(p, 0.9);
    let [nmin, nmax] = bounds(n, 0.9);
    let angle = signed_turn(previous, point, next).abs();
    match source {
        None => {
            let ratio = turn_ratio(angle, p, n);
            [(p * ratio).clamp(pmin, pmax), (n * ratio).clamp(nmin, nmax)]
        }
        Some((s, i)) => {
            let ratio = turn_ratio(angle.max(s.local_turn(i)), p, n);
            let l = (1. / (1. + s.density(i, true) * 8.)).clamp(0.18, 0.82);
            let r = (1. / (1. + s.density(i, false) * 8.)).clamp(0.18, 0.82);
            [
                (p * ratio * l).clamp(pmin, pmax),
                (n * ratio * r).clamp(nmin, nmax),
            ]
        }
    }
}
fn fold(start: SplinePoint, sh: SplinePoint, eh: SplinePoint, end: SplinePoint) -> bool {
    let Some(chord) = norm(sub(end, start)) else {
        return false;
    };
    let mut previous = 0.;
    for i in 1..=8 {
        let t = f64::from(i) / 8.;
        let u = 1. - t;
        let uu = u * u;
        let tt = t * t;
        let p = std::array::from_fn(|a| {
            start[a] * uu * u + 3. * sh[a] * uu * t + 3. * eh[a] * u * tt + end[a] * tt * t
        });
        let projection = dot(sub(p, start), chord);
        if projection + 1e-4 < previous {
            return true;
        }
        previous = projection;
    }
    false
}
fn turn_handles(
    previous: SplinePoint,
    point: SplinePoint,
    next: SplinePoint,
    source: Option<(&Source<'_>, usize)>,
) -> [SplinePoint; 2] {
    let chord = tangent(previous, point, next);
    let fallback = [previous, point, next];
    let fallback_source = Source::new(&fallback);
    let (tangent_source, i) = source
        .filter(|(s, _)| s.points.len() > 1)
        .unwrap_or((&fallback_source, 1));
    let t = tangent_source.local_tangent(i, chord);
    let [mut l, mut r] = handle_lengths(previous, point, next, source);
    if norm(sub(point, previous)).is_some_and(|prev| dot(scale(t, -1.), prev) < 0.) {
        l *= 0.8;
    }
    if norm(sub(next, point)).is_some_and(|next| dot(t, next) < 0.) {
        r *= 0.8;
    }
    let mut handles = [along(point, t, l, -1.), along(point, t, r, 1.)];
    let lmin = 0.01f64.max(l.min(3.5));
    let rmin = 0.01f64.max(r.min(3.5));
    for _ in 0..6 {
        if !fold(previous, handles[0], point, point) && !fold(point, point, handles[1], next) {
            break;
        }
        if l >= r && l > lmin {
            l = lmin.max(l * 0.8);
            handles[0] = along(point, t, l, -1.);
        } else if r > rmin {
            r = rmin.max(r * 0.8);
            handles[1] = along(point, t, r, 1.);
        } else {
            break;
        }
    }
    handles
}
fn support_handles(
    previous: SplinePoint,
    point: SplinePoint,
    next: SplinePoint,
) -> [SplinePoint; 2] {
    let t = tangent(previous, point, next);
    let p = distance(previous, point);
    let n = distance(point, next);
    let [pmin, pmax] = bounds(p, 0.42);
    let [nmin, nmax] = bounds(n, 0.42);
    let mut l = (p * 0.18).clamp(pmin, pmax);
    let mut r = (n * 0.18).clamp(nmin, nmax);
    if norm(sub(point, previous)).is_some_and(|prev| dot(scale(t, -1.), prev) < 0.) {
        l = pmin.max(l * 0.8);
    }
    if norm(sub(next, point)).is_some_and(|next| dot(t, next) < 0.) {
        r = nmin.max(r * 0.8);
    }
    [along(point, t, l, -1.), along(point, t, r, 1.)]
}
/// Shared blueprint construction. The legacy fitter calls this for each
/// trial, and Lasso uses it for mixed freehand/corner contours.
pub fn build_anchors(
    points: &[SplinePoint],
    roles: &[AnchorRole],
    closed: bool,
    source: Option<(&[SplinePoint], &[usize])>,
) -> Result<Vec<SplineAnchor>, EngineError> {
    if points.len() > MAX_SPLINE_ANCHORS || source.is_some_and(|(p, _)| p.len() > MAX_SPLINE_SOURCE)
    {
        return Err(EngineError::BudgetExceeded);
    }
    if points.iter().any(|&p| !valid_point(p))
        || source.is_some_and(|(p, indices)| {
            p.iter().any(|&p| !valid_point(p)) || indices.iter().any(|&i| i >= p.len())
        })
    {
        return Err(EngineError::InvalidStroke);
    }
    Ok(build_valid_anchors(points, roles, closed, source))
}

// Fit trials already operate on validated, resampled source points.
pub(super) fn build_valid_anchors(
    points: &[SplinePoint],
    roles: &[AnchorRole],
    closed: bool,
    source: Option<(&[SplinePoint], &[usize])>,
) -> Vec<SplineAnchor> {
    let mut points = points.to_vec();
    let mut roles = roles.to_vec();
    if points.is_empty() {
        return vec![];
    }
    if closed {
        if points.len() == 1 {
            let p = points[0];
            points.extend([add(p, [0.01, 0.]), add(p, [0., 0.01])]);
            roles = vec![AnchorRole::Turn; 3];
        } else if points.len() == 2 {
            let [a, b] = [points[0], points[1]];
            points.push([(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 + 0.01]);
            roles = vec![
                roles.first().copied().unwrap_or(AnchorRole::Turn),
                roles.get(1).copied().unwrap_or(AnchorRole::Turn),
                AnchorRole::Turn,
            ];
        }
    } else if points.len() == 1 {
        points.push(add(points[0], [0.01, 0.01]));
        roles = vec![AnchorRole::Endpoint; 2];
    }
    let source_data = source.map(|(p, indices)| (Source::new(p), indices));
    let n = points.len();
    points
        .iter()
        .copied()
        .enumerate()
        .map(|(i, p)| {
            let previous = points[if i == 0 {
                if closed {
                    n - 1
                } else {
                    0
                }
            } else {
                i - 1
            }];
            let next = points[if i + 1 == n {
                if closed {
                    0
                } else {
                    n - 1
                }
            } else {
                i + 1
            }];
            let role = roles.get(i).copied().unwrap_or(AnchorRole::Turn);
            let handles = if !closed && (i == 0 || i + 1 == n) {
                [p, p]
            } else if closed {
                let ratio = if role == AnchorRole::Turn {
                    turn_ratio(
                        signed_turn(previous, p, next).abs(),
                        distance(previous, p),
                        distance(p, next),
                    )
                } else {
                    0.3
                };
                mirrored(previous, p, next, ratio)
            } else if role == AnchorRole::Support {
                support_handles(previous, p, next)
            } else {
                let context = source_data
                    .as_ref()
                    .and_then(|(s, indices)| indices.get(i).map(|&i| (s, i)));
                turn_handles(previous, p, next, context)
            };
            SplineAnchor {
                position: p,
                handle_in: handles[0],
                handle_out: handles[1],
                kind: AnchorKind::Smooth,
                role,
            }
        })
        .collect()
}
pub fn is_turn_role(previous: SplinePoint, point: SplinePoint, next: SplinePoint) -> bool {
    signed_turn(previous, point, next).abs() >= 0.34 * 1.05
}
