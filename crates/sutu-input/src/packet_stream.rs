//! Bounded handoff from the WinTab polling thread to the owner of the JS port.
use crate::types::{InputPhaseV3 as Phase, NativeTabletEventV3 as Point};
use std::{collections::VecDeque, sync::Mutex};
const CAPACITY: usize = 512;

#[derive(Default)]
struct State {
    generation: u64,
    seq: u64,
    coalesced: u64,
    abort: bool,
    failure: Option<&'static str>,
    points: VecDeque<Point>,
}
pub struct PacketStream {
    state: Mutex<State>,
    wake: Box<dyn Fn() + Send + Sync>,
}
impl PacketStream {
    pub fn new(wake: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            state: Mutex::new(State {
                points: VecDeque::with_capacity(CAPACITY),
                ..State::default()
            }),
            wake: Box::new(wake),
        }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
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
    pub fn fail(&self, message: &'static str) {
        self.lock().failure = Some(message);
        (self.wake)();
    }
    pub fn cancel(&self, generation: u64) {
        let mut s = self.lock();
        if s.abort || s.generation != generation {
            return;
        }
        s.abort = true;
        drop(s);
        (self.wake)();
    }
    pub fn push(&self, generation: u64, mut point: Point) {
        let mut s = self.lock();
        if s.generation != generation || s.abort || s.failure.is_some() {
            return;
        }
        s.seq += 1;
        point.seq = s.seq;
        if s.points.len() == CAPACITY {
            if let Some(last) = s.points.back_mut() {
                if point.phase == Phase::Move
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
        assert!(s.read().is_err());
    }
}
