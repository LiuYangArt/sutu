use super::{pump, window_proc, Context, Event, Result, GPU_WAKE_MESSAGE};
use crate::windows_capture::PointerHistory;
use std::{
    cell::Cell,
    num::NonZeroIsize,
    sync::{atomic::AtomicBool, mpsc},
    thread,
    time::{Duration, Instant},
};
use sutu_native_gpu::GpuWorker;
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::*,
    },
};
struct PumpedWorker(GpuWorker);
impl Drop for PumpedWorker {
    fn drop(&mut self) {
        stop_with_pump(&mut self.0);
    }
}
unsafe extern "system" fn drawable_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // Defer destruction until the owner has pumped GPU shutdown.
    if msg == WM_CLOSE {
        let ptr = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } as *const Context;
        if let Some(ctx) = unsafe { ptr.as_ref() } {
            ctx.deliver(Event::Timeout);
        }
        return LRESULT(0);
    }
    unsafe { window_proc(hwnd, msg, w, l) }
}

fn stop_with_pump(worker: &mut GpuWorker) {
    worker.begin_shutdown();
    let deadline = Instant::now() + Duration::from_secs(45);
    while !worker.is_finished() {
        let mut msg = MSG::default();
        // PeekMessage also dispatches synchronous sent messages from DXGI.
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        if Instant::now() > deadline {
            // This isolated diagnostic process must not destroy an HWND while
            // its worker is still inside DXGI. Terminate the probe only.
            eprintln!("drawable GPU shutdown watchdog expired");
            std::process::exit(1)
        }
        thread::sleep(Duration::from_millis(1));
    }
}

pub fn run_hidden_drawable_worker_probe() -> Result<()> {
    run_hidden_with_pump(pump)
}
pub(super) fn run_hidden_with_pump(
    run: impl FnOnce(HWND, &Context, &mpsc::Receiver<Event>, &mut GpuWorker) -> Result<()>,
) -> Result<()> {
    let (tx, rx) = mpsc::sync_channel(32);
    let mut ctx = Context {
        capture: PointerHistory::on_window_thread(),
        tx,
        overflow: AtomicBool::new(false),
        epoch: Cell::new(0),
    };
    unsafe {
        let instance = GetModuleHandleW(None)?;
        let class = w!("SutuNativeDrawableWorkerProbe");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(drawable_proc),
            hInstance: instance.into(),
            lpszClassName: class,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err("drawable class registration failed".into());
        }
        let hwnd = CreateWindowExW(
            WS_EX_NOACTIVATE,
            class,
            w!("Sutu hidden drawable worker"),
            WS_POPUP,
            0,
            0,
            520,
            260,
            None,
            None,
            instance,
            Some((&mut ctx as *mut Context).cast()),
        );
        let Some(raw) = NonZeroIsize::new(hwnd.0) else {
            let _ = UnregisterClassW(class, instance);
            return Err("drawable HWND creation failed".into());
        };
        let result = (|| {
            if SetTimer(hwnd, 1, 45_000, None) == 0 {
                return Err("drawable watchdog failed".into());
            }
            let hwnd_value = hwnd.0;
            // SAFETY: this function owns HWND; pump until worker stops before destroying it.
            let mut worker = PumpedWorker(GpuWorker::start_surface_async(
                raw,
                [520, 260],
                false,
                move || {
                    PostMessageW(HWND(hwnd_value), GPU_WAKE_MESSAGE, WPARAM(0), LPARAM(0)).is_ok()
                },
            )?);
            run(hwnd, &ctx, &rx, &mut worker.0)
        })();
        let _ = KillTimer(hwnd, 1);
        let _ = DestroyWindow(hwnd);
        let _ = UnregisterClassW(class, instance);
        result
    }
}
