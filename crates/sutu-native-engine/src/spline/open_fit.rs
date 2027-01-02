//! Legacy openStrokeFit.ts. Fit only on hold, not on brush input hot path.
use super::{
    anchors::{add, dot, scale, signed_turn, sub},
    *,
};
use std::f64::consts::PI;
#[derive(Clone, Debug, Default)]
pub(super) struct Metrics {
    pub max: f64,
    pub mean: f64,
    worst: Option<Segment>,
}
#[derive(Clone, Debug)]
struct Segment {
    start: usize,
    end: usize,
    errors: Vec<(usize, f64)>,
}
#[derive(Clone, Copy)]
struct Candidate {
    index: usize,
    score: f64,
}
pub(super) struct OpenFit {
    pub indices: Vec<usize>,
    pub roles: Vec<AnchorRole>,
    pub metrics: Metrics,
    pub soft_budget_exceeded: bool,
}
pub(super) fn perpendicular(p: SplinePoint, a: SplinePoint, b: SplinePoint) -> f64 {
    let d = sub(b, a);
    let l = dot(d, d);
    if l <= 1e-8 {
        return distance(p, a);
    }
    distance(p, add(a, scale(d, (dot(sub(p, a), d) / l).clamp(0., 1.))))
}
fn signed_chord(p: SplinePoint, a: SplinePoint, b: SplinePoint) -> f64 {
    let d = sub(b, a);
    let l = d[0].hypot(d[1]);
    if l <= EPS {
        return 0.;
    }
    let r = sub(p, a);
    (d[0] * r[1] - d[1] * r[0]) / l
}
fn candidates(p: &[SplinePoint]) -> Vec<Candidate> {
    let mut out = vec![];
    for i in 1..p.len().saturating_sub(1) {
        let t = signed_turn(p[i - 1], p[i], p[i + 1]).abs();
        if t < 0.08 {
            continue;
        }
        out.push(Candidate {
            index: i,
            score: t * distance(p[i - 1], p[i]).min(distance(p[i], p[i + 1]))
                + 0.45 * perpendicular(p[i], p[i - 1], p[i + 1]),
        });
    }
    out.sort_by(|a, b| b.score.total_cmp(&a.score));
    out
}
fn seed_wave(p: &[SplinePoint], s: f64, a: &ArcLengthInfo, max: usize) -> Option<Vec<usize>> {
    if let Some(i) = super::wave::seed(p, a, s, max) {
        return Some(i);
    }
    let (mut positive, mut negative) = ((0, 0.), (0, 0.));
    for i in 1..p.len().saturating_sub(1) {
        let d = signed_chord(p[i], p[0], p[p.len() - 1]);
        if d > positive.1 {
            positive = (i, d);
        }
        if -d > negative.1 {
            negative = (i, -d);
        }
    }
    if positive.0 == 0 || negative.0 == 0 {
        return None;
    }
    let dominant = positive.1.max(negative.1);
    let secondary = positive.1.min(negative.1);
    if dominant < 6f64.max(s * 0.55) || secondary < 6f64.max(dominant * 0.32) {
        return None;
    }
    let (l, r) = (positive.0.min(negative.0), positive.0.max(negative.0));
    if a.cumulative[l] < 8f64.max(s * 0.8)
        || a.total - a.cumulative[r] < 8f64.max(s * 0.8)
        || a.cumulative[r] - a.cumulative[l] < 8f64.max(s * 1.1)
    {
        return None;
    }
    Some(vec![0, l, r, p.len() - 1])
}
fn keep_three(p: &[SplinePoint], i: usize, s: f64, a: &ArcLengthInfo) -> bool {
    if p.len() <= 2 {
        return true;
    }
    if a.total > EPS && distance(p[0], p[p.len() - 1]) / a.total <= 0.24 {
        return false;
    }
    let (mut turn, mut pos, mut neg, mut dom) = (0., 0., 0., 0f64);
    for j in 1..p.len() - 1 {
        turn += signed_turn(p[j - 1], p[j], p[j + 1]).abs();
        let d = signed_chord(p[j], p[0], p[p.len() - 1]);
        dom = dom.max(d.abs());
        if d > 0. {
            pos += d;
        } else {
            neg -= d;
        }
    }
    if !(0.28..=PI * 2.35).contains(&turn) || dom < 6f64.max(s * 0.4) {
        return false;
    }
    if pos.max(neg) > EPS && pos.min(neg) / pos.max(neg) > 0.18 {
        return false;
    }
    distance(p[0], p[i]) >= s * 0.8 && distance(p[p.len() - 1], p[i]) >= s * 0.8
}
pub(super) fn turn_roles(n: usize) -> Vec<AnchorRole> {
    (0..n)
        .map(|i| {
            if i == 0 || i + 1 == n {
                AnchorRole::Endpoint
            } else {
                AnchorRole::Turn
            }
        })
        .collect()
}
pub(super) fn measure(p: &[SplinePoint], i: &[usize], r: &[AnchorRole]) -> Metrics {
    if p.is_empty() || i.len() <= 1 {
        return Metrics::default();
    }
    let points = i.iter().map(|&j| p[j]).collect::<Vec<_>>();
    let anchors = super::anchors::build_valid_anchors(&points, r, false, Some((p, i)));
    let mut result = Metrics::default();
    let (mut sum, mut count) = (0., 0);
    for (j, w) in i.windows(2).enumerate() {
        let poly: Vec<_> = (0..=24)
            .map(|s| evaluate(&anchors[j], &anchors[j + 1], s as f64 / 24.))
            .collect();
        let mut errors = Vec::with_capacity(w[1] - w[0] + 1);
        let mut max = 0f64;
        for (k, &point) in p.iter().enumerate().take(w[1] + 1).skip(w[0]) {
            let d = poly
                .windows(2)
                .map(|v| perpendicular(point, v[0], v[1]))
                .fold(f64::INFINITY, f64::min);
            errors.push((k, d));
            sum += d;
            count += 1;
            max = max.max(d);
        }
        if max > result.max {
            result.max = max;
            result.worst = Some(Segment {
                start: w[0],
                end: w[1],
                errors,
            });
        }
    }
    result.mean = if count > 0 { sum / count as f64 } else { 0. };
    result
}
fn refine(
    i: &[usize],
    m: &Metrics,
    s: f64,
    a: &ArcLengthInfo,
    c: &[Candidate],
) -> Option<Vec<usize>> {
    let segment = m.worst.as_ref()?;
    let mut errors = segment.errors.clone();
    errors.sort_by(|a, b| b.1.total_cmp(&a.1));
    let eligible = |j: usize| {
        j > segment.start
            && j < segment.end
            && a.cumulative[j] - a.cumulative[segment.start] >= s.max(1.)
            && a.cumulative[segment.end] - a.cumulative[j] >= s.max(1.)
    };
    let turn = c.iter().find(|c| eligible(c.index));
    let added = turn
        .filter(|c| errors.first().is_some_and(|e| c.score >= e.1 * 0.72))
        .map(|c| c.index)
        .or_else(|| errors.iter().find(|e| eligible(e.0)).map(|e| e.0))?;
    let mut out = i.to_vec();
    out.push(added);
    out.sort_unstable();
    out.dedup();
    Some(out)
}
fn prune(
    p: &[SplinePoint],
    mut i: Vec<usize>,
    mut roles: Vec<AnchorRole>,
    thresholds: [f64; 2],
) -> (Vec<usize>, Vec<AnchorRole>, Metrics) {
    let mut metrics = measure(p, &i, &roles);
    loop {
        let mut changed = false;
        for j in 1..i.len().saturating_sub(1) {
            let support = roles[j] == AnchorRole::Support;
            let low_turn = roles[j] == AnchorRole::Turn
                && signed_turn(p[i[j - 1]], p[i[j]], p[i[j + 1]]).abs() < 0.22;
            if !support && !low_turn {
                continue;
            }
            let mut next = i.clone();
            next.remove(j);
            let mut r = roles.clone();
            r.remove(j);
            r[0] = AnchorRole::Endpoint;
            *r.last_mut().unwrap() = AnchorRole::Endpoint;
            let m = measure(p, &next, &r);
            let near = j == 1 || j == i.len() - 2;
            let max_allow = if support {
                3.2f64.max(thresholds[0] * if near { 0.42 } else { 0.34 })
            } else {
                1.2f64.max(thresholds[0] * 0.12)
            };
            let mean_allow = if support {
                1.1f64.max(thresholds[1] * if near { 0.34 } else { 0.24 })
            } else {
                0.35f64.max(thresholds[1] * 0.14)
            };
            if (m.max <= thresholds[0] && m.mean <= thresholds[1])
                || (m.max <= metrics.max + max_allow && m.mean <= metrics.mean + mean_allow)
            {
                i = next;
                roles = r;
                metrics = m;
                changed = true;
                break;
            }
        }
        if !changed {
            return (i, roles, metrics);
        }
    }
}
fn seed_minimal(p: &[SplinePoint]) -> Vec<usize> {
    if p.len() <= 2 {
        return (0..p.len()).collect();
    }
    let (mut idx, mut max) = (1, -1.);
    for j in 1..p.len() - 1 {
        let d = perpendicular(p[j], p[0], p[p.len() - 1]);
        if d > max {
            max = d;
            idx = j;
        }
    }
    vec![0, idx, p.len() - 1]
}
pub(super) fn fit_open(p: &[SplinePoint], tolerance: f64, max: usize, spacing: f64) -> OpenFit {
    let max = max.max(2);
    let hard = max + 2;
    let a = ArcLengthInfo::new(p);
    let c = candidates(p);
    let wave = seed_wave(p, spacing, &a, hard.saturating_sub(2).max(1));
    let early = wave.as_ref().is_some_and(|i| i.len() >= 4);
    let minimal = wave.as_ref().is_some_and(|i| i.len() <= 5);
    let mut i = wave.unwrap_or_else(|| seed_minimal(p));
    let mut roles = turn_roles(i.len());
    let mut m = measure(p, &i, &roles);
    if early || minimal || (i.len() == 3 && keep_three(p, i[1], spacing, &a)) {
        return OpenFit {
            soft_budget_exceeded: early && i.len() > max,
            indices: i,
            roles,
            metrics: m,
        };
    }
    let max_error = tolerance.max(spacing * if minimal { 0.8 } else { 0.65 });
    let thresholds = [
        max_error,
        (tolerance * 0.45).max(max_error * if minimal { 0.42 } else { 0.34 }),
    ];
    while i.len() < hard && (m.max > thresholds[0] || m.mean > thresholds[1]) {
        let Some(next) = refine(&i, &m, spacing, &a, &c) else {
            break;
        };
        if next.len() == i.len() {
            break;
        }
        let added = *next.iter().find(|j| !i.contains(j)).unwrap();
        let index = next.iter().position(|j| *j == added).unwrap();
        roles.insert(
            index,
            if c.iter().any(|c| c.index == added) {
                AnchorRole::Turn
            } else {
                AnchorRole::Support
            },
        );
        i = next;
        m = measure(p, &i, &roles);
    }
    let (i, roles, m) = prune(p, i, roles, thresholds);
    OpenFit {
        soft_budget_exceeded: i.len() > max,
        indices: i,
        roles,
        metrics: m,
    }
}
