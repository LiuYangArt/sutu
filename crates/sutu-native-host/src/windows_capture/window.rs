//! Isolated hidden Win32 dispatch probe. No system input is injected.
use super::{CaptureError, PointerHistory, RawPen};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, SyncSender},
};
use windows::core::w;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

const PROBE_MESSAGE: u32 = WM_APP + 1;

#[derive(Debug)]
enum Event {
    Probe,
    Pen(Vec<RawPen>),
    Fence,
    Fault(CaptureError),
}

struct Context {
    capture: PointerHistory,
    tx: SyncSender<Event>,
    overflow: AtomicBool,
}

impl Context {
    fn deliver(&self, event: Event) {
        if self.tx.try_send(event).is_err() {
            // Never drop a packet silently; the consumer must fence this stream.
            self.overflow.store(true, Ordering::Release);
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
                match ctx.capture.copy(msg, w.0) {
                    Ok(Some(points)) => ctx.deliver(Event::Pen(points)),
                    Ok(None) => {}
                    Err(error) => ctx.deliver(Event::Fault(error)),
                }
                return LRESULT(0);
            }
            WM_POINTERCAPTURECHANGED | WM_KILLFOCUS | WM_DPICHANGED => {
                ctx.deliver(Event::Fence);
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
            Event::Pen(points) => {
                return Err(format!("unexpected pen data: {} packets", points.len()))
            }
            Event::Fault(error) => return Err(format!("capture fault: {error:?}")),
            Event::Fence => {}
        }
    }
    if ctx.overflow.load(Ordering::Acquire) || probes != 1 {
        return Err("message probe incomplete".into());
    }
    Ok(())
}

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
}
