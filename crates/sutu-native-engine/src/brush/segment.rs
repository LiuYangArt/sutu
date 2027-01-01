//! Port of src/engine/kritaParityInput/core/segmentSampler.ts. The native
//! planner rejects excessive density rather than silently enlarging spacing.
use crate::EngineError;

const EPSILON: f64 = 1e-6;
const MAX_SEGMENT_SAMPLES: usize = 8192;
const MIN_STEP_T: f64 = 1. / MAX_SEGMENT_SAMPLES as f64;

#[derive(Clone, Copy, Debug)]
pub struct SegmentRequest {
    pub distance_px: f64,
    pub duration_us: f64,
    pub spacing_px: f64,
    pub max_interval_us: f64,
    pub timed: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SegmentSampler {
    distance_carry_px: f64,
    time_carry_us: f64,
}

fn normalize_carry(value: f64, step: f64) -> f64 {
    if step <= EPSILON {
        return 0.;
    }
    let carry = value % step;
    if carry < EPSILON || (carry - step).abs() < EPSILON {
        0.
    } else {
        carry
    }
}

fn append_samples(
    samples: &mut Vec<f64>,
    length: f64,
    spacing: f64,
    carry: f64,
) -> Result<(), EngineError> {
    if length <= EPSILON {
        return Ok(());
    }
    let first_t = (spacing - carry) / length;
    let step_t = spacing / length;
    if !first_t.is_finite() || !step_t.is_finite() {
        return Err(EngineError::InvalidStroke);
    }
    if step_t < MIN_STEP_T {
        // The TypeScript safety clamp changes density. Refuse this segment
        // explicitly instead of losing dabs on the native authority path.
        return Err(EngineError::BudgetExceeded);
    }
    for i in 0..MAX_SEGMENT_SAMPLES {
        let t = first_t + step_t * i as f64;
        if t > 1. + EPSILON {
            break;
        }
        if t > EPSILON {
            if samples.len() == MAX_SEGMENT_SAMPLES {
                return Err(EngineError::BudgetExceeded);
            }
            samples.push(t.clamp(0., 1.));
        }
    }
    // The source caps the loop. Detect an additional in-range sample instead
    // of pretending it was emitted, e.g. after changing spacing at a point.
    let next_t = first_t + step_t * MAX_SEGMENT_SAMPLES as f64;
    if next_t <= 1. + EPSILON {
        return Err(EngineError::BudgetExceeded);
    }
    Ok(())
}

impl SegmentSampler {
    pub fn reset(&mut self) {
        *self = Self::default();
    }
    pub fn carry(self) -> (f64, f64) {
        (self.distance_carry_px, self.time_carry_us)
    }

    pub fn sample(&mut self, r: SegmentRequest) -> Result<Vec<f64>, EngineError> {
        if ![
            r.distance_px,
            r.duration_us,
            r.spacing_px,
            r.max_interval_us,
        ]
        .into_iter()
        .all(f64::is_finite)
            || r.distance_px < 0.
            || r.duration_us < 0.
            || r.spacing_px <= 0.
            || r.max_interval_us <= 0.
        {
            return Err(EngineError::InvalidStroke);
        }
        if r.distance_px <= EPSILON && r.duration_us <= EPSILON {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        append_samples(
            &mut out,
            r.distance_px,
            r.spacing_px,
            self.distance_carry_px,
        )?;
        if r.timed {
            append_samples(
                &mut out,
                r.duration_us,
                r.max_interval_us,
                self.time_carry_us,
            )?;
        }
        out.sort_by(f64::total_cmp);
        // Dedup against the last retained position, not against the previous
        // raw element (which itself could have been discarded).
        let mut unique = Vec::with_capacity(out.len());
        for t in out {
            if unique
                .last()
                .is_none_or(|last: &f64| (*last - t).abs() > 1e-4)
            {
                unique.push(t);
            }
        }
        self.distance_carry_px =
            normalize_carry(self.distance_carry_px + r.distance_px, r.spacing_px);
        self.time_carry_us = if r.timed {
            normalize_carry(self.time_carry_us + r.duration_us, r.max_interval_us)
        } else {
            0.
        };
        Ok(unique)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_segment_is_explicit_failure_without_advancing_carry() {
        let mut sampler = SegmentSampler::default();
        let good = SegmentRequest {
            distance_px: 1.,
            duration_us: 1000.,
            spacing_px: 5.,
            max_interval_us: 200000.,
            timed: true,
        };
        sampler.sample(good).unwrap();
        let carry = sampler.carry();
        assert_eq!(
            sampler.sample(SegmentRequest {
                distance_px: 20000.,
                spacing_px: 0.5,
                ..good
            }),
            Err(EngineError::BudgetExceeded)
        );
        assert_eq!(sampler.carry(), carry);
        assert_eq!(
            sampler.sample(SegmentRequest {
                distance_px: f64::NAN,
                ..good
            }),
            Err(EngineError::InvalidStroke)
        );
        assert_eq!(sampler.carry(), carry);
    }
}
