//! Normalize copied Windows Ink history into the one V3 ingress. No OS query
//! occurs in this consumer. A capture fault retires the epoch, never interpolates it.
use super::{HistoryDedup, RawPen, MAX_HISTORY};
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3, NativeTabletEventV3};
use windows::Win32::{
    System::Performance::QueryPerformanceFrequency,
    UI::{
        Input::Pointer::{
            POINTER_FLAG_CANCELED, POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_UP,
        },
        WindowsAndMessaging::{PEN_FLAG_INVERTED, WM_POINTERDOWN, WM_POINTERUP, WM_POINTERUPDATE},
    },
};

const PRESSURE_MAX: u32 = 1024;
const MAX_AGE_US: u64 = 60_000_000;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AdapterError {
    Clock,
    StaleClock,
    InvalidMessage,
    InvalidBatch,
    MissingDown,
    MissingUp,
    Cancelled,
    UnsupportedEraser,
    MissingPressure,
    InvalidAttributes,
    Exhausted,
    ResetRequired,
}

#[derive(Clone, Copy, Debug)]
pub struct CaptureClock {
    pub qpc_hz: u64,
    pub arrival_qpc_us: u64,
    pub arrival_tick_ms: u64,
    pub bracket_us: u64,
}
impl CaptureClock {
    pub fn sample() -> Result<Self, AdapterError> {
        let mut hz = 0i64;
        // SAFETY: valid local output storage.
        unsafe { QueryPerformanceFrequency(&mut hz) }.map_err(|_| AdapterError::Clock)?;
        let [before, ticks, after] = sutu_input::clock::calibration_sample();
        if hz <= 0 || before == 0 || after < before || after - before > 50_000 {
            return Err(AdapterError::Clock);
        }
        Ok(Self {
            qpc_hz: hz as u64,
            arrival_qpc_us: after,
            arrival_tick_ms: ticks / 1000,
            bracket_us: after - before,
        })
    }
    fn time(self, raw: RawPen) -> Result<u64, AdapterError> {
        if self.qpc_hz == 0 || self.arrival_qpc_us == 0 || self.bracket_us > 50_000 {
            return Err(AdapterError::Clock);
        }
        let timestamp = if raw.performance_ticks != 0 {
            u64::try_from(u128::from(raw.performance_ticks) * 1_000_000 / u128::from(self.qpc_hz))
                .map_err(|_| AdapterError::Clock)?
        } else if raw.time_ms != 0 {
            let age_ms = (self.arrival_tick_ms as u32).wrapping_sub(raw.time_ms) as u64;
            self.arrival_qpc_us
                .checked_sub(age_ms * 1000)
                .ok_or(AdapterError::StaleClock)?
        } else {
            // Both OS timestamp fields absent. Keep order using captured host arrival,
            // not a fabricated hardware/device latency measurement.
            self.arrival_qpc_us
        };
        if timestamp > self.arrival_qpc_us || self.arrival_qpc_us - timestamp > MAX_AGE_US {
            return Err(AdapterError::StaleClock);
        }
        Ok(timestamp)
    }
}

#[derive(Debug)]
pub struct PointerBatch {
    pub message: u32,
    pub clock: CaptureClock,
    pub points: Vec<RawPen>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Active {
    device: isize,
    pointer: u32,
    stroke: u64,
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AdapterStats {
    pub accepted: u64,
    pub clock_corrections: u64,
    pub ignored_contact_without_down: u64,
    pub ignored_other_pointer: u64,
}

#[derive(Default)]
pub struct PointerAdapter {
    dedup: HistoryDedup,
    active: Option<Active>,
    seq: u64,
    stroke_seed: u64,
    last_host_us: Option<u64>,
    needs_reset: bool,
    stats: AdapterStats,
}
impl PointerAdapter {
    pub fn stats(&self) -> AdapterStats {
        self.stats
    }
    /// The owner must also fence HostSession. A held contact may not seed a new stroke
    /// from an UPDATE history batch after this point.
    pub fn fence(&mut self) {
        self.dedup.reset();
        self.active = None;
        self.last_host_us = None;
        self.needs_reset = false;
    }

    pub fn accept(
        &mut self,
        batch: PointerBatch,
    ) -> Result<Vec<NativeTabletEventV3>, AdapterError> {
        if self.needs_reset {
            return Err(AdapterError::ResetRequired);
        }
        match self.accept_inner(batch) {
            Ok(events) => {
                self.stats.accepted += events.len() as u64;
                Ok(events)
            }
            Err(error) => {
                self.active = None;
                self.needs_reset = true;
                Err(error)
            }
        }
    }

    fn accept_inner(
        &mut self,
        batch: PointerBatch,
    ) -> Result<Vec<NativeTabletEventV3>, AdapterError> {
        if !matches!(
            batch.message,
            WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP
        ) {
            return Err(AdapterError::InvalidMessage);
        }
        if batch.points.is_empty() || batch.points.len() > MAX_HISTORY {
            return Err(AdapterError::InvalidBatch);
        }
        let newest = *batch.points.last().ok_or(AdapterError::InvalidBatch)?;
        if batch
            .points
            .iter()
            .any(|p| p.pointer != newest.pointer || p.device != newest.device)
        {
            return Err(AdapterError::InvalidBatch);
        }
        if self
            .active
            .is_some_and(|a| a.pointer != newest.pointer || a.device != newest.device)
        {
            self.stats.ignored_other_pointer += batch.points.len() as u64;
            return Ok(Vec::new());
        }
        // Check the actual latest message edge, not frameId continuity (a Win32
        // frame identifier is shared between pointers and need not be consecutive).
        if newest.flags & POINTER_FLAG_CANCELED.0 != 0 {
            return Err(AdapterError::Cancelled);
        }
        if batch.message == WM_POINTERDOWN && newest.flags & POINTER_FLAG_DOWN.0 == 0 {
            return Err(AdapterError::MissingDown);
        }
        if batch.message == WM_POINTERUP && newest.flags & POINTER_FLAG_UP.0 == 0 {
            return Err(AdapterError::MissingUp);
        }

        let mut fresh = self.dedup.accept(batch.points);
        if self.active.is_none() && batch.message == WM_POINTERDOWN {
            // A fresh Down authorizes just this contact, not old hover/down history.
            if let Some(index) = fresh
                .iter()
                .rposition(|p| p.flags & POINTER_FLAG_DOWN.0 != 0)
            {
                fresh.drain(..index);
            }
        }
        let mut events = Vec::with_capacity(fresh.len());
        for point in fresh {
            let flags = point.flags;
            if flags & POINTER_FLAG_CANCELED.0 != 0 && self.active.is_some() {
                return Err(AdapterError::Cancelled);
            }
            let down = flags & POINTER_FLAG_DOWN.0 != 0;
            let up = flags & POINTER_FLAG_UP.0 != 0;
            let contact = flags & POINTER_FLAG_INCONTACT.0 != 0;
            let (phase, stroke) = if let Some(active) = self.active {
                if down {
                    return Err(AdapterError::InvalidBatch);
                }
                if up {
                    (Phase::Up, active.stroke)
                } else if contact {
                    (Phase::Move, active.stroke)
                } else {
                    return Err(AdapterError::MissingUp);
                }
            } else if down && batch.message == WM_POINTERDOWN {
                if !contact || up {
                    return Err(AdapterError::InvalidBatch);
                }
                self.stroke_seed = self
                    .stroke_seed
                    .checked_add(1)
                    .ok_or(AdapterError::Exhausted)?;
                self.active = Some(Active {
                    device: point.device,
                    pointer: point.pointer,
                    stroke: self.stroke_seed,
                });
                (Phase::Down, self.stroke_seed)
            } else if contact || down || up {
                self.stats.ignored_contact_without_down += 1;
                continue;
            } else {
                (Phase::Hover, 0)
            };
            if phase != Phase::Hover && (point.eraser() || point.pen_flags & PEN_FLAG_INVERTED != 0)
            {
                return Err(AdapterError::UnsupportedEraser);
            }
            let pressure = match point.pressure {
                Some(value) if value <= PRESSURE_MAX => value as f32 / PRESSURE_MAX as f32,
                Some(_) => return Err(AdapterError::InvalidAttributes),
                None if matches!(phase, Phase::Up | Phase::Hover) => 0.0,
                None => return Err(AdapterError::MissingPressure),
            };
            if point.tilt_x.is_some_and(|x| !(-90..=90).contains(&x))
                || point.tilt_y.is_some_and(|y| !(-90..=90).contains(&y))
                || point.rotation.is_some_and(|r| r > 359)
            {
                return Err(AdapterError::InvalidAttributes);
            }
            let raw_time = batch.clock.time(point)?;
            let time = if let Some(last) = self.last_host_us {
                if raw_time < last.saturating_sub(1000) {
                    return Err(AdapterError::StaleClock);
                }
                if raw_time <= last {
                    self.stats.clock_corrections += 1;
                    last.checked_add(1).ok_or(AdapterError::Exhausted)?
                } else {
                    raw_time
                }
            } else {
                raw_time
            };
            self.last_host_us = Some(time);
            self.seq = self.seq.checked_add(1).ok_or(AdapterError::Exhausted)?;
            events.push(NativeTabletEventV3 {
                seq: self.seq,
                stroke_id: stroke,
                pointer_id: point.pointer,
                device_id: format!("win-pointer:{:x}", point.device as usize),
                source: InputSourceV3::PointerEvent,
                phase,
                x_px: point.screen_x as f32,
                y_px: point.screen_y as f32,
                pressure_0_1: pressure,
                raw_pressure: point.pressure,
                raw_pressure_max: point.pressure.map(|_| PRESSURE_MAX),
                tilt_x_deg: point.tilt_x.unwrap_or(0) as f32,
                tilt_y_deg: point.tilt_y.unwrap_or(0) as f32,
                rotation_deg: point.rotation.unwrap_or(0) as f32,
                host_time_us: time,
                device_time_us: None,
                driver_time_us: None,
                debug_coords: None,
            });

            if phase == Phase::Up {
                self.active = None;
            }
        }
        Ok(events)
    }
}

#[cfg(test)]
mod tests;
