use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings, StrokeComposite},
    CanvasSize, Complete, Engine, Limits,
};
use sutu_native_host::{HostSession, PanelAction, PanelReply, PanelRequest, Viewport};
use sutu_native_protocol::RoundBrushEdit;

fn point(seq: u64, stroke: u64, phase: Phase, x: f32, pressure: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 3,
        device_id: "synthetic".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: 125.,
        pressure_0_1: pressure,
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
#[test]
fn panel_erase_switch_is_frozen_for_each_stroke_and_history_preserves_color() {
    use Phase::*;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            color: [231, 17, 83],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let lease = h.attach_panel().unwrap().panel_lease;
    let command = |request_id, action| PanelRequest {
        panel_lease: lease,
        request_id,
        document: 7,
        action,
    };
    h.input(0, point(1, 1, Down, 245., 1.), v).unwrap();
    let reply = h.panel(command(
        1,
        PanelAction::EditRoundBrush {
            expected_config_revision: 0,
            edit: RoundBrushEdit::TransparentErase { enabled: true },
        },
    ));
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert!(h.state().round_brush.unwrap().transparent_erase);
    h.input(0, point(2, 1, Move, 270., 1.), v).unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .composite(),
        StrokeComposite::Paint
    );
    assert_eq!(
        h.input(0, point(3, 1, Up, 270., 0.), v).unwrap(),
        Some(Complete::Published(1))
    );
    let painted = h.snapshot();
    let old = painted.pixel(255, 125).unwrap();
    assert_eq!(old, [231, 17, 83, 255]);
    assert!(painted.tile_count() >= 2);
    h.input(0, point(4, 2, Down, 245., 0.5), v).unwrap();
    h.input(0, point(5, 2, Move, 270., 0.5), v).unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .composite(),
        StrokeComposite::TransparentErase
    );
    let reply = h.panel(command(
        2,
        PanelAction::EditRoundBrush {
            expected_config_revision: 1,
            edit: RoundBrushEdit::TransparentErase { enabled: false },
        },
    ));
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert_eq!(
        h.input(0, point(6, 2, Up, 270., 0.), v).unwrap(),
        Some(Complete::Published(2))
    );
    let erased = h.snapshot();
    let px = erased.pixel(255, 125).unwrap();
    assert_eq!(&px[..3], &old[..3]);
    assert!(px[3] > 0 && px[3] < old[3]);
    assert_eq!(painted.pixel(255, 125).unwrap(), old);
    assert!(matches!(
        h.panel(command(
            3,
            PanelAction::Undo {
                expected_doc_revision: 2
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), old);
    assert!(matches!(
        h.panel(command(
            4,
            PanelAction::Redo {
                expected_doc_revision: 3
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), px);
    assert!(matches!(
        h.panel(command(
            5,
            PanelAction::EditRoundBrush {
                expected_config_revision: 2,
                edit: RoundBrushEdit::TransparentErase { enabled: true }
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(0, point(7, 3, Down, 245., 1.), v).unwrap();
    h.input(0, point(8, 3, Move, 270., 1.), v).unwrap();
    let generation = h.fence().unwrap();
    assert!(h.input(0, point(9, 3, Up, 270., 0.), v).unwrap().is_none());
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), px);
    assert_eq!(h.snapshot().revision(), 4);
    h.input(generation, point(1, 4, Down, 470., 1.), v).unwrap();
    h.input(generation, point(2, 4, Move, 490., 1.), v).unwrap();
    assert_eq!(
        h.input(generation, point(3, 4, Up, 490., 0.), v).unwrap(),
        Some(Complete::NoChange(4))
    );
    assert_eq!(h.snapshot().tile_count(), erased.tile_count());
}

#[test]
fn independent_eraser_preserves_brush_profile_and_rejects_stale_or_held_switch() {
    use sutu_native_host::{CanvasCommand, PanelError};
    use sutu_native_protocol::CanvasTool;
    use Phase::*;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 36.,
            color: [231, 17, 83],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let lease = h.attach_panel().unwrap().panel_lease;
    let cmd = |request_id, action| PanelRequest {
        panel_lease: lease,
        request_id,
        document: 7,
        action,
    };
    h.input(0, point(1, 1, Down, 245., 1.), v).unwrap();
    assert_eq!(
        h.local_command(CanvasCommand::Eraser),
        Err(PanelError::Busy)
    );
    h.input(0, point(2, 1, Move, 270., 1.), v).unwrap();
    h.input(0, point(3, 1, Up, 270., 0.), v).unwrap();
    let old = h.snapshot().pixel(255, 125).unwrap();
    assert_eq!(old, [231, 17, 83, 255]);
    h.local_command(CanvasCommand::Eraser).unwrap();
    let state = h.state();
    assert_eq!(state.tool, CanvasTool::Eraser);
    assert_eq!(state.brush_size, 20);
    assert!(state.round_brush.unwrap().transparent_erase);
    assert!(matches!(
        h.panel(cmd(
            1,
            PanelAction::SetTool {
                expected_config_revision: 0,
                tool: CanvasTool::Brush
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert!(matches!(
        h.panel(cmd(
            2,
            PanelAction::EditRoundBrush {
                expected_config_revision: 1,
                edit: RoundBrushEdit::TransparentErase { enabled: false }
            }
        )),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
    assert!(matches!(
        h.panel(cmd(
            3,
            PanelAction::SetBrushSize {
                expected_config_revision: 1,
                diameter: 14
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert!(matches!(
        h.panel(cmd(
            4,
            PanelAction::EditRoundBrush {
                expected_config_revision: 2,
                edit: RoundBrushEdit::Opacity { percent: 50 }
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(0, point(4, 2, Down, 245., 1.), v).unwrap();
    h.input(0, point(5, 2, Move, 270., 1.), v).unwrap();
    assert_eq!(h.local_command(CanvasCommand::Brush), Err(PanelError::Busy));
    h.input(0, point(6, 2, Up, 270., 0.), v).unwrap();
    let erased = h.snapshot().pixel(255, 125).unwrap();
    assert_eq!(&erased[..3], &old[..3]);
    assert!((1..255).contains(&erased[3]));
    h.local_command(CanvasCommand::Brush).unwrap();
    let state = h.state();
    assert_eq!(state.brush_size, 36);
    assert_eq!(state.round_brush.as_ref().unwrap().rgb, [231, 17, 83]);
    assert!(!state.round_brush.unwrap().transparent_erase);
    h.local_command(CanvasCommand::Rectangle).unwrap();
    h.local_command(CanvasCommand::Eraser).unwrap();
    assert_eq!(h.state().brush_size, 14);
    assert_eq!(h.state().round_brush.unwrap().opacity_percent, 50);
    h.local_command(CanvasCommand::Undo).unwrap();
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), old);
    h.local_command(CanvasCommand::Redo).unwrap();
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), erased);
    let mut reference = HostSession::new(
        Engine::new(8, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    assert_eq!(
        reference.local_command(CanvasCommand::Eraser),
        Err(PanelError::Rejected)
    );
    assert_eq!(reference.state().config_revision, 0);
}

#[cfg(all(windows, feature = "gpu-runtime"))]
#[test]
#[ignore = "requires a real GPU; synthetic tablet samples only"]
fn actual_independent_eraser_gpu_matches_cpu() {
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use sutu_native_gpu::{GpuTile, GpuWorker};
    use sutu_native_host::CanvasCommand;
    use Phase::*;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 36.,
            color: [231, 17, 83],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let size = CanvasSize::new(520, 260).unwrap();
    let mut gpu = HostSession::<GpuTile>::new_round(
        Engine::new_with_tiles(7, size, Limits::default()),
        Backend::WinTab,
        recipe.clone(),
    );
    let mut cpu = HostSession::new_round(
        Engine::new(7, size, Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let worker = GpuWorker::start().unwrap();
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    for stroke in 1..=2 {
        if stroke == 2 {
            gpu.local_command(CanvasCommand::Eraser).unwrap();
            cpu.local_command(CanvasCommand::Eraser).unwrap();
        }
        let seq = (stroke - 1) * 3;
        let pressure = if stroke == 1 { 1. } else { 0.5 };
        for e in [
            point(seq + 1, stroke, Down, 245., pressure),
            point(seq + 2, stroke, Move, 270., pressure),
            point(seq + 3, stroke, Up, 270., 0.),
        ] {
            gpu.admit_input(0, e.clone(), v).unwrap();
            cpu.input(0, e, v).unwrap();
        }
        worker
            .dispatch(gpu.dispatch_next().unwrap().unwrap())
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(outcome) = worker.poll().unwrap() {
                assert_eq!(
                    gpu.complete_job(outcome.ticket, outcome.result).unwrap(),
                    Complete::Published(stroke)
                );
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(1));
        }
    }
    let actual = worker.readback_for_validation(gpu.snapshot()).unwrap();
    let expected = cpu.snapshot().rgba8(520 * 260 * 4).unwrap();
    let max = actual
        .iter()
        .zip(&expected)
        .map(|(a, b)| a.abs_diff(*b))
        .max()
        .unwrap();
    assert_eq!(actual.len(), expected.len());
    assert!(max <= 2, "GPU vs CPU max byte difference {max}");
    let i = (125 * 520 + 255) * 4;
    assert!((1..255).contains(&actual[i + 3]));
    assert!((actual[i] as i32 - 231).abs() <= 1);
    gpu.local_command(CanvasCommand::Brush).unwrap();
    assert_eq!(gpu.state().brush_size, 36);
    gpu.local_command(CanvasCommand::Undo).unwrap();
    gpu.local_command(CanvasCommand::Redo).unwrap();
    assert_eq!(
        worker.readback_for_validation(gpu.snapshot()).unwrap(),
        actual
    );
    println!("PASS independent E/B GPU vs CPU {} bytes max difference {} alpha {} undo/redo exact; synthetic input, not physical Wacom or Present",actual.len(),max,actual[i+3]);
}
