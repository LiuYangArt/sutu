//! A hidden drawable HWND, not the message-only input/wakeup fixture.
//! Never sets WS_VISIBLE or activates the window.
use std::num::NonZeroIsize;
use windows::core::w;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct HiddenWindow(HWND);
impl Drop for HiddenWindow {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}
impl HiddenWindow {
    fn check(&self, extent: [u32; 2]) -> Result<()> {
        let mut rect = RECT::default();
        unsafe {
            GetClientRect(self.0, &mut rect)?;
        }
        let actual = [
            (rect.right - rect.left) as u32,
            (rect.bottom - rect.top) as u32,
        ];
        if actual != extent || unsafe { IsWindowVisible(self.0) }.as_bool() {
            return Err(format!("hidden client extent mismatch: {actual:?}").into());
        }
        Ok(())
    }
}
pub fn run_hidden_surface_probe() -> Result<()> {
    let instance = unsafe { GetModuleHandleW(None)? };
    // Standard STATIC class; WS_POPUP has no frame and no WS_VISIBLE.
    let window = HiddenWindow(unsafe {
        CreateWindowExW(
            WS_EX_NOACTIVATE,
            w!("STATIC"),
            w!("Sutu hidden drawable GPU proof"),
            WS_POPUP,
            0,
            0,
            520,
            260,
            None,
            None,
            instance,
            None,
        )
    });
    if window.0 .0 == 0 {
        return Err("hidden drawable HWND creation failed".into());
    }
    window.check([520, 260])?;
    let hwnd = NonZeroIsize::new(window.0 .0).ok_or("null HWND")?;
    // SAFETY: window remains owned on this thread until the probe returns and
    // its GPU surfaces have been dropped. The callback only resizes this HWND.
    unsafe {
        sutu_native_gpu::run_hidden_surface_probe(hwnd, |extent| {
            SetWindowPos(
                window.0,
                HWND(0),
                0,
                0,
                extent[0] as i32,
                extent[1] as i32,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
            )?;
            window.check(extent)
        })
    }?;
    window.check([320, 200])?;
    Ok(())
}
