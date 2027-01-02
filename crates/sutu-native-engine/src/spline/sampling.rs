//! Legacy sampleSplineStroke.ts + splinePressureCurve.ts.
//! Arc-length samples and raw pose are separated from the brush's pressure LUT.
use super::*;
use crate::brush::BrushSample;
pub const MAX_SPLINE_SAMPLES: usize = 6000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pose {
    pub pressure: f64,
    pub tilt_deg: [f64; 2],
    pub rotation_deg: f64,
}
impl Pose {
    fn values(self) -> [f64; 4] {
        [
            self.pressure,
            self.tilt_deg[0],
            self.tilt_deg[1],
            self.rotation_deg,
        ]
    }
    fn from_values(v: [f64; 4]) -> Self {
        Self {
            pressure: v[0],
            tilt_deg: [v[1], v[2]],
            rotation_deg: v[3],
        }
    }
    fn fallback() -> Self {
        Self {
            pressure: 0.5,
            tilt_deg: [0.; 2],
            rotation_deg: 0.,
        }
    }
    fn finite(v: f64) -> f64 {
        if v.is_finite() {
            v
        } else {
            0.
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PoseSample {
    pub s: f64,
    pub pose: Pose,
}
#[derive(Clone, Debug, PartialEq)]
pub struct PoseCurve {
    samples: Vec<PoseSample>,
}
impl PoseCurve {
    pub fn from_capture(points: &[BrushSample], radius: usize) -> Result<Self, EngineError> {
        if points.len() > MAX_SPLINE_SOURCE || radius > 32 {
            return Err(EngineError::BudgetExceeded);
        }
        if points.iter().any(|p| !valid_point(p.position)) {
            return Err(EngineError::InvalidStroke);
        }
        if points.is_empty() {
            return Ok(Self {
                samples: vec![PoseSample {
                    s: 0.,
                    pose: Pose::fallback(),
                }],
            });
        }
        let mut lengths = Vec::with_capacity(points.len());
        lengths.push(0.);
        for pair in points.windows(2) {
            lengths.push(lengths.last().unwrap() + distance(pair[0].position, pair[1].position));
        }
        let total = *lengths.last().unwrap();
        let values = points
            .iter()
            .map(|p| {
                [
                    Pose::finite(p.pressure).clamp(0., 1.),
                    Pose::finite(p.tilt_deg[0]),
                    Pose::finite(p.tilt_deg[1]),
                    Pose::finite(p.rotation_deg),
                ]
            })
            .collect::<Vec<_>>();
        let samples = lengths
            .into_iter()
            .enumerate()
            .map(|(i, length)| {
                let s = if points.len() == 1 {
                    0.
                } else if total <= EPS {
                    i as f64 / (points.len() - 1) as f64
                } else {
                    length / total
                };
                let pose = if radius == 0 || points.len() <= 2 {
                    values[i]
                } else {
                    let min = i.saturating_sub(radius);
                    let max = (i + radius).min(points.len() - 1);
                    std::array::from_fn(|axis| {
                        values[min..=max].iter().map(|v| v[axis]).sum::<f64>()
                            / (max - min + 1) as f64
                    })
                };
                PoseSample {
                    s,
                    pose: Pose::from_values(pose),
                }
            })
            .collect();
        Ok(Self { samples })
    }
    pub fn samples(&self) -> &[PoseSample] {
        &self.samples
    }
    pub fn sample(&self, s: f64) -> PoseSample {
        let target = s.clamp(0., 1.);
        let first = self.samples[0];
        let last = self.samples[self.samples.len() - 1];
        if target <= first.s {
            return first;
        }
        if target >= last.s {
            return last;
        }
        let right = self
            .samples
            .partition_point(|v| v.s < target)
            .clamp(1, self.samples.len() - 1);
        let a = self.samples[right - 1];
        let b = self.samples[right];
        let t = ((target - a.s) / (b.s - a.s).max(EPS)).clamp(0., 1.);
        let (av, bv) = (a.pose.values(), b.pose.values());
        PoseSample {
            s: a.s + (b.s - a.s) * t,
            pose: Pose::from_values(std::array::from_fn(|i| av[i] + (bv[i] - av[i]) * t)),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SplineStrokePoint {
    pub position: SplinePoint,
    pub pose: Pose,
    pub timestamp_ms: f64,
}
#[derive(Clone, Copy)]
struct Entry {
    segment: usize,
    t: f64,
    s: f64,
}
fn arc_entries(path: &SplinePath) -> (Vec<Entry>, f64) {
    let n = path.segment_count();
    let mut lut = Vec::with_capacity(n * SUBDIVISIONS + 1);
    lut.push(Entry {
        segment: 0,
        t: 0.,
        s: 0.,
    });
    let mut previous = path.evaluate(0, 0.).unwrap();
    let mut total = 0.;
    for segment in 0..n {
        for step in 1..=SUBDIVISIONS {
            let t = step as f64 / SUBDIVISIONS as f64;
            let p = path.evaluate(segment, t).unwrap();
            total += distance(p, previous);
            lut.push(Entry {
                segment,
                t,
                s: total,
            });
            previous = p;
        }
    }
    for entry in &mut lut {
        entry.s = if total <= EPS { 0. } else { entry.s / total };
    }
    (lut, if total <= EPS { 0. } else { total })
}
fn lookup(lut: &[Entry], s: f64) -> (usize, f64) {
    let first = lut[0];
    let last = lut[lut.len() - 1];
    if s <= first.s {
        return (first.segment, first.t);
    }
    if s >= last.s {
        return (last.segment, last.t);
    }
    let right = lut.partition_point(|v| v.s < s).max(1);
    let a = lut[right - 1];
    let b = lut[right];
    if a.segment != b.segment {
        let near = if (s - a.s).abs() <= (b.s - s).abs() {
            a
        } else {
            b
        };
        return (near.segment, near.t);
    }
    (
        a.segment,
        a.t + (b.t - a.t) * (s - a.s) / (b.s - a.s).max(EPS),
    )
}
/// The old sampler includes the end point only for an open path. At segment
/// boundaries, preserve the nearest LUT entry behavior rather than silently
/// "improving" it (it affects the synthetic pressure/replay cadence).
pub fn sample_stroke(
    path: &SplinePath,
    curve: &PoseCurve,
    size: f64,
    spacing: f64,
    max_samples: usize,
) -> Vec<SplineStrokePoint> {
    if path.segment_count() == 0 {
        return vec![];
    }
    let (lut, total) = arc_entries(path);
    let minimum = if path.closed() { 3 } else { 2 };
    let size = if size.is_finite() { size.max(1.) } else { 1. };
    let spacing = if spacing.is_finite() {
        spacing.max(0.01)
    } else {
        0.1
    };
    let count = if total <= EPS {
        minimum
    } else {
        let raw = (total / (size * spacing).max(0.35)).ceil() as usize;
        raw.saturating_add(usize::from(!path.closed()))
            .clamp(minimum, max_samples.min(MAX_SPLINE_SAMPLES).max(minimum))
    };
    let denominator = if path.closed() { count } else { count - 1 };
    (0..count)
        .map(|i| {
            let s = i as f64 / denominator as f64;
            let (segment, t) = lookup(&lut, s);
            let position = path.evaluate(segment, t).unwrap();
            let pose = curve.sample(s).pose;
            SplineStrokePoint {
                position,
                pose,
                timestamp_ms: s * 1000.,
            }
        })
        .collect()
}
