//! A real HWND message-loop wakeup exercise. Input is an explicit raw-history
//! fixture, never injected as OS pen events, and the window remains message-only.
use super::{window_proc, Context, Event, GPU_WAKE_MESSAGE, PROBE_MESSAGE};
use crate::{
    windows_capture::{CaptureClock, PointerBatch, PointerHistory, PointerOwner, RawPen},
    CanvasGeometry, CanvasPlacement, HostSession,
};
use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver},
    },
};
use sutu_input::types::InputSourceV3;
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
use sutu_native_gpu::{GpuTile, GpuWorker};
use windows::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::Pointer::{
                POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_UP, POINTER_FLAG_UPDATE,
            },
            WindowsAndMessaging::*,
        },
    },
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const D: u32 = POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0;
const M: u32 = POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0;
const U: u32 = POINTER_FLAG_UP.0;

fn raw(frame: u32, flags: u32, x: i32, y: i32, p: Option<u32>) -> RawPen {
    RawPen {
        device: 8,
        pointer: 3,
        frame,
        screen_x: x,
        screen_y: y,
        raw_screen_x: x,
        raw_screen_y: y,
        flags,
        pen_flags: 0,
        pressure: p,
        tilt_x: Some(10),
        tilt_y: Some(-15),
        rotation: Some(20),
        time_ms: frame,
        performance_ticks: u64::from(frame) * 1000,
    }
}
pub(super) fn fixture() -> Vec<(u32, Vec<RawPen>)> {
    let a = raw(1, D, 244, 125, Some(1024));
    let b = raw(2, M, 255, 125, Some(512));
    let c = raw(3, M, 261, 125, Some(1024));
    let d = raw(4, U, 266, 125, None);
    let e = raw(5, D, 250, 250, Some(1024));
    let f = raw(6, M, 260, 254, Some(0));
    let g = raw(6, M, 264, 258, Some(1024));
    let h = raw(7, U, 268, 258, None);
    vec![
        (WM_POINTERDOWN, vec![a]),
        (WM_POINTERUPDATE, vec![a, b, c]),
        (WM_POINTERUP, vec![c, d]),
        (WM_POINTERDOWN, vec![e]),
        (WM_POINTERUPDATE, vec![e, f, g]),
        (WM_POINTERUP, vec![g, h]),
    ]
}
#[cfg(feature = "gpu-recovery")]
pub(super) fn application_fixture(round_wintab: bool) -> Vec<(u32, Vec<RawPen>)> {
    let mut points = fixture();
    if round_wintab {
        for (_, history) in &mut points {
            for p in history {
                p.pressure = match p.frame {
                    1 => Some(154), // Native fallback band, >0.08 and <=0.2.
                    2 => Some(41),  // Low pressure continuation.
                    _ => p.pressure,
                };
            }
        }
    }
    points
}
pub(super) fn batch(message: u32, points: Vec<RawPen>) -> PointerBatch {
    PointerBatch {
        message,
        points,
        clock: CaptureClock {
            qpc_hz: 1_000_000,
            arrival_qpc_us: 100_000,
            arrival_tick_ms: 100,
            bracket_us: 3,
        },
    }
}

fn dispatch(host: &mut HostSession<GpuTile>, worker: &GpuWorker) -> Result<()> {
    if let Some(job) = host.dispatch_next().map_err(|e| format!("{e:?}"))? {
        let ticket = job.ticket();
        if let Err(error) = worker.dispatch(job) {
            host.complete_job(ticket, Err(error))
                .map_err(|e| format!("{e:?}"))?;
            return Err(error.into());
        }
    }
    Ok(())
}

fn events(hwnd: HWND, ctx: &Context, rx: Receiver<Event>) -> Result<()> {
    // SAFETY: this hwnd lives until this function returns and the worker joins.
    let hwnd_value = hwnd.0;
    let worker = GpuWorker::start_with_wakeup(move || {
        unsafe { PostMessageW(HWND(hwnd_value), GPU_WAKE_MESSAGE, WPARAM(0), LPARAM(0)) }.is_ok()
    })?;
    let size = CanvasSize::new(520, 260)?;
    let mut gpu = HostSession::<GpuTile>::new(
        Engine::new_with_tiles(7, size, Limits::default()),
        InputSourceV3::PointerEvent,
    );
    let mut cpu = HostSession::new(
        Engine::new(7, size, Limits::default()),
        InputSourceV3::PointerEvent,
    );
    let mut owner = PointerOwner::new(gpu.generation());
    let mut reference = PointerOwner::new(cpu.generation());
    let geometry = CanvasGeometry::new(
        1,
        CanvasPlacement {
            screen_origin: [0.; 2],
            physical_extent: [520, 260],
            document_origin: [0.; 2],
            logical_zoom: 1.,
            dpi_scale: 1.,
        },
    )
    .map_err(|e| format!("{e:?}"))?;
    let viewport = geometry.input_viewport();
    let mut admitted = 0usize;
    let mut wakeups = 0;
    let mut previews = 0;
    let mut next_batch = 0;
    unsafe {
        PostMessageW(hwnd, PROBE_MESSAGE, WPARAM(0), LPARAM(0))?;
    }
    loop {
        let mut msg = MSG::default();
        let status = unsafe { GetMessageW(&mut msg, None, 0, 0) }.0;
        if status <= 0 {
            return Err("hidden GPU event pump stopped early".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            owner
                .fence_to(&mut gpu, ctx.epoch.get())
                .map_err(|e| format!("{e:?}"))?;
            return Err("capture or wake queue overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::Probe => {
                    let epoch = ctx.epoch.get();
                    for (i, (message, points)) in fixture().into_iter().enumerate().skip(next_batch)
                    {
                        let a = owner
                            .accept(&mut gpu, epoch, batch(message, points.clone()), viewport)
                            .map_err(|e| format!("{e:?}"))?;
                        let b = reference
                            .accept(&mut cpu, epoch, batch(message, points), viewport)
                            .map_err(|e| format!("{e:?}"))?;
                        if a != b {
                            return Err("raw history admission differs".into());
                        }
                        admitted += a;
                        if let Some(job) = cpu.dispatch_next().map_err(|e| format!("{e:?}"))? {
                            if !matches!(
                                cpu.complete_job(job.ticket(), rasterize_cpu(&job))
                                    .map_err(|e| format!("{e:?}"))?,
                                Complete::Published(_)
                            ) {
                                return Err("CPU probe failed".into());
                            }
                        }
                        dispatch(&mut gpu, &worker)?;
                        next_batch = i + 1;
                        if i == 1 || i == 3 {
                            let work = gpu
                                .preview_work()
                                .map_err(|e| format!("{e:?}"))?
                                .ok_or("missing live raw prefix")?;
                            worker.dispatch_preview(work.clone())?;
                            if worker.dispatch_preview(work)
                                != Err(sutu_native_engine::EngineError::Busy)
                            {
                                return Err("preview slot not bounded".into());
                            }
                            // First preview is observed before Up. The next prefix is
                            // deliberately allowed to complete after Up and must be discarded.
                            if i == 1 {
                                break;
                            }
                        }
                    }
                    if gpu.snapshot().revision() != 0 || (next_batch == 6 && admitted != 8) {
                        return Err("GPU owner published early or lost raw samples".into());
                    }
                }
                Event::GpuWake => {
                    wakeups += 1;
                    if let Some(preview) = worker.poll_preview()? {
                        let frame = preview.result?;
                        if frame.key() != preview.key {
                            return Err("preview identity mismatch".into());
                        }
                        if previews == 0 {
                            if !gpu.admits_preview(preview.key)
                                || gpu.snapshot().revision() != 0
                                || gpu.state().undo != 0
                            {
                                return Err("held preview missed or mutated committed root".into());
                            }
                            unsafe {
                                PostMessageW(hwnd, PROBE_MESSAGE, WPARAM(0), LPARAM(0))?;
                            }
                        } else if gpu.admits_preview(preview.key) {
                            return Err("late preview after Up was accepted".into());
                        }
                        previews += 1;
                    } else {
                        let completion = worker.poll()?.ok_or("GPU wake without completion")?;
                        if !matches!(
                            gpu.complete_job(completion.ticket, completion.result)
                                .map_err(|e| format!("{e:?}"))?,
                            Complete::Published(_)
                        ) {
                            return Err("GPU completion not published".into());
                        }
                        dispatch(&mut gpu, &worker)?;
                    }
                    if gpu.snapshot().revision() == 2 && previews == 2 {
                        if wakeups != 4 {
                            return Err("wrong GPU wake count".into());
                        }
                        let actual = worker.readback_for_validation(gpu.snapshot())?;
                        let expected = cpu.snapshot().rgba8(520 * 260 * 4)?;
                        if actual != expected {
                            return Err("raw pointer GPU/CPU pixels differ".into());
                        }
                        println!("PASS hidden Win32 event-driven GPU wake: copied-history fixture admitted={admitted} wakeups={wakeups} previews={previews} held_preview_accepted=true late_preview_rejected=true exact_bytes={} synthetic_input=true physical_pen=false present=false",actual.len());
                        return Ok(());
                    }
                }
                Event::Fence(epoch) => {
                    owner
                        .fence_to(&mut gpu, epoch)
                        .map_err(|e| format!("{e:?}"))?;
                    reference
                        .fence_to(&mut cpu, epoch)
                        .map_err(|e| format!("{e:?}"))?;
                }
                Event::Pen { epoch, batch } => {
                    return Err(format!(
                        "unexpected real pen batch in message-only probe epoch {epoch}: {}",
                        batch.points.len()
                    )
                    .into())
                }
                Event::Fault { epoch, error } => {
                    return Err(format!("raw clock/capture fault {epoch} {error:?}").into())
                }
                Event::Timeout => return Err("hidden GPU wake watchdog expired".into()),
            }
        }
    }
}

pub fn run_hidden_gpu_wake_probe() -> Result<()> {
    let (tx, rx) = mpsc::sync_channel(16);
    let mut ctx = Context {
        capture: PointerHistory::on_window_thread(),
        tx,
        overflow: AtomicBool::new(false),
        epoch: Cell::new(0),
    };
    // SAFETY: register a private class owned by this process and leave it hidden;
    // context outlives its HWND, worker is dropped before HWND destruction.
    unsafe {
        let instance = GetModuleHandleW(None)?;
        let class = w!("SutuNativeHiddenGpuWakeProbe");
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
            w!("Sutu GPU wake probe"),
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
        let result = if SetTimer(hwnd, 1, 45_000, None) == 0 {
            Err("SetTimer failed".into())
        } else {
            events(hwnd, &ctx, rx)
        };
        let _ = KillTimer(hwnd, 1);
        let _ = DestroyWindow(hwnd);
        let _ = UnregisterClassW(class, instance);
        result
    }
}
