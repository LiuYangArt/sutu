//! Legacy openStrokeWaveSeed.ts, with bounded subset scoring.
use super::open_fit::{measure, turn_roles, Metrics};
use super::{
    anchors::{dot, signed_turn, sub},
    *,
};
#[derive(Clone, Copy)]
struct Group {
    start: usize,
    end: usize,
    peak: usize,
    peak_score: f64,
    score: f64,
    positive: bool,
}
fn window_turn(p: &[SplinePoint], a: &ArcLengthInfo, i: usize) -> f64 {
    let c = a.cumulative[i];
    let l = a.nearest_index((c - 42.).max(0.));
    let r = a.nearest_index((c + 42.).min(a.total));
    if l >= i || r <= i {
        0.
    } else {
        signed_turn(p[l], p[i], p[r])
    }
}
fn monotonic(p: &[SplinePoint]) -> bool {
    let c = sub(p[p.len() - 1], p[0]);
    let len = dot(c, c);
    if len <= 1e-6 {
        return false;
    }
    let mut prev = 0.;
    for v in &p[1..] {
        let t = dot(sub(*v, p[0]), c) / len;
        if t + 0.015 < prev {
            return false;
        }
        prev = t;
    }
    true
}
fn flush(active: &mut Option<Group>, groups: &mut Vec<Group>, a: &ArcLengthInfo, spacing: f64) {
    if let Some(g) = active.take() {
        let peak = a.cumulative[g.peak];
        let span = a.cumulative[g.end] - a.cumulative[g.start];
        if g.score >= 0.08 * 1.8
            && span >= 10f64.max(spacing * 0.45)
            && peak >= 8f64.max(spacing * 0.75)
            && a.total - peak >= 8f64.max(spacing * 0.75)
        {
            groups.push(g);
        }
    }
}
fn groups(p: &[SplinePoint], a: &ArcLengthInfo, spacing: f64) -> Vec<Group> {
    let mut result = vec![];
    let mut active: Option<Group> = None;
    for i in 1..p.len() - 1 {
        let t = window_turn(p, a, i);
        let score = t.abs();
        if score < 0.08 {
            flush(&mut active, &mut result, a, spacing);
            continue;
        }
        let sign = t > 0.;
        if active.is_none_or(|g| g.positive != sign || i > g.end + 2) {
            flush(&mut active, &mut result, a, spacing);
            active = Some(Group {
                start: i,
                end: i,
                peak: i,
                peak_score: score,
                score,
                positive: sign,
            });
            continue;
        }
        let g = active.as_mut().unwrap();
        g.end = i;
        g.score += score;
        if score > g.peak_score {
            g.peak_score = score;
            g.peak = i;
        }
    }
    flush(&mut active, &mut result, a, spacing);
    let dominant = result.iter().map(|g| g.score).fold(0., f64::max);
    if dominant <= 1e-6 {
        return vec![];
    }
    result.retain(|g| g.score >= dominant * 0.3);
    // Compare against previous *primary* group, not previous retained group.
    let mut prev = None;
    result.retain(|g| {
        let keep = prev != Some(g.positive);
        prev = Some(g.positive);
        keep
    });
    result
}
fn indices(n: usize, gs: impl Iterator<Item = Group>) -> Vec<usize> {
    let mut i = vec![0];
    i.extend(gs.map(|g| g.peak));
    i.push(n - 1);
    i.sort_unstable();
    i.dedup();
    i
}
fn spaced(i: &[usize], a: &ArcLengthInfo, spacing: f64) -> bool {
    i.windows(2)
        .all(|w| a.cumulative[w[1]] - a.cumulative[w[0]] >= 8f64.max(spacing * 0.8))
}
pub(super) fn seed(
    p: &[SplinePoint],
    a: &ArcLengthInfo,
    spacing: f64,
    max_interior: usize,
) -> Option<Vec<usize>> {
    if p.len() < 5 || !monotonic(p) {
        return None;
    }
    let groups = groups(p, a, spacing);
    if groups.len() < 2 || groups.len() > max_interior {
        return None;
    }
    if groups.len() > 4 {
        let i = indices(p.len(), groups.into_iter());
        return spaced(&i, a, spacing).then_some(i);
    }
    let mut best: Option<(Vec<usize>, Metrics, f64, usize)> = None;
    for mask in 0usize..1 << groups.len() {
        let count = mask.count_ones() as usize;
        if count < 2 {
            continue;
        }
        let i = indices(
            p.len(),
            groups
                .iter()
                .enumerate()
                .filter(|(j, _)| mask & (1 << j) != 0)
                .map(|(_, g)| *g),
        );
        if i.len() != count + 2 || !spaced(&i, a, spacing) {
            continue;
        }
        let m = measure(p, &i, &turn_roles(i.len()));
        let score = m.max + m.mean * 0.35 + count.saturating_sub(2) as f64 * spacing * 3.6;
        if best.as_ref().is_none_or(|(_, b, s, n)| {
            score < *s - 1e-3
                || ((score - *s).abs() <= 1e-3
                    && (count < *n
                        || (count == *n
                            && (m.max < b.max - 1e-3
                                || ((m.max - b.max).abs() <= 1e-3 && m.mean < b.mean - 1e-3)))))
        }) {
            best = Some((i, m, score, count));
        }
    }
    best.map(|b| b.0)
}
