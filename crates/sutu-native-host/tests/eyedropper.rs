use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings},
    CanvasSize, Engine, Limits,
};
use sutu_native_host::{
    CanvasCommand, HostSession, PanelAction, PanelError, PanelReply, PanelRequest, Viewport,
};
use sutu_native_protocol::CanvasTool;

fn event(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 4,
        device_id: "pick-fixture".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: y,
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
fn viewport() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}
#[test]
fn eyedropper_keeps_latest_point_and_quick_release_but_not_stale_results() {
    use Phase::*;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            color: [8, 9, 10],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let mut h = HostSession::new_round(
        Engine::new(8, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let lease = h.attach_panel().unwrap().panel_lease;
    let req = |id, config, size| PanelRequest {
        panel_lease: lease,
        request_id: id,
        document: 8,
        action: PanelAction::SetEyedropperSize {
            expected_config_revision: config,
            sample_size: size,
        },
    };
    h.local_command(CanvasCommand::Eraser).unwrap();
    h.local_command(CanvasCommand::Eyedropper).unwrap();
    assert_eq!(h.state().tool, CanvasTool::Eyedropper);
    assert_eq!(h.state().round_brush.unwrap().rgb, [8, 9, 10]);
    assert!(matches!(
        h.panel(req(1, 0, 5)),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert!(matches!(
        h.panel(req(2, 2, 2)),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
    assert!(matches!(h.panel(req(3, 2, 5)), PanelReply::Accepted { .. }));
    assert_eq!(h.state().eyedropper_sample_size, 5);
    let v = viewport();
    assert!(h
        .admit_input(0, event(1, 1, Down, 30., 40.), v)
        .unwrap()
        .is_none());
    let first = h.queued_pick().unwrap();
    assert_eq!(first.point, Some([30, 40]));
    h.handled_pick(first);
    assert!(matches!(
        h.panel(req(4, 3, 11)),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    h.admit_input(0, event(2, 1, Move, 50., 60.), v).unwrap();
    let latest = h.queued_pick().unwrap();
    assert!(!h.commit_pick(first, [255, 0, 0]).unwrap());
    assert_eq!(latest.point, Some([50, 60]));
    h.handled_pick(latest);
    h.admit_input(0, event(3, 1, Up, 50., 60.), v).unwrap();
    assert!(!h.capture_held());
    assert!(h.queued_pick().is_none());
    assert!(h.commit_pick(latest, [20, 80, 200]).unwrap());
    assert_eq!(h.state().round_brush.unwrap().rgb, [20, 80, 200]);
    assert_eq!(h.snapshot().revision(), 0);
    assert_eq!(h.state().undo, 0);
    // Another full tap may be queued before its completion.
    h.admit_input(0, event(4, 2, Down, 12., 20.), v).unwrap();
    h.admit_input(0, event(5, 2, Up, 12., 20.), v).unwrap();
    let old = h.queued_pick().unwrap();
    h.local_command(CanvasCommand::Brush).unwrap();
    assert!(!h.commit_pick(old, [255, 255, 0]).unwrap());
    assert_eq!(h.state().round_brush.unwrap().rgb, [20, 80, 200]);
    h.local_command(CanvasCommand::Eraser).unwrap();
    assert_eq!(h.state().round_brush.unwrap().rgb, [0, 0, 0]);
    h.local_command(CanvasCommand::Eyedropper).unwrap();
    // Focus/capture fence retires pending sample; hidden/locked active layer
    // does not change the committed visible-layer sampling authority.
    h.admit_input(0, event(6, 3, Down, 12., 20.), v).unwrap();
    let old = h.queued_pick().unwrap();
    let generation = h.fence().unwrap();
    assert!(!h.commit_pick(old, [255, 0, 0]).unwrap());
    h.admit_input(generation, event(1, 4, Down, 12., 20.), v)
        .unwrap();
    let old = h.queued_pick().unwrap();
    h.admit_input(generation, event(2, 4, Move, -1., 20.), v)
        .unwrap();
    assert_eq!(h.queued_pick().unwrap().point, None);
    assert!(!h.commit_pick(old, [255, 0, 0]).unwrap());
    h.admit_input(generation, event(3, 4, Up, -1., 20.), v)
        .unwrap();
    assert_eq!(h.snapshot().revision(), 0);
    let state = h.state();
    assert!(matches!(
        h.panel(PanelRequest {
            panel_lease: lease,
            request_id: 5,
            document: 8,
            action: PanelAction::LayerEdit {
                expected_doc_revision: state.doc_revision,
                expected_layer_view_revision: state.layer_view_revision,
                layer: state.active_layer,
                edit: sutu_native_protocol::PanelLayerEdit::Locked { value: true }
            }
        }),
        PanelReply::Accepted { .. }
    ));
    assert!(!h.state().layer_editable);
    h.admit_input(generation, event(4, 5, Down, 2., 3.), v)
        .unwrap();
    h.admit_input(generation, event(5, 5, Up, 2., 3.), v)
        .unwrap();
    let pick = h.queued_pick().unwrap();
    h.handled_pick(pick);
    let revision = h.snapshot().revision();
    assert!(h.commit_pick(pick, [50, 60, 70]).unwrap());
    assert_eq!(h.snapshot().revision(), revision);
    assert_eq!(h.state().round_brush.unwrap().rgb, [50, 60, 70]);
    // A fault fences the result even when this pure host has no platform owner.
    h.admit_input(generation, event(6, 6, Down, 2., 3.), v)
        .unwrap();
    let faulted = h.queued_pick().unwrap();
    h.handled_pick(faulted);
    assert!(h
        .admit_input(generation, event(8, 6, Up, 2., 3.), v)
        .is_err());
    assert!(!h.commit_pick(faulted, [255, 0, 0]).unwrap());
    let mut reference = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    assert_eq!(
        reference.local_command(CanvasCommand::Eyedropper),
        Err(PanelError::Rejected)
    );
}
