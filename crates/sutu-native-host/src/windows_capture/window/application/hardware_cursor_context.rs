//! Local canvas cursor routing; no global hooks or programmatic pointer motion.
use super::*;
use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT};
impl Context {
    pub(in crate::windows_capture::window::application) fn refresh_hardware_cursor(
        &self,
        hwnd: HWND,
        owner: &Application,
    ) {
        let handle = self.hardware_cursor.borrow_mut().update(
            &owner.live.state(),
            owner.live.geometry(),
            owner.live.pan_modifier() || owner.live.pan_active() || !self.input.get(),
            self.hidden,
        );
        self.cursor_handle.set(handle);
        let hide = self.input.get() && owner.live.overlay_cursor_active();
        let old = self.hide_cursor.replace(hide);
        if !self.hidden && old != hide && unsafe { GetForegroundWindow() } == hwnd {
            let mut pt = POINT::default();
            if unsafe { GetCursorPos(&mut pt) }.is_ok()
                && owner
                    .live
                    .geometry()
                    .contains_screen([pt.x as f32, pt.y as f32])
            {
                // Only our foreground client can change its cursor when the
                // valid GPU overlay becomes active or is retired.
                if !self.set_client_cursor() {
                    if let Ok(cursor) = unsafe { LoadCursorW(None, IDC_CROSS) } {
                        unsafe {
                            SetCursor(cursor);
                        }
                    }
                }
            }
        }
    }
    pub(super) fn set_client_cursor(&self) -> bool {
        if self.hidden || !self.input.get() {
            return false;
        }
        if self.hide_cursor.get() {
            unsafe {
                SetCursor(HCURSOR::default());
            }
            return true;
        }
        let handle = self.cursor_handle.get();
        if handle.is_invalid() {
            return false;
        }
        unsafe {
            SetCursor(handle);
        }
        true
    }
    pub(super) fn track_cursor_leave(&self, hwnd: HWND) {
        // Cosmetic only: never route a compatibility mouse event as a pen.
        if self.hidden || self.backend != NativeInputBackend::WinTab || self.tracking_mouse.get() {
            return;
        }
        let mut request = TRACKMOUSEEVENT {
            cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
            dwFlags: TME_LEAVE,
            hwndTrack: hwnd,
            dwHoverTime: 0,
        };
        if unsafe { TrackMouseEvent(&mut request) }.is_ok() {
            self.tracking_mouse.set(true);
        }
    }
}
