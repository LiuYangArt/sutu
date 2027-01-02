//! Isolated hidden Win32 dispatch probe. No system input is injected.
use super::{CaptureError, PointerBatch, PointerHistory};
use std::cell::Cell;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, SyncSender},
};
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

#[cfg(feature = "gpu-recovery")]
mod application;
#[cfg(feature = "gpu-recovery")]
pub use application::{
    run_hidden_native_dense_recovery_open_probe, run_hidden_native_layer_panel_window_probe,
    run_hidden_native_panel_window_probe, run_hidden_native_recovery_open_probe,
    run_hidden_native_round_layer_panel_window_probe, run_hidden_native_round_window_probe,
    run_hidden_native_round_wintab_window_probe, run_hidden_native_window_probe,
    run_hidden_native_wintab_window_probe, run_native_paint, run_native_paint_recover,
    run_native_paint_with_panel,
};

const PROBE_MESSAGE: u32 = WM_APP + 1;
const GPU_WAKE_MESSAGE: u32 = WM_APP + 2;
#[cfg(feature = "gpu-runtime")]
mod drawable_probe;
#[cfg(feature = "gpu-runtime")]
mod worker_probe;
#[cfg(feature = "gpu-recovery")]
pub use drawable_probe::run_hidden_gradient_owner_probe;
#[cfg(all(windows, feature = "gpu-recovery"))]
pub use drawable_probe::run_hidden_live_recovery_probe;
#[cfg(feature = "gpu-runtime")]
pub use drawable_probe::{run_hidden_drawable_worker_probe, run_hidden_live_owner_probe};

#[cfg(feature = "gpu-runtime")]
pub use worker_probe::run_hidden_gpu_wake_probe;

#[derive(Debug)]
enum Event {
    Probe,
    GpuWake,
    Timeout,
    Pen { epoch: u64, batch: PointerBatch },
    Fence(u64),
    Fault { epoch: u64, error: CaptureError },
}

struct Context {
    capture: PointerHistory,
    tx: SyncSender<Event>,
    overflow: AtomicBool,
    epoch: Cell<u64>,
}

impl Context {
    fn advance_epoch(&self) -> u64 {
        if let Some(next) = self.epoch.get().checked_add(1) {
            self.epoch.set(next);
        } else {
            self.overflow.store(true, Ordering::Release);
        }
        self.epoch.get()
    }
    fn deliver(&self, event: Event) {
        if self.tx.try_send(event).is_err() {
            // Never drop a packet silently; the consumer must fence this stream.
            self.overflow.store(true, Ordering::Release);
            self.advance_epoch();
        }
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_NCCREATE {
        // SAFETY: CreateWindowExW below supplies a live Context for this
        // window's lifetime; save its pointer during initial creation.
        let cs = unsafe { &*(l.0 as *const CREATESTRUCTW) };
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, cs.lpCreateParams as isize);
        }
    }
    let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Context;
    if let Some(ctx) = unsafe { ptr.as_ref() } {
        match msg {
            WM_POINTERDOWN | WM_POINTERUPDATE | WM_POINTERUP => {
                // This is before fetching another message, and never blocks
                // for a document/GPU/UI operation.
                match ctx.capture.copy_batch(msg, w.0) {
                    Ok(Some(batch)) => ctx.deliver(Event::Pen {
                        epoch: ctx.epoch.get(),
                        batch,
                    }),
                    Ok(None) => {}
                    Err(error) => {
                        let epoch = ctx.advance_epoch();
                        ctx.deliver(Event::Fault { epoch, error });
                    }
                }
                return LRESULT(0);
            }
            WM_POINTERCAPTURECHANGED | WM_KILLFOCUS | WM_DPICHANGED => {
                ctx.deliver(Event::Fence(ctx.advance_epoch()));
            }
            GPU_WAKE_MESSAGE => {
                ctx.deliver(Event::GpuWake);
                return LRESULT(0);
            }
            WM_TIMER => {
                ctx.deliver(Event::Timeout);
                return LRESULT(0);
            }
            PROBE_MESSAGE => {
                ctx.deliver(Event::Probe);
                return LRESULT(0);
            }
            WM_CLOSE => {
                let _ = unsafe { DestroyWindow(hwnd) };
                return LRESULT(0);
            }
            WM_DESTROY => {
                unsafe { PostQuitMessage(0) };
                return LRESULT(0);
            }
            WM_NCDESTROY => unsafe {
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            },
            _ => {}
        }
    }
    unsafe { DefWindowProcW(hwnd, msg, w, l) }
}

/// Creates a message-only window on this thread and dispatches one private
/// probe, then closes it. It never opens a visible window or sends pen events.
pub fn run_hidden_message_probe() -> Result<(), String> {
    let (tx, rx) = mpsc::sync_channel(8);
    let mut ctx = Context {
        capture: PointerHistory::on_window_thread(),
        tx,
        overflow: AtomicBool::new(false),
        epoch: Cell::new(0),
    };
    unsafe {
        let instance = GetModuleHandleW(None).map_err(|e| e.to_string())?;
        let class = w!("SutuNativeHiddenDispatchProbe");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(window_proc),
            hInstance: instance.into(),
            lpszClassName: class,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err("RegisterClassW failed".into());
        }
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            class,
            w!("Sutu Native Probe"),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            HWND_MESSAGE,
            None,
            instance,
            Some((&mut ctx as *mut Context).cast()),
        );
        if hwnd.0 == 0 {
            let _ = UnregisterClassW(class, instance);
            return Err("CreateWindowExW failed".into());
        }
        let result = (|| {
            PostMessageW(hwnd, PROBE_MESSAGE, WPARAM(0), LPARAM(0)).map_err(|e| e.to_string())?;
            PostMessageW(hwnd, WM_CLOSE, WPARAM(0), LPARAM(0)).map_err(|e| e.to_string())?;
            let mut msg = MSG::default();
            loop {
                let status = GetMessageW(&mut msg, None, 0, 0).0;
                if status == -1 {
                    return Err("GetMessageW failed".into());
                }
                if status == 0 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            Ok::<(), String>(())
        })();
        if result.is_err() {
            let _ = DestroyWindow(hwnd);
        }
        let _ = UnregisterClassW(class, instance);
        result?;
    }
    let mut probes = 0;
    while let Ok(event) = rx.try_recv() {
        match event {
            Event::Probe => probes += 1,
            Event::GpuWake | Event::Timeout => return Err("unexpected GPU/timer event".into()),
            Event::Pen { epoch, batch } => {
                return Err(format!(
                    "unexpected pen data in epoch {epoch}: {} packets",
                    batch.points.len()
                ))
            }
            Event::Fault { epoch, error } => {
                return Err(format!("capture fault in epoch {epoch}: {error:?}"))
            }
            Event::Fence(epoch) => {
                let _ = epoch;
            }
        }
    }
    if ctx.overflow.load(Ordering::Acquire) || probes != 1 {
        return Err("message probe incomplete".into());
    }
    Ok(())
}

#[cfg(feature = "gpu-psd-copy")]
pub use drawable_probe::run_hidden_live_psd_copy_probe;

#[cfg(feature = "gpu-psd-copy")]
pub use application::{
    run_hidden_native_layered_psd8_collision_probe, run_hidden_native_layered_psd8_probe,
    run_hidden_native_new_psd8_collision_probe, run_hidden_native_new_psd8_probe,
    run_hidden_native_open_psd_probe, run_hidden_native_psd_window_probe,
    run_hidden_native_round_layered_psd8_probe, run_hidden_native_round_psd8_probe,
    run_hidden_native_save_as_probe, run_hidden_native_save_collision_probe, run_native_launch,
    run_native_paint_new_psd8, run_native_paint_open_psd, run_native_paint_with_export,
};

#[cfg(feature = "gpu-brush-assets")]
pub use application::run_hidden_native_static_tip_probe;

#[cfg(feature = "gpu-legacy-sutu")]
pub use application::{run_hidden_native_legacy_sutu_probe, run_native_paint_legacy_sutu};
#[cfg(feature = "gpu-ora-import")]
pub use application::{run_hidden_native_ora_probe, run_native_paint_ora};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_hidden_win32_message_loop_dispatches_and_exits() {
        std::thread::spawn(run_hidden_message_probe)
            .join()
            .unwrap()
            .unwrap();
    }
    #[test]
    fn queue_overflow_advances_epoch_for_the_owner_to_fence() {
        let (tx, rx) = mpsc::sync_channel(1);
        let ctx = Context {
            capture: PointerHistory::on_window_thread(),
            tx,
            overflow: AtomicBool::new(false),
            epoch: Cell::new(0),
        };
        ctx.deliver(Event::Probe);
        ctx.deliver(Event::Probe);
        assert!(ctx.overflow.load(Ordering::Acquire));
        assert_eq!(ctx.epoch.get(), 1);
        assert!(matches!(rx.try_recv(), Ok(Event::Probe)));
        ctx.deliver(Event::Fence(ctx.advance_epoch()));
        assert!(matches!(rx.try_recv(), Ok(Event::Fence(2))));
    }
}
