use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::{HostSession, Viewport};

fn pt(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 2,
        device_id: "synthetic".into(),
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

use sutu_native_protocol::{
    CanvasTool, GradientColorStop, GradientOpacityStop, GradientSettings, GradientSource,
    PanelAction, PanelError, PanelReply, PanelRequest,
};
fn viewport() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}
fn select(h: &mut HostSession) -> u64 {
    let lease = h.attach_panel().unwrap().panel_lease;
    assert!(matches!(
        h.panel(PanelRequest {
            panel_lease: lease,
            document: 9,
            request_id: 1,
            action: PanelAction::SetTool {
                expected_config_revision: 0,
                tool: CanvasTool::Gradient
            }
        }),
        PanelReply::Accepted { .. }
    ));
    lease
}
#[test]
fn gradient_gesture_frozen_preview_single_commit_and_cancel() {
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(128, 128).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let lease = select(&mut h);
    let mut s = GradientSettings {
        colors: [
            GradientColorStop(0, 5000, GradientSource::Fixed, [220, 20, 10]),
            GradientColorStop(10000, 5000, GradientSource::Fixed, [10, 20, 200]),
        ]
        .into(),
        ..Default::default()
    };
    let request = |id, config, settings| PanelRequest {
        panel_lease: lease,
        document: 9,
        request_id: id,
        action: PanelAction::SetGradient {
            expected_config_revision: config,
            settings,
        },
    };
    assert!(matches!(
        h.panel(request(2, 1, s.clone())),
        PanelReply::Accepted { .. }
    ));
    let v = viewport();
    h.admit_input(0, pt(1, 1, Down, 10., 10.), v).unwrap();
    assert!(h.preview_key().is_none());
    h.set_gradient_snap(true);
    h.admit_input(0, pt(2, 1, Move, 40., 23.), v).unwrap();
    let key = h.preview_key().unwrap();
    assert_eq!(key.domain, PreviewDomain::Gradient);
    let work = h.preview_work().unwrap().unwrap();
    let fill = work.gradient().unwrap();
    let dx = fill.end[0] - fill.start[0];
    let dy = fill.end[1] - fill.start[1];
    assert!((dx - dy).abs() < 0.00001);
    assert_eq!(h.state().doc_revision, 0);
    s.reverse = true;
    assert!(matches!(
        h.panel(request(3, 2, s)),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    let frozen = fill.clone();
    let request = h
        .admit_input(0, pt(3, 1, Up, 40., 23.), v)
        .unwrap()
        .unwrap();
    assert!(!h.admits_preview(key));
    assert!(h.preview_work().unwrap().is_none());
    let job = h.dispatch_next().unwrap().unwrap();
    assert!(request > 0);
    assert_eq!(
        job.edit(),
        &RasterEdit::Gradient(std::sync::Arc::new(frozen))
    );
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_eq!(h.state().undo, 1);
    let pixels = h.snapshot().rgba8(128 * 128 * 4).unwrap();
    h.admit_input(0, pt(4, 2, Down, 20., 20.), v).unwrap();
    h.admit_input(0, pt(5, 2, Move, 80., 80.), v).unwrap();
    assert!(h.preview_key().is_some());
    h.fence().unwrap();
    assert!(h.preview_key().is_none());
    assert_eq!(h.snapshot().rgba8(128 * 128 * 4).unwrap(), pixels);
    let g = h.generation();
    h.admit_input(g, pt(1, 3, Down, 5., 5.), v).unwrap();
    assert!(h.admit_input(g, pt(2, 3, Up, 5., 5.), v).unwrap().is_none());
    assert_eq!(h.state().undo, 1);
}
#[test]
fn gradient_budget_rejects_without_raster_history() {
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(8192, 8192).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    select(&mut h);
    let v = viewport();
    h.admit_input(0, pt(1, 1, Down, 10., 10.), v).unwrap();
    h.admit_input(0, pt(2, 1, Move, 40., 40.), v).unwrap();
    assert!(h.preview_work().is_err());
    assert!(h
        .admit_input(0, pt(3, 1, Up, 40., 40.), v)
        .unwrap()
        .is_none());
    assert!(h.state().gradient.unwrap().budget_rejected);
    assert_eq!(h.state().undo, 0);
    assert_eq!(h.state().doc_revision, 0);
}
#[test]
fn maximal_gradient_and_eight_layer_rows_fit_existing_panel_frame() {
    let recipe = sutu_native_engine::brush::BrushRecipe::round_v1(
        sutu_native_engine::brush::RoundBrushSettings::default(),
        sutu_native_engine::brush::PressureLut::linear(),
    )
    .unwrap();
    let mut h = HostSession::new_round(
        Engine::new(9, CanvasSize::new(128, 128).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    select(&mut h);
    let mut state = h.state();
    let s = &mut state.gradient.as_mut().unwrap().settings;
    s.colors = vec![GradientColorStop(10000, 9500, GradientSource::Foreground, [255; 3]); 32];
    s.alphas = vec![GradientOpacityStop(10000, 9500, 10000); 32];
    state.layer_rows = std::sync::Arc::new(
        (0..8)
            .map(|_| sutu_native_protocol::PanelLayer {
                blend: sutu_native_protocol::PanelBlendMode::Luminosity,
                id: u64::MAX,
                display_name: "\\\"".repeat(30),
                opacity: 255,
                visible: true,
                locked: false,
            })
            .collect(),
    );
    state.layer_count = 256;
    state.layer_page_start = 248;
    state.undo = 32;
    state.redo = 32;
    state.brush_size = state.max_brush_size;
    state.eyedropper_sample_size = 101;
    assert!(state.round_brush.is_none());
    assert!(state.gradient.as_ref().unwrap().round_available);
    state.document = u64::MAX;
    state.panel_lease = u64::MAX;
    state.doc_revision = u64::MAX;
    state.config_revision = u64::MAX;
    state.layer_view_revision = u64::MAX;
    state.pixel_selection_revision = u64::MAX;
    state.active_layer = u64::MAX;

    // The new cold-selection state must not exhaust the existing 4KiB wire
    // cap even with a maximal gradient, escaped layer names and active mask.
    for (pending, error) in [
        (false, None),
        (true, None),
        (false, Some(PanelError::RevisionConflict)),
    ] {
        let mut state = state.clone();
        state.has_pixel_selection = true;
        state.can_delete_selection = true;
        state.selection_feather_pending = pending;
        state.selection_feather_error = error;
        state.drawing = pending;
        let update = sutu_native_protocol::PanelUpdate::Reply {
            request_id: u64::MAX,
            reply: PanelReply::Rejected {
                error: PanelError::RevisionConflict,
                state,
            },
        };
        let wire = serde_json::to_vec(&update).unwrap();
        let len = wire.len();
        assert_eq!(
            serde_json::from_slice::<sutu_native_protocol::PanelUpdate>(&wire).unwrap(),
            update
        );
        println!(
            "maximal gradient+selection status: {len} bytes pending={pending} error={error:?}"
        );
        let mut bytes = vec![];
        let result = sutu_native_protocol::write_frame(&mut bytes, &update);
        assert!(result.is_ok(),"maximal gradient frame did not fit: {result:?} len={len} pending={pending} error={error:?}");
    }
}
