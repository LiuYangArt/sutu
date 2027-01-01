use std::{
    thread,
    time::{Duration, Instant},
};
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits};
use sutu_native_gpu::{GpuTile, GpuWorker};
use sutu_native_host::{HostSession, PanelAction, PanelError, PanelReply, PanelRequest, Viewport};

fn event(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 3,
        device_id: "gpu-host-fixture".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: y,
        pressure_0_1: if phase == Phase::Up { 0.0 } else { 1.0 },
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 10.0,
        tilt_y_deg: -5.0,
        rotation_deg: 0.0,
        host_time_us: seq * 1000,
        device_time_us: None,
        driver_time_us: None,
        debug_coords: None,
    }
}
fn req(lease: u64, id: u64, action: PanelAction) -> PanelRequest {
    PanelRequest {
        panel_lease: lease,
        request_id: id,
        document: 7,
        action,
    }
}
fn require(check: bool, message: &str) -> Result<(), Box<dyn std::error::Error>> {
    if check {
        Ok(())
    } else {
        Err(message.to_string().into())
    }
}
fn pump(
    host: &mut HostSession<GpuTile>,
    worker: &GpuWorker,
    want: u64,
) -> Result<(), Box<dyn std::error::Error>> {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let completion = match worker.poll() {
            Ok(completion) => completion,
            Err(error) => {
                host.device_lost().map_err(|e| format!("{e:?}"))?;
                return Err(error.into());
            }
        };
        if let Some(outcome) = completion {
            require(
                matches!(
                    host.complete_job(outcome.ticket, outcome.result)
                        .map_err(|e| format!("{e:?}"))?,
                    Complete::Published(_)
                ),
                "GPU worker document publication failed",
            )?;
        }
        if host.snapshot().revision() == want {
            return Ok(());
        }
        if let Some(job) = host.dispatch_next().map_err(|e| format!("{e:?}"))? {
            let ticket = job.ticket();
            if let Err(error) = worker.dispatch(job) {
                host.complete_job(ticket, Err(error))
                    .map_err(|e| format!("{e:?}"))?;
                return Err(error.into());
            }
        }
        if Instant::now() >= deadline {
            return Err("GPU worker completion timed out".into());
        }
        thread::sleep(Duration::from_millis(1)); // Probe harness only; real message pump will be event-driven.
    }
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let worker = GpuWorker::start()?;
    let size = CanvasSize::new(520, 260)?;
    let view = Viewport {
        revision: 1,
        physical_origin_x: 0.0,
        physical_origin_y: 0.0,
        physical_per_document_pixel: 1.0,
    };
    let mut host = HostSession::<GpuTile>::new(
        Engine::new_with_tiles(7, size, Limits::default()),
        Backend::WinTab,
    );
    let mut cpu = HostSession::new(Engine::new(7, size, Limits::default()), Backend::WinTab);
    let first = host.attach_panel().map_err(|e| format!("{e:?}"))?;
    let events = [
        event(1, 1, Phase::Down, 244., 125.),
        event(2, 1, Phase::Move, 259., 125.),
        event(3, 1, Phase::Up, 266., 125.),
        event(4, 2, Phase::Down, 250., 250.),
        event(5, 2, Phase::Move, 263., 258.),
        event(6, 2, Phase::Up, 268., 258.),
    ];
    for (i, e) in events.into_iter().enumerate() {
        host.admit_input(0, e.clone(), view)
            .map_err(|e| format!("{e:?}"))?;
        cpu.input(0, e, view).map_err(|e| format!("{e:?}"))?;
        if i == 2 {
            let job = host
                .dispatch_next()
                .map_err(|e| format!("{e:?}"))?
                .ok_or("first GPU stroke not dispatched")?;
            worker.dispatch(job)?;
        }
    }
    require(
        host.snapshot().revision() == 0
            && host
                .dispatch_next()
                .map_err(|e| format!("{e:?}"))?
                .is_none(),
        "input admission waited for or published a GPU result",
    )?;
    let replacement = host.attach_panel().map_err(|e| format!("{e:?}"))?;
    require(
        replacement.drawing && replacement.panel_lease != first.panel_lease,
        "panel replacement lost pending work",
    )?;
    require(
        matches!(
            host.panel(req(first.panel_lease, 1, PanelAction::Inspect)),
            PanelReply::Rejected {
                error: PanelError::StalePanel,
                ..
            }
        ),
        "old panel survived lease",
    )?;
    require(
        matches!(
            host.panel(req(
                replacement.panel_lease,
                2,
                PanelAction::Undo {
                    expected_doc_revision: 0
                }
            )),
            PanelReply::Rejected {
                error: PanelError::Busy,
                ..
            }
        ),
        "undo bypassed in-flight job",
    )?;
    pump(&mut host, &worker, 2)?;
    let expected = cpu.snapshot().rgba8(520 * 260 * 4)?;
    let actual = worker.readback_for_validation(host.snapshot())?;
    require(actual == expected, "GPU V3 route pixels differ from CPU")?;
    require(
        matches!(
            host.panel(req(
                replacement.panel_lease,
                3,
                PanelAction::Undo {
                    expected_doc_revision: 2
                }
            )),
            PanelReply::Accepted { .. }
        ),
        "GPU undo rejected",
    )?;
    require(
        matches!(
            host.panel(req(
                replacement.panel_lease,
                4,
                PanelAction::Redo {
                    expected_doc_revision: 3
                }
            )),
            PanelReply::Accepted { .. }
        ),
        "GPU redo rejected",
    )?;
    require(
        worker.readback_for_validation(host.snapshot())? == actual,
        "GPU redo pixel mismatch",
    )?;
    println!("PASS asynchronous V3 host GPU worker: two strokes, panel lease replacement, exact {} bytes, undo/redo; synthetic_input=true physical_pen=false present=false",actual.len());
    Ok(())
}
