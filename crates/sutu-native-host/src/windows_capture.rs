//! Windows-owned message capture boundary. No worker reads OS pointer history.
use std::{
    collections::{HashSet, VecDeque},
    thread::{self, ThreadId},
};
use windows::Win32::UI::Input::Pointer::{
    GetPointerInfoHistory, GetPointerPenInfoHistory, GetPointerType,
    POINTER_CHANGE_FIRSTBUTTON_DOWN, POINTER_CHANGE_FIRSTBUTTON_UP, POINTER_FLAG_CANCELED,
    POINTER_FLAG_DOWN, POINTER_FLAG_FIRSTBUTTON, POINTER_FLAG_INCONTACT, POINTER_FLAG_UP,
    POINTER_FLAG_UPDATE, POINTER_INFO, POINTER_PEN_INFO,
};
use windows::Win32::UI::WindowsAndMessaging::{
    PEN_FLAG_ERASER, PEN_MASK_PRESSURE, PEN_MASK_ROTATION, PEN_MASK_TILT_X, PEN_MASK_TILT_Y,
    POINTER_INPUT_TYPE, PT_MOUSE, PT_PEN, WM_POINTERDOWN, WM_POINTERUP, WM_POINTERUPDATE,
};

mod adapter;
mod owner;
mod window;
pub use adapter::{AdapterError, AdapterStats, CaptureClock, PointerAdapter, PointerBatch};
pub use owner::{PointerOwner, PointerOwnerError};

/// Explicit exclusive canvas capture. A WinTab session does not admit
/// WM_POINTER, including the driver's compatibility mouse events.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum NativeInputBackend {
    #[default]
    Pointer,
    WinTab,
}
#[derive(Clone, Debug, Default, PartialEq)]
pub enum NativeBrushMode {
    #[default]
    Reference,
    Round,
    StaticTip(sutu_native_engine::brush::StaticTip),
}
impl NativeBrushMode {
    pub fn is_class_a(&self) -> bool {
        !matches!(self, Self::Reference)
    }
}
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NativePaintMode {
    pub input: NativeInputBackend,
    pub brush: NativeBrushMode,
}

impl NativeInputBackend {
    pub fn source(self) -> sutu_input::types::InputSourceV3 {
        use sutu_input::types::InputSourceV3;
        match self {
            Self::Pointer => InputSourceV3::PointerEvent,
            Self::WinTab => InputSourceV3::WinTab,
        }
    }
}

#[cfg(feature = "gpu-recovery")]
pub use window::run_hidden_gradient_owner_probe;
pub use window::run_hidden_message_probe;
#[cfg(feature = "gpu-runtime")]
pub use window::{
    run_hidden_drawable_worker_probe, run_hidden_gpu_wake_probe, run_hidden_live_owner_probe,
};

const MAX_HISTORY: usize = 512;
const MAX_DEDUP: usize = 2048;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CaptureError {
    WrongThread,
    WrongMessage,
    Native(i32),
    EmptyHistory,
    HistoryOverflow,
    WrongPointer,
    Clock,
}

/// Values copied from the OS while processing its message. Ticks are raw,
/// not claimed driver-to-present timing or converted across clock domains.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct RawPen {
    pub device: isize,
    pub pointer: u32,
    pub frame: u32,
    pub screen_x: i32,
    pub screen_y: i32,
    pub raw_screen_x: i32,
    pub raw_screen_y: i32,
    pub flags: u32,
    pub pen_flags: u32,
    pub pressure: Option<u32>,
    pub tilt_x: Option<i32>,
    pub tilt_y: Option<i32>,
    pub rotation: Option<u32>,
    pub time_ms: u32,
    pub performance_ticks: u64,
}

impl RawPen {
    pub fn eraser(self) -> bool {
        self.pen_flags & PEN_FLAG_ERASER != 0
    }

    fn from_os(info: POINTER_PEN_INFO) -> Self {
        let p = info.pointerInfo;
        Self {
            device: p.sourceDevice.0,
            pointer: p.pointerId,
            frame: p.frameId,
            screen_x: p.ptPixelLocation.x,
            screen_y: p.ptPixelLocation.y,
            raw_screen_x: p.ptPixelLocationRaw.x,
            raw_screen_y: p.ptPixelLocationRaw.y,
            flags: p.pointerFlags.0,
            pen_flags: info.penFlags,
            pressure: (info.penMask & PEN_MASK_PRESSURE != 0).then_some(info.pressure),
            tilt_x: (info.penMask & PEN_MASK_TILT_X != 0).then_some(info.tiltX),
            tilt_y: (info.penMask & PEN_MASK_TILT_Y != 0).then_some(info.tiltY),
            rotation: (info.penMask & PEN_MASK_ROTATION != 0).then_some(info.rotation),
            time_ms: p.dwTime,
            performance_ticks: p.PerformanceCount,
        }
    }
}

pub struct PointerHistory {
    owner: ThreadId,
}

impl PointerHistory {
    pub fn on_window_thread() -> Self {
        Self {
            owner: thread::current().id(),
        }
    }

    /// Call immediately in WM_POINTERDOWN/UPDATE/UP, while the history is
    /// still valid. No fallback to the latest sample on a failed history read.
    pub fn copy_batch(
        &self,
        message: u32,
        wparam: usize,
    ) -> Result<Option<PointerBatch>, CaptureError> {
        let Some(points) = self.copy(message, wparam)? else {
            return Ok(None);
        };
        let clock = CaptureClock::sample().map_err(|_| CaptureError::Clock)?;
        Ok(Some(PointerBatch {
            message,
            clock,
            points,
        }))
    }
    /// Native app opts into mouse pointer messages. Convert only the left-button
    /// contact; promoted WM_MOUSE* messages are never consumed by the app.
    /// Pressure is explicitly a full-strength mouse fallback, not measured pen data.
    pub fn copy_application_batch(
        &self,
        message: u32,
        wparam: usize,
    ) -> Result<Option<PointerBatch>, CaptureError> {
        if self.owner != thread::current().id() {
            return Err(CaptureError::WrongThread);
        }
        if !matches!(message, WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP) {
            return Err(CaptureError::WrongMessage);
        }
        let id = (wparam & 0xffff) as u32;
        let mut kind = POINTER_INPUT_TYPE(0);
        unsafe { GetPointerType(id, &mut kind) }.map_err(|e| CaptureError::Native(e.code().0))?;
        if kind != PT_MOUSE {
            return self.copy_batch(message, wparam);
        }
        let mut count = 0;
        unsafe { GetPointerInfoHistory(id, &mut count, None) }
            .map_err(|e| CaptureError::Native(e.code().0))?;
        if count == 0 {
            return Err(CaptureError::EmptyHistory);
        }
        if count as usize > MAX_HISTORY {
            return Err(CaptureError::HistoryOverflow);
        }
        let mut items = vec![POINTER_INFO::default(); count as usize];
        unsafe { GetPointerInfoHistory(id, &mut count, Some(items.as_mut_ptr())) }
            .map_err(|e| CaptureError::Native(e.code().0))?;
        if count == 0 || count as usize != items.len() {
            return Err(CaptureError::HistoryOverflow);
        }
        if items
            .iter()
            .any(|p| p.pointerId != id || p.pointerType != PT_MOUSE)
        {
            return Err(CaptureError::WrongPointer);
        }
        let points = chronological(items.into_iter().map(mouse_sample).collect());
        let newest = points.last().ok_or(CaptureError::EmptyHistory)?;
        let message = if newest.flags & POINTER_FLAG_DOWN.0 != 0 {
            WM_POINTERDOWN
        } else if newest.flags & POINTER_FLAG_UP.0 != 0 {
            WM_POINTERUP
        } else {
            WM_POINTERUPDATE
        };
        let clock = CaptureClock::sample().map_err(|_| CaptureError::Clock)?;
        Ok(Some(PointerBatch {
            message,
            clock,
            points,
        }))
    }
    pub fn copy(&self, message: u32, wparam: usize) -> Result<Option<Vec<RawPen>>, CaptureError> {
        if self.owner != thread::current().id() {
            return Err(CaptureError::WrongThread);
        }
        if !matches!(message, WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP) {
            return Err(CaptureError::WrongMessage);
        }
        let id = (wparam & 0xffff) as u32;
        let mut kind = POINTER_INPUT_TYPE(0);
        // SAFETY: call on the thread owning the current pointer message; out
        // parameters remain alive during the synchronous calls.
        unsafe { GetPointerType(id, &mut kind) }.map_err(|e| CaptureError::Native(e.code().0))?;
        if kind != PT_PEN {
            return Ok(None);
        }
        let mut count = 0;
        unsafe { GetPointerPenInfoHistory(id, &mut count, None) }
            .map_err(|e| CaptureError::Native(e.code().0))?;
        if count == 0 {
            return Err(CaptureError::EmptyHistory);
        }
        if count as usize > MAX_HISTORY {
            return Err(CaptureError::HistoryOverflow);
        }
        let mut items = vec![POINTER_PEN_INFO::default(); count as usize];
        unsafe { GetPointerPenInfoHistory(id, &mut count, Some(items.as_mut_ptr())) }
            .map_err(|e| CaptureError::Native(e.code().0))?;
        if count == 0 || count as usize != items.len() {
            return Err(CaptureError::HistoryOverflow);
        }
        items.truncate(count as usize);
        if items
            .iter()
            .any(|p| p.pointerInfo.pointerId != id || p.pointerInfo.pointerType != PT_PEN)
        {
            return Err(CaptureError::WrongPointer);
        }
        let raw = chronological(items.into_iter().map(RawPen::from_os).collect());
        Ok(Some(raw))
    }
}

fn mouse_sample(p: POINTER_INFO) -> RawPen {
    let left = p.pointerFlags.0 & POINTER_FLAG_FIRSTBUTTON.0 != 0;
    let flags = if p.ButtonChangeType == POINTER_CHANGE_FIRSTBUTTON_DOWN {
        POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0
    } else if p.ButtonChangeType == POINTER_CHANGE_FIRSTBUTTON_UP {
        POINTER_FLAG_UP.0
    } else if left {
        POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0
    } else {
        POINTER_FLAG_UPDATE.0
    } | (p.pointerFlags.0 & POINTER_FLAG_CANCELED.0);
    RawPen {
        device: p.sourceDevice.0,
        pointer: p.pointerId,
        frame: p.frameId,
        screen_x: p.ptPixelLocation.x,
        screen_y: p.ptPixelLocation.y,
        raw_screen_x: p.ptPixelLocationRaw.x,
        raw_screen_y: p.ptPixelLocationRaw.y,
        flags,
        pen_flags: 0,
        pressure: if flags & POINTER_FLAG_INCONTACT.0 != 0 {
            Some(1024)
        } else {
            None
        },
        tilt_x: None,
        tilt_y: None,
        rotation: None,
        time_ms: p.dwTime,
        performance_ticks: p.PerformanceCount,
    }
}

fn chronological(mut newest_first: Vec<RawPen>) -> Vec<RawPen> {
    newest_first.reverse();
    newest_first
}

/// Deduplicate overlapping history batches without coalescing distinct Move
/// samples. The capture consumer resets this on any epoch/ownership fence.
#[derive(Default)]
pub struct HistoryDedup {
    seen: HashSet<RawPen>,
    order: VecDeque<RawPen>,
}

impl HistoryDedup {
    pub fn accept(&mut self, chronological: Vec<RawPen>) -> Vec<RawPen> {
        let mut result = Vec::new();
        for item in chronological {
            if self.seen.insert(item) {
                self.order.push_back(item);
                result.push(item);
                if self.order.len() > MAX_DEDUP {
                    if let Some(old) = self.order.pop_front() {
                        self.seen.remove(&old);
                    }
                }
            }
        }
        result
    }

    pub fn reset(&mut self) {
        self.seen.clear();
        self.order.clear();
    }
}

#[cfg(feature = "gpu-psd-copy")]
pub use window::run_hidden_live_psd_copy_probe;

#[cfg(feature = "gpu-psd-copy")]
pub use window::{
    run_hidden_native_layered_psd8_collision_probe, run_hidden_native_layered_psd8_probe,
    run_hidden_native_new_psd8_collision_probe, run_hidden_native_new_psd8_probe,
    run_hidden_native_open_psd_probe, run_hidden_native_psd_window_probe,
    run_hidden_native_round_layered_psd8_probe, run_hidden_native_round_psd8_probe,
    run_hidden_native_save_as_probe, run_hidden_native_save_collision_probe, run_native_launch,
    run_native_paint_new_psd8, run_native_paint_open_psd, run_native_paint_with_export,
};

#[cfg(feature = "gpu-brush-assets")]
pub use window::run_hidden_native_static_tip_probe;

#[cfg(feature = "gpu-legacy-sutu")]
pub use window::{run_hidden_native_legacy_sutu_probe, run_native_paint_legacy_sutu};
#[cfg(feature = "gpu-ora-import")]
pub use window::{run_hidden_native_ora_probe, run_native_paint_ora};

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(frame: u32, x: i32) -> RawPen {
        RawPen {
            device: 1,
            pointer: 2,
            frame,
            screen_x: x,
            screen_y: 5,
            raw_screen_x: x,
            raw_screen_y: 5,
            flags: 4,
            pen_flags: 0,
            pressure: Some(0),
            tilt_x: None,
            tilt_y: None,
            rotation: None,
            time_ms: frame,
            performance_ticks: u64::from(frame),
        }
    }

    #[test]
    fn overlapping_history_keeps_every_distinct_point_and_zero_pressure() {
        let a = sample(11, 2);
        let b = sample(12, 3);
        let c = sample(13, 4);
        let mut dedup = HistoryDedup::default();
        assert_eq!(dedup.accept(chronological(vec![b, a])), vec![a, b]);
        assert_eq!(dedup.accept(chronological(vec![c, b])), vec![c]);
        dedup.reset();
        assert_eq!(dedup.accept(vec![b]), vec![b]);
        assert_eq!(a.pressure, Some(0));
    }

    #[test]
    fn mouse_fallback_only_left_contact_has_synthetic_full_pressure() {
        use windows::Win32::UI::Input::Pointer::{
            POINTER_CHANGE_SECONDBUTTON_DOWN, POINTER_FLAGS, POINTER_FLAG_SECONDBUTTON,
        };
        let mut p = POINTER_INFO {
            pointerType: PT_MOUSE,
            ButtonChangeType: POINTER_CHANGE_SECONDBUTTON_DOWN,
            pointerFlags: POINTER_FLAG_SECONDBUTTON,
            ..Default::default()
        };
        let right = mouse_sample(p);
        assert_eq!(
            right.flags & (POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0 | POINTER_FLAG_UP.0),
            0
        );
        assert_eq!(right.pressure, None);
        p.ButtonChangeType = POINTER_CHANGE_FIRSTBUTTON_DOWN;
        p.pointerFlags = POINTER_FLAGS(POINTER_FLAG_FIRSTBUTTON.0 | POINTER_FLAG_SECONDBUTTON.0);
        let down = mouse_sample(p);
        assert_eq!(down.flags, POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0);
        assert_eq!(down.pressure, Some(1024));
        p.ButtonChangeType = POINTER_CHANGE_SECONDBUTTON_DOWN;
        let movement = mouse_sample(p);
        assert_eq!(
            movement.flags,
            POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0
        );
        p.pointerFlags = POINTER_FLAG_SECONDBUTTON;
        p.ButtonChangeType = POINTER_CHANGE_FIRSTBUTTON_UP;
        let up = mouse_sample(p);
        assert_eq!(up.flags, POINTER_FLAG_UP.0);
        assert_eq!(up.pressure, None);
    }
    #[test]
    fn wrong_thread_cannot_query_os_history() {
        let capture = PointerHistory::on_window_thread();
        let result = std::thread::spawn(move || capture.copy(WM_POINTERDOWN, 1))
            .join()
            .unwrap();
        assert_eq!(result, Err(CaptureError::WrongThread));
    }
}

#[cfg(feature = "gpu-runtime")]
mod surface_probe;
#[cfg(feature = "gpu-runtime")]
pub use surface_probe::run_hidden_surface_probe;

#[cfg(all(windows, feature = "gpu-recovery"))]
pub use window::run_hidden_live_recovery_probe;

#[cfg(feature = "gpu-recovery")]
pub use window::{
    run_hidden_native_dense_recovery_open_probe, run_hidden_native_layer_panel_window_probe,
    run_hidden_native_panel_window_probe, run_hidden_native_recovery_open_probe,
    run_hidden_native_round_layer_panel_window_probe, run_hidden_native_round_window_probe,
    run_hidden_native_round_wintab_window_probe, run_hidden_native_window_probe,
    run_hidden_native_wintab_window_probe, run_native_paint, run_native_paint_recover,
    run_native_paint_with_panel,
};
