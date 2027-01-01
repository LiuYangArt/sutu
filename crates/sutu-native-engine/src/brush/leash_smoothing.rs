//! The committed branch of the existing Sutu ToolSmoothingSession /
//! LeashSplineStrokeSmoother. The legacy pipeline discards buildTail output:
//! only committed samples and terminal Up enter the brush sampler.
//! Keep the logical screen scale and tuning fixed for one contact.
use super::{BrushPhase, BrushSample};
use crate::EngineError;
type Vec2 = [f64; 2];
const EPSILON: f64 = 1e-6;
const MAX_POINTS: usize = 65_536;

fn mix(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}
fn sub(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] - b[0], a[1] - b[1]]
}
fn add(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] + b[0], a[1] + b[1]]
}
fn mul(a: Vec2, t: f64) -> Vec2 {
    [a[0] * t, a[1] * t]
}
fn len(a: Vec2) -> f64 {
    a[0].hypot(a[1])
}
fn distance(a: Vec2, b: Vec2) -> f64 {
    len(sub(a, b))
}
fn mix_vec(a: Vec2, b: Vec2, t: f64) -> Vec2 {
    add(a, mul(sub(b, a), t))
}
fn unit(v: Vec2) -> Vec2 {
    let l = len(v);
    if l <= 1e-9 {
        [0.; 2]
    } else {
        mul(v, 1. / l)
    }
}
fn clamp_length(v: Vec2, max: f64) -> Vec2 {
    let l = len(v);
    if l <= max || l <= 1e-9 {
        v
    } else {
        mul(v, max / l)
    }
}
fn dot(a: Vec2, b: Vec2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LeashSmoothingSettings {
    stabilization: f64,
    amount: f64,
    expression: f64,
    leash_radius: f64,
    radius_low: f64,
    radius_high: f64,
    control_spacing: f64,
    output_spacing: f64,
    dwell_speed: f64,
}
impl LeashSmoothingSettings {
    pub fn new(
        brush_size: f64,
        canvas_units_per_screen_px: f64,
        amount: f64,
        expression: f64,
        stabilization: f64,
    ) -> Result<Self, EngineError> {
        if ![
            brush_size,
            canvas_units_per_screen_px,
            amount,
            expression,
            stabilization,
        ]
        .into_iter()
        .all(f64::is_finite)
            || brush_size <= 0.
            || canvas_units_per_screen_px <= 0.
            || canvas_units_per_screen_px > 4096.
            || [amount, expression, stabilization]
                .into_iter()
                .any(|v| !(0. ..=1.).contains(&v))
        {
            return Err(EngineError::InvalidStroke);
        }
        let scale = canvas_units_per_screen_px.max(1e-6);
        let leash_screen = 1.5 + amount * 38.;
        let low = 60. * scale;
        Ok(Self {
            stabilization,
            amount,
            expression,
            leash_radius: leash_screen * scale,
            radius_low: low,
            radius_high: (700. * scale).max(low + 1.),
            control_spacing: (leash_screen * 0.45).max(3.) * scale,
            output_spacing: (brush_size.max(1.) * 0.06).max(0.5),
            dwell_speed: 12. * scale,
        })
    }
    pub fn basic(brush_size: f64, scale: f64) -> Result<Self, EngineError> {
        Self::new(brush_size, scale, 0.01, 0.003, 0.)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Point {
    pos: Vec2,
    p: f64,
}
#[derive(Clone, Copy)]
struct TimedPoint {
    point: Point,
    time: f64,
}
#[derive(Clone, Copy, Default)]
struct Axis {
    prev_raw: f64,
    prev_filtered: f64,
    prev_dx: f64,
    seeded: bool,
}
fn alpha(cutoff: f64, dt: f64) -> f64 {
    let tau = 1. / (2. * std::f64::consts::PI * cutoff.max(1e-6));
    1. / (1. + tau / dt)
}
impl Axis {
    fn step(&mut self, v: f64, dt: f64, cutoff: f64, beta: f64) -> f64 {
        if !self.seeded {
            self.seeded = true;
            self.prev_raw = v;
            self.prev_filtered = v;
            self.prev_dx = 0.;
            return v;
        }
        let dx = (v - self.prev_raw) / dt;
        let ad = alpha(1., dt);
        let edx = ad * dx + (1. - ad) * self.prev_dx;
        let a = alpha(cutoff + beta * edx.abs(), dt);
        let out = a * v + (1. - a) * self.prev_filtered;
        self.prev_raw = v;
        self.prev_dx = edx;
        self.prev_filtered = out;
        out
    }
}

fn catmull(p0: Point, p1: Point, p2: Point, p3: Point, t: f64) -> Point {
    let t2 = t * t;
    let t3 = t2 * t;
    let c = |a: f64, b: f64, c: f64, d: f64| {
        0.5 * (2. * b
            + (-a + c) * t
            + (2. * a - 5. * b + 4. * c - d) * t2
            + (-a + 3. * b - 3. * c + d) * t3)
    };
    Point {
        pos: std::array::from_fn(|i| c(p0.pos[i], p1.pos[i], p2.pos[i], p3.pos[i])),
        p: c(p0.p, p1.p, p2.p, p3.p),
    }
}
fn resample(
    knots: [Point; 4],
    spacing: f64,
    residual: &mut f64,
    out: &mut Vec<Point>,
    budget: usize,
) -> Result<(), EngineError> {
    // Same 16 fine segments as Sutu's Catmull-Rom committed path.
    let [p0, p1, p2, p3] = knots;
    let mut a = catmull(p0, p1, p2, p3, 0.);
    for i in 1..=16 {
        let b = catmull(p0, p1, p2, p3, f64::from(i) / 16.);
        let seg = distance(a.pos, b.pos);
        if seg > 1e-9 {
            let mut walked = 0.;
            while *residual + (seg - walked) >= spacing {
                if out.len() >= budget {
                    return Err(EngineError::BudgetExceeded);
                }
                walked += spacing - *residual;
                let t = walked / seg;
                out.push(Point {
                    pos: mix_vec(a.pos, b.pos, t),
                    p: mix(a.p, b.p, t),
                });
                *residual = 0.;
            }
            *residual += seg - walked;
        }
        a = b;
    }
    Ok(())
}

#[derive(Clone, Default)]
struct LeashState {
    axes: [Axis; 3],
    stage_time: f64,
    prev_raw: Option<TimedPoint>,
    leash: Point,
    controls: Vec<Point>,
    // Only the previous committed start plus current anchor are needed.
    // Drop fully consumed controls, preserving arc carry and exact geometry.
    anchor: usize,
    arc_residual: f64,
    last_emit: Vec2,
    distance_since_control: f64,
    residual: Vec2,
    residual_count: usize,
    expression_offset: Vec2,
    raw_speed: f64,
    dwell_seconds: f64,
    dwell_pinned: bool,
    total_controls: usize,
}
impl LeashState {
    fn ingest(
        &mut self,
        s: TimedPoint,
        c: LeashSmoothingSettings,
        out: &mut Vec<Point>,
        budget: usize,
    ) -> Result<(), EngineError> {
        let dt = self.prev_raw.map(|prev| {
            let dt = (s.time - prev.time).max(1e-4);
            let speed = distance(s.point.pos, prev.point.pos) / dt;
            self.raw_speed = mix(self.raw_speed, speed, 0.3);
            dt
        });
        self.prev_raw = Some(s);
        if self.controls.is_empty() {
            self.axes[0].step(s.point.pos[0], 1. / 60., 1., 0.);
            self.axes[1].step(s.point.pos[1], 1. / 60., 1., 0.);
            self.axes[2].step(s.point.p, 1. / 60., 1., 0.);
            self.stage_time = s.time;
            self.controls.push(s.point);
            self.total_controls = 1;
            self.last_emit = s.point.pos;
            self.leash = s.point;
            return Ok(());
        }
        let filtered = self.filter(s, c);
        let before = self.leash.pos;
        self.step_leash(filtered, c);
        let after = self.leash.pos;
        if c.amount > 0. {
            self.residual = add(self.residual, sub(filtered.pos, self.leash.pos));
            self.residual_count += 1;
        }
        let mut advanced = false;
        if c.amount > 0. {
            if let Some(dt) = dt {
                if self.raw_speed < c.dwell_speed {
                    self.dwell_seconds += dt;
                } else {
                    self.dwell_seconds = 0.;
                    self.dwell_pinned = false;
                }
                if self.dwell_seconds >= 0.1 && !self.dwell_pinned {
                    self.advance_emit(before, after, c)?;
                    advanced = true;
                    let catch = 1. - (-dt / 0.1).exp();
                    let previous = self.leash.pos;
                    self.leash.pos = mix_vec(previous, filtered.pos, catch);
                    self.leash.p = mix(self.leash.p, filtered.p, 0.3);
                    self.advance_emit(previous, self.leash.pos, c)?;
                    if distance(self.leash.pos, filtered.pos) <= 1.5 {
                        self.leash.pos = filtered.pos;
                        if distance(self.controls.last().unwrap().pos, self.leash.pos) >= 0.01 {
                            self.emit(self.leash.pos, c)?;
                        }
                        self.distance_since_control = 0.;
                        self.dwell_pinned = true;
                    }
                }
            }
        }
        if !advanced {
            self.advance_emit(before, after, c)?;
        }
        self.commit(c, out, budget, false)
    }
    fn filter(&mut self, s: TimedPoint, c: LeashSmoothingSettings) -> Point {
        let dt = (s.time - self.stage_time).clamp(1. / 1000., 1. / 30.);
        self.stage_time = s.time;
        if c.stabilization <= 0. {
            return s.point;
        }
        let cutoff = mix(1.8, 0.25, c.stabilization);
        let beta = mix(0.05, 0.004, c.stabilization);
        Point {
            pos: [
                self.axes[0].step(s.point.pos[0], dt, cutoff, beta),
                self.axes[1].step(s.point.pos[1], dt, cutoff, beta),
            ],
            p: self.axes[2].step(s.point.p, dt, cutoff, 0.),
        }
    }
    fn step_leash(&mut self, p: Point, c: LeashSmoothingSettings) {
        if c.amount <= 0. {
            self.leash = p;
            return;
        }
        let t = ((self.raw_speed - c.radius_low) / (c.radius_high - c.radius_low).max(1e-6))
            .clamp(0., 1.);
        let speed_t = t * t * (3. - 2. * t);
        let min_r = c.leash_radius * 0.12;
        let r = min_r + (c.leash_radius - min_r) * speed_t;
        let delta = sub(p.pos, self.leash.pos);
        let d = len(delta);
        if d > r && d > 1e-9 {
            self.leash.pos = add(self.leash.pos, mul(delta, (d - r) / d));
            self.leash.p = mix(self.leash.p, p.p, 0.5);
        }
    }
    fn advance_emit(
        &mut self,
        from: Vec2,
        to: Vec2,
        c: LeashSmoothingSettings,
    ) -> Result<(), EngineError> {
        let seg = distance(from, to);
        if seg <= 1e-9 {
            return Ok(());
        }
        let mut traveled = 0.;
        while self.distance_since_control + (seg - traveled) >= c.control_spacing {
            traveled += c.control_spacing - self.distance_since_control;
            self.emit(mix_vec(from, to, traveled / seg), c)?;
            self.distance_since_control = 0.;
        }
        self.distance_since_control += seg - traveled;
        Ok(())
    }
    fn emit(&mut self, pos: Vec2, c: LeashSmoothingSettings) -> Result<(), EngineError> {
        if self.total_controls >= MAX_POINTS {
            return Err(EngineError::BudgetExceeded);
        }
        let forward = unit(sub(pos, self.last_emit));
        let mut offset = [0.; 2];
        if c.amount > 0. && c.expression > 0. && forward != [0.; 2] {
            let residual = if self.residual_count > 0 {
                mul(self.residual, 1. / self.residual_count as f64)
            } else {
                [0.; 2]
            };
            let lateral = sub(residual, mul(forward, dot(residual, forward)));
            let budget = c.expression * (1. - 0.5 * c.amount) * 0.6 * c.control_spacing;
            let reliability = self.residual_count as f64 / (self.residual_count as f64 + 3.);
            let target = clamp_length(mul(lateral, reliability), budget.max(0.));
            offset = mix_vec(self.expression_offset, target, 0.35);
        }
        self.controls.push(Point {
            pos: add(pos, offset),
            p: self.leash.p,
        });
        self.total_controls += 1;
        self.last_emit = pos;
        self.expression_offset = offset;
        self.residual = [0.; 2];
        self.residual_count = 0;
        Ok(())
    }
    fn commit(
        &mut self,
        c: LeashSmoothingSettings,
        out: &mut Vec<Point>,
        budget: usize,
        finalizing: bool,
    ) -> Result<(), EngineError> {
        let ahead = if finalizing { 1 } else { 2 };
        let mut i = self.anchor;
        while i + ahead < self.controls.len() {
            let p1 = self.controls[i];
            let p2 = self.controls[i + 1];
            let p0 = self.controls[i.saturating_sub(1)];
            let p3 = self.controls.get(i + 2).copied().unwrap_or(p2);
            resample(
                [p0, p1, p2, p3],
                c.output_spacing,
                &mut self.arc_residual,
                out,
                budget,
            )?;
            i += 1;
        }
        // Retain the prior point, but compact once per raw event rather than
        // shifting the entire control list for each committed segment.
        if i > 1 {
            self.controls.drain(..i - 1);
            self.anchor = 1;
        } else {
            self.anchor = i;
        }
        Ok(())
    }
    fn finish(
        &mut self,
        c: LeashSmoothingSettings,
        out: &mut Vec<Point>,
        budget: usize,
    ) -> Result<(), EngineError> {
        let tip = self.prev_raw.ok_or(EngineError::InvalidStroke)?.point;
        self.leash = tip;
        if self
            .controls
            .last()
            .is_none_or(|last| distance(last.pos, tip.pos) > 0.001)
        {
            if self.total_controls >= MAX_POINTS {
                return Err(EngineError::BudgetExceeded);
            }
            self.controls.push(tip);
        } else {
            *self.controls.last_mut().unwrap() = tip;
        }
        let start = out.len();
        self.commit(c, out, budget, true)?;
        if out.len() == start
            || out
                .last()
                .is_none_or(|last| distance(last.pos, tip.pos) > 0.001)
        {
            if out.len() >= budget {
                return Err(EngineError::BudgetExceeded);
            }
            out.push(tip);
        } else {
            *out.last_mut().unwrap() = tip;
        }
        Ok(())
    }
}

/// Committed raw sample stream equivalent to old PointerEvent basic mode.
/// Each emitted sample intentionally uses the triggering raw event's time
/// and dynamics (multiple committed points can have the same host time).
#[derive(Clone)]
pub struct LeashSmoothingSession {
    settings: LeashSmoothingSettings,
    state: LeashState,
    first_us: Option<u64>,
    last_us: u64,
    ended: bool,
    emitted: usize,
}
impl LeashSmoothingSession {
    pub fn new(settings: LeashSmoothingSettings) -> Self {
        Self {
            settings,
            state: LeashState::default(),
            first_us: None,
            last_us: 0,
            ended: false,
            emitted: 0,
        }
    }
    pub fn push(&mut self, raw: BrushSample) -> Result<Vec<BrushSample>, EngineError> {
        raw.validate()?;
        if self.ended
            || (self.first_us.is_none() != (raw.phase == BrushPhase::Down))
            || raw.time_us <= self.last_us
        {
            return Err(EngineError::InvalidStroke);
        }
        // Only uncommitted controls and the prior anchor are cloned; rejected
        // oversize input cannot consume a prefix or spacing residual.
        let mut next = self.clone();
        let first = *next.first_us.get_or_insert(raw.time_us);
        let time = (raw.time_us - first) as f64 / 1_000_000.;
        let point = Point {
            pos: raw.position,
            p: raw.pressure,
        };
        let remaining = MAX_POINTS - next.emitted;
        let mut committed = Vec::new();
        next.state.ingest(
            TimedPoint { point, time },
            next.settings,
            &mut committed,
            remaining,
        )?;
        if raw.phase == BrushPhase::Up {
            next.state
                .finish(next.settings, &mut committed, remaining)?;
        }
        let mut output: Vec<BrushSample> = Vec::new();
        if raw.phase == BrushPhase::Down {
            output.push(raw);
        } else {
            for p in committed {
                let sample = BrushSample {
                    position: p.pos,
                    pressure: p.p.clamp(0., 1.),
                    phase: BrushPhase::Move,
                    ..raw
                };
                if output.last().is_none_or(|last| {
                    (last.position[0] - sample.position[0]).abs() > EPSILON
                        || (last.position[1] - sample.position[1]).abs() > EPSILON
                        || (last.pressure - sample.pressure).abs() > EPSILON
                }) {
                    output.push(sample);
                }
            }
            if raw.phase == BrushPhase::Up {
                if output
                    .last()
                    .is_none_or(|last| distance(last.position, raw.position) > EPSILON)
                {
                    output.push(raw);
                } else {
                    *output.last_mut().unwrap() = raw;
                }
            }
        }
        if output.len() > remaining {
            return Err(EngineError::BudgetExceeded);
        }
        next.emitted += output.len();
        next.last_us = raw.time_us;
        next.ended = raw.phase == BrushPhase::Up;
        *self = next;
        Ok(output)
    }
}
