//! Bounded handoff from the WinTab polling thread to its consumer.
use crate::types::{InputPhaseV3 as Phase, NativeTabletEventV3 as Point};
use std::{collections::VecDeque, sync::Mutex};
const CAPACITY: usize = 512;

#[derive(Default)]
struct State {
    generation: u64,
    capture_enabled: bool,
    seq: u64,
    coalesced: u64,
    abort: bool,
    failure: Option<&'static str>,
    points: VecDeque<Point>,
}
pub struct PacketStream {
    state: Mutex<State>,
    wake: Box<dyn Fn() + Send + Sync>,
    coalesce_moves: bool,
}
impl PacketStream {
    pub fn new(wake: impl Fn() + Send + Sync + 'static) -> Self {
        Self::with_policy(wake, true)
    }
    /// Native document admission requires consecutive samples. Overflow
    /// cancels the generation instead of joining a discontinuous stroke.
    pub fn new_fenced(wake: impl Fn() + Send + Sync + 'static) -> Self {
        Self::with_policy(wake, false)
    }
    fn with_policy(wake: impl Fn() + Send + Sync + 'static, coalesce_moves: bool) -> Self {
        Self {
            state: Mutex::new(State {
                points: VecDeque::with_capacity(CAPACITY),
                capture_enabled: coalesce_moves,
                ..State::default()
            }),
            wake: Box::new(wake),
            coalesce_moves,
        }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn is_fenced(&self) -> bool {
        !self.coalesce_moves
    }
    pub fn capture_enabled(&self) -> bool {
        self.lock().capture_enabled
    }
    /// Only the native owner changes admission. Changing capture state retires
    /// queued packets and requires the producer to see a fresh release.
    pub fn set_capture_enabled(&self, enabled: bool) {
        let mut s = self.lock();
        if s.capture_enabled != enabled {
            s.capture_enabled = enabled;
            s.points.clear();
            s.abort = false;
            s.generation += 1;
        }
    }
    pub fn generation(&self) -> u64 {
        self.lock().generation
    }
    pub fn reset(&self) -> u64 {
        let mut s = self.lock();
        s.points.clear();
        s.abort = false;
        s.generation += 1;
        std::mem::take(&mut s.coalesced)
    }
    pub fn failure(&self) -> Option<&'static str> {
        self.lock().failure
    }
    pub fn fail(&self, message: &'static str) {
        self.lock().failure = Some(message);
        (self.wake)();
    }
    pub fn cancel(&self, generation: u64) {
        let mut s = self.lock();
        if !s.capture_enabled || s.abort || s.generation != generation {
            return;
        }
        s.abort = true;
        drop(s);
        (self.wake)();
    }
    pub fn push(&self, generation: u64, mut point: Point) {
        let mut s = self.lock();
        if !s.capture_enabled || s.generation != generation || s.abort || s.failure.is_some() {
            return;
        }
        s.seq += 1;
        point.seq = s.seq;
        if s.points.len() == CAPACITY {
            if let Some(last) = s.points.back_mut() {
                if self.coalesce_moves
                    && point.phase == Phase::Move
                    && last.phase == Phase::Move
                    && point.pointer_id == last.pointer_id
                    && point.stroke_id == last.stroke_id
                {
                    *last = point;
                    s.coalesced += 1;
                    return;
                }
            }
            s.abort = true;
        } else {
            let edge = s.points.is_empty();
            s.points.push_back(point);
            if !edge {
                return;
            }
        }
        drop(s);
        (self.wake)();
    }
    pub fn read(&self) -> Result<Option<Vec<Point>>, &'static str> {
        let mut s = self.lock();
        if let Some(message) = s.failure {
            return Err(message);
        }
        if s.abort {
            return Ok(None);
        }
        let n = s.points.len().min(32);
        Ok(Some(s.points.drain(..n).collect()))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::InputSourceV3;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    fn point(phase: Phase) -> Point {
        Point {
            seq: 0,
            stroke_id: 1,
            pointer_id: 7,
            device_id: String::new(),
            source: InputSourceV3::WinTab,
            phase,
            x_px: 0.,
            y_px: 0.,
            pressure_0_1: 0.,
            raw_pressure: None,
            raw_pressure_max: None,
            tilt_x_deg: 0.,
            tilt_y_deg: 0.,
            rotation_deg: 0.,
            host_time_us: 1,
            device_time_us: Some(1),
            driver_time_us: None,
            debug_coords: None,
        }
    }
    #[test]
    fn native_stream_never_coalesces_and_retires_old_generation() {
        let count = Arc::new(AtomicUsize::new(0));
        let wake = count.clone();
        let s = PacketStream::new_fenced(move || {
            wake.fetch_add(1, Ordering::Relaxed);
        });
        assert!(!s.capture_enabled());
        s.push(0, point(Phase::Down));
        assert!(s.read().unwrap().unwrap().is_empty());
        s.set_capture_enabled(true);
        let generation = s.generation();
        s.push(generation, point(Phase::Down));
        for _ in 1..CAPACITY {
            s.push(generation, point(Phase::Move));
        }
        s.push(generation, point(Phase::Move));
        assert!(matches!(s.read(), Ok(None)));
        assert_eq!(count.load(Ordering::Relaxed), 2);
        assert_eq!(s.reset(), 0);
        s.push(generation, point(Phase::Up));
        let next = s.generation();
        s.push(next, point(Phase::Down));
        s.push(next, point(Phase::Up));
        let points = s.read().unwrap().unwrap();
        assert_eq!(points.len(), 2);
        assert_eq!(points[0].phase, Phase::Down);
        assert_eq!(points[1].phase, Phase::Up);
        assert_eq!(points[1].seq, points[0].seq + 1);
        s.push(next, point(Phase::Down));
        s.set_capture_enabled(false);
        s.push(next, point(Phase::Up));
        assert!(s.read().unwrap().unwrap().is_empty());
        s.set_capture_enabled(true);
        s.push(next, point(Phase::Down));
        assert!(s.read().unwrap().unwrap().is_empty());
    }
    #[test]
    fn bounded_wakeup_fences_and_fault() {
        let count = Arc::new(AtomicUsize::new(0));
        let wake = count.clone();
        let s = PacketStream::new(move || {
            wake.fetch_add(1, Ordering::Relaxed);
        });
        s.push(0, point(Phase::Down));
        for _ in 0..CAPACITY {
            s.push(0, point(Phase::Move));
        }
        assert_eq!(count.load(Ordering::Relaxed), 1);
        s.push(0, point(Phase::Up));
        assert!(matches!(s.read(), Ok(None)));
        assert_eq!(s.reset(), 1);
        s.push(0, point(Phase::Down));
        s.cancel(0);
        assert!(matches!(s.read(),Ok(Some(items)) if items.is_empty()));
        for _ in 0..50 {
            s.push(1, point(Phase::Hover));
        }
        assert!(matches!(s.read(),Ok(Some(items)) if items.len()==32));
        s.cancel(1);
        assert!(matches!(s.read(), Ok(None)));
        s.fail("window gone");
        s.reset();
        assert_eq!(s.failure(), Some("window gone"));
        assert!(s.read().is_err());
    }
}
