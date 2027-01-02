//! Actual hidden canvas owner: G command, versioned ramp, preview and one
//! discrete edit through the same owner/GPU worker as the live application.
use super::{lifetime::run_hidden_with_pump, placement, Context, Event, Result};
use crate::windows_capture::{NativeBrushMode, NativeInputBackend, NativePaintMode};
use crate::{
    CanvasCommand, CanvasGeometry, HostSession, LiveCanvas, PanelAction, PanelReply, PanelRequest,
};
use std::sync::{atomic::Ordering, mpsc::Receiver};
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits, PreviewDomain};
use sutu_native_gpu::{GpuTile, GpuWorker};
use sutu_native_protocol::{
    GradientColorStop, GradientOpacityStop, GradientSettings, GradientShape, GradientSource,
};
use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};

fn sample(seq: u64, phase: Phase, xy: [f32; 2]) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: 1,
        pointer_id: 2,
        device_id: "synthetic".into(),
        source: Backend::WinTab,
        phase,
        x_px: xy[0],
        y_px: xy[1],
        pressure_0_1: if phase == Phase::Up { 0. } else { 1. },
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 0.,
        tilt_y_deg: 0.,
        rotation_deg: 0.,
        host_time_us: seq * 1000,
        device_time_us: None,
        driver_time_us: None,
        debug_coords: None,
    }
}
fn settings() -> GradientSettings {
    GradientSettings {
        shape: GradientShape::Radial,
        dither: true,
        colors: vec![
            GradientColorStop(0, 5000, GradientSource::Fixed, [240, 70, 30]),
            GradientColorStop(10000, 6000, GradientSource::Fixed, [15, 70, 230]),
        ],
        alphas: vec![
            GradientOpacityStop(0, 5000, 10000),
            GradientOpacityStop(10000, 5000, 2500),
        ],
        ..Default::default()
    }
}
pub fn run_hidden_gradient_owner_probe() -> Result<()> {
    run_hidden_with_pump(pump)
}
fn pump(hwnd: HWND, ctx: &Context, rx: &Receiver<Event>, worker: &mut GpuWorker) -> Result<()> {
    let size = CanvasSize::new(520, 260)?;
    let mut cpu = HostSession::new(Engine::new(7, size, Limits::default()), Backend::WinTab);
    let mut owner: Option<LiveCanvas> = None;
    let mut stage = 0;
    let mut msg = MSG::default();
    loop {
        if unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 <= 0 {
            return Err("gradient proof message pump stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            return Err("gradient proof event overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::GpuWake if owner.is_none() => {
                    if worker.poll_ready()?.is_none() {
                        continue;
                    }
                    let geom = CanvasGeometry::new(1, placement(hwnd, [0.; 2], 1.)?)
                        .map_err(|e| format!("{e:?}"))?;
                    let mut live = LiveCanvas::with_mode(
                        Engine::<GpuTile>::new_with_tiles(7, size, Limits::default()),
                        geom,
                        false,
                        NativePaintMode {
                            input: NativeInputBackend::WinTab,
                            brush: NativeBrushMode::Reference,
                        },
                    );
                    if live
                        .local_command(worker, CanvasCommand::Gradient)?
                        .is_some()
                    {
                        return Err("G command rejected".into());
                    }
                    cpu.local_command(CanvasCommand::Gradient)
                        .map_err(|e| format!("{e:?}"))?;
                    let request = |lease| PanelRequest {
                        document: 7,
                        panel_lease: lease,
                        request_id: 1,
                        action: PanelAction::SetGradient {
                            expected_config_revision: 1,
                            settings: settings(),
                        },
                    };
                    let lease = live.attach_panel()?.panel_lease;
                    let a = live.panel(worker, request(lease))?;
                    let lease = cpu
                        .attach_panel()
                        .map_err(|e| format!("{e:?}"))?
                        .panel_lease;
                    let b = cpu.panel(request(lease));
                    if !matches!(a, PanelReply::Accepted { .. })
                        || !matches!(b, PanelReply::Accepted { .. })
                    {
                        return Err("gradient settings rejected".into());
                    }
                    let origin = geom.placement().screen_origin;
                    let p = |x: f32, y: f32| [origin[0] + x, origin[1] + y];
                    let points = vec![
                        sample(1, Phase::Down, p(60., 60.)),
                        sample(2, Phase::Move, p(210., 130.)),
                    ];
                    live.fence(worker, ctx.epoch.get())?;
                    // CPU session follows the same V3 generation after the initial window fence.
                    while cpu.generation() < ctx.epoch.get() {
                        cpu.fence().map_err(|e| format!("{e:?}"))?;
                    }
                    live.accept_wintab(worker, ctx.epoch.get(), points.clone())?;
                    for v in points {
                        cpu.admit_input(cpu.generation(), v, geom.input_viewport())
                            .map_err(|e| format!("{e:?}"))?;
                    }
                    owner = Some(live);
                    stage = 1;
                }
                Event::GpuWake => {
                    let live = owner.as_mut().ok_or("gradient owner missing")?;
                    live.gpu_wake(worker)?;
                    if let Some(err) = live.edit_failure() {
                        return Err(err.to_string().into());
                    }
                    if let Some(frame) = live.submitted() {
                        if stage == 1
                            && frame
                                .preview
                                .is_some_and(|key| key.domain == PreviewDomain::Gradient)
                            && frame.preview == live.preview_key()
                        {
                            if live.state().doc_revision != 0 || live.state().undo != 0 {
                                return Err("preview mutated document".into());
                            }
                            let geom = live.geometry();
                            let o = geom.placement().screen_origin;
                            let up = sample(3, Phase::Up, [o[0] + 210., o[1] + 130.]);
                            live.accept_wintab(worker, ctx.epoch.get(), vec![up.clone()])?;
                            cpu.admit_input(cpu.generation(), up, geom.input_viewport())
                                .map_err(|e| format!("{e:?}"))?
                                .ok_or("CPU gradient Up missing")?;
                            let job = cpu
                                .dispatch_next()
                                .map_err(|e| format!("{e:?}"))?
                                .ok_or("CPU gradient job missing")?;
                            if cpu
                                .complete_job(job.ticket(), rasterize_cpu(&job))
                                .map_err(|e| format!("{e:?}"))?
                                != Complete::Published(1)
                            {
                                return Err("gradient CPU result failed".into());
                            }
                            stage = 2;
                        } else if stage == 2
                            && frame.revision == 1
                            && frame.preview.is_none()
                            && live.display_idle()
                        {
                            let actual = worker.readback_for_validation(live.snapshot())?;
                            let expected = cpu.snapshot().rgba8(520 * 260 * 4)?;
                            let max = actual
                                .iter()
                                .zip(&expected)
                                .map(|(a, b)| a.abs_diff(*b))
                                .max()
                                .unwrap_or(0);
                            if actual.len() != expected.len()
                                || max > 2
                                || live.state().undo != 1
                                || live.durability().committed != 1
                            {
                                return Err(format!(
                                    "gradient owner pixel or transaction mismatch {max}"
                                )
                                .into());
                            }
                            println!("PASS hidden LiveCanvas native G: frozen ramp, nonauthoritative Gradient preview, one Up commit rev1, {} RGBA8 bytes max delta {max}; synthetic V3 only, no real tablet/present",actual.len());
                            return Ok(());
                        }
                    }
                }
                Event::Fence(epoch) => {
                    if let Some(live) = owner.as_mut() {
                        live.fence(worker, epoch)?;
                        cpu.fence().map_err(|e| format!("{e:?}"))?;
                    }
                }
                Event::Timeout => {
                    return Err(format!("gradient owner watchdog stage {stage}").into())
                }
                Event::Pen { .. } | Event::Fault { .. } | Event::Probe => {
                    return Err("unexpected gradient probe event".into())
                }
            }
        }
    }
}
