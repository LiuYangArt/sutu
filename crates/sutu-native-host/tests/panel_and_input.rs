use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::*;

fn host() -> HostSession {
    HostSession::new(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    )
}

fn viewport() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}

fn event(seq: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: 1,
        pointer_id: 3,
        device_id: "fixture".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: y,
        pressure_0_1: if phase == Phase::Up { 0. } else { 1. },
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 25.,
        tilt_y_deg: -10.,
        rotation_deg: 0.,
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

#[test]
fn panel_replacement_preserves_live_stroke_and_undo_redo() {
    let mut h = host();
    let first = h.attach_panel().unwrap();
    h.input(0, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    h.input(0, event(2, Phase::Move, 260., 125.), viewport())
        .unwrap();
    // The panel may exit while this stroke is in flight. A restarted panel
    // receives the same host state, not a new document or fresh history.
    let second = h.attach_panel().unwrap();
    assert_ne!(first.panel_lease, second.panel_lease);
    assert!(second.drawing);
    assert!(matches!(
        h.panel(req(first.panel_lease, 1, PanelAction::Inspect)),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
    assert!(matches!(
        h.panel(req(
            second.panel_lease,
            1,
            PanelAction::Undo {
                expected_doc_revision: 0
            }
        )),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    assert_eq!(
        h.input(0, event(3, Phase::Up, 262., 125.), viewport())
            .unwrap(),
        Some(Complete::Published(1))
    );
    let picture = h.snapshot().rgba8(520 * 260 * 4).unwrap();
    assert_ne!(h.snapshot().pixel(260, 125).unwrap(), [0; 4]);
    let cmd = req(
        second.panel_lease,
        2,
        PanelAction::Undo {
            expected_doc_revision: 1,
        },
    );
    let reply = h.panel(cmd.clone());
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert_eq!(h.panel(cmd), reply);
    assert_eq!(h.snapshot().pixel(260, 125).unwrap(), [0; 4]);
    let third = h.attach_panel().unwrap();
    assert_eq!(third.redo, 1);
    assert!(matches!(
        h.panel(req(
            third.panel_lease,
            1,
            PanelAction::Redo {
                expected_doc_revision: 2
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().rgba8(520 * 260 * 4).unwrap(), picture);
}

#[test]
fn missing_packet_cancels_instead_of_connecting_a_chord() {
    let mut h = host();
    h.input(0, event(10, Phase::Down, 20., 20.), viewport())
        .unwrap();
    assert_eq!(
        h.input(0, event(12, Phase::Move, 40., 90.), viewport()),
        Err(HostError::Input(IngressError::SequenceGap))
    );
    assert_eq!(
        h.input(0, event(13, Phase::Up, 40., 90.), viewport()),
        Err(HostError::Input(IngressError::ResetRequired))
    );
    assert_eq!(h.snapshot().revision(), 0);
    assert_eq!(h.snapshot().tile_count(), 0);
    let gen = h.fence().unwrap();
    assert_eq!(
        h.input(0, event(14, Phase::Down, 20., 20.), viewport())
            .unwrap(),
        None
    );
    h.input(gen, event(1, Phase::Down, 20., 20.), viewport())
        .unwrap();
    assert_eq!(
        h.input(gen, event(2, Phase::Up, 20., 20.), viewport())
            .unwrap(),
        Some(Complete::Published(1))
    );
}

#[test]
fn rejects_viewport_change_and_other_backend_without_publishing_mixed_stroke() {
    let mut h = host();
    let mut other = event(1, Phase::Down, 100., 100.);
    other.source = Backend::PointerEvent;
    assert_eq!(h.input(0, other, viewport()).unwrap(), None);
    h.input(0, event(1, Phase::Down, 100., 100.), viewport())
        .unwrap();
    let changed = Viewport {
        revision: 2,
        ..viewport()
    };
    assert_eq!(
        h.input(0, event(2, Phase::Move, 120., 120.), changed),
        Err(HostError::Input(IngressError::ChangedViewport))
    );
    assert_eq!(h.snapshot().revision(), 0);
}

#[test]
fn brush_config_is_frozen_for_active_stroke_and_protocol_is_bounded() {
    let mut h = host();
    let panel = h.attach_panel().unwrap();
    h.input(0, event(1, Phase::Down, 100., 50.), viewport())
        .unwrap();
    assert!(matches!(
        h.panel(req(
            panel.panel_lease,
            1,
            PanelAction::SetBrushSize {
                expected_config_revision: 0,
                diameter: 40
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(0, event(2, Phase::Move, 110., 50.), viewport())
        .unwrap();
    h.input(0, event(3, Phase::Up, 110., 50.), viewport())
        .unwrap();
    assert_eq!(h.snapshot().pixel(110, 64).unwrap(), [0; 4]); // old 16 px diameter
    assert_eq!(h.state().brush_size, 40);
    let request = req(panel.panel_lease, 2, PanelAction::Inspect);
    let bytes = serde_json::to_vec(&request).unwrap();
    assert_eq!(parse_panel_request(&bytes).unwrap(), request);
    assert_eq!(
        parse_panel_request(&vec![b' '; 4097]),
        Err(PanelError::FrameTooLarge)
    );
}

#[test]
fn asynchronous_owner_keeps_admitting_input_and_rejects_duplicate_completions() {
    let mut h = host();
    let first = h.attach_panel().unwrap();
    assert_eq!(
        h.admit_input(0, event(1, Phase::Down, 250., 125.), viewport())
            .unwrap(),
        None
    );
    assert!(h
        .admit_input(0, event(2, Phase::Up, 260., 125.), viewport())
        .unwrap()
        .is_some());
    let a = h.dispatch_next().unwrap().unwrap();
    let mut down = event(3, Phase::Down, 252., 130.);
    down.stroke_id = 2;
    let mut up = event(4, Phase::Up, 260., 130.);
    up.stroke_id = 2;
    h.admit_input(0, down, viewport()).unwrap();
    h.admit_input(0, up, viewport()).unwrap();
    assert!(h.dispatch_next().unwrap().is_none());
    assert_eq!(h.snapshot().revision(), 0);
    let panel = h.attach_panel().unwrap();
    assert_ne!(panel.panel_lease, first.panel_lease);
    assert!(panel.drawing);
    assert_eq!(
        h.complete_job(a.ticket(), rasterize_cpu(&a)).unwrap(),
        Complete::Published(1)
    );
    let b = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(a.ticket(), rasterize_cpu(&a)).unwrap(),
        Complete::Stale
    );
    assert!(h.dispatch_next().unwrap().is_none());
    assert_eq!(
        h.complete_job(b.ticket(), rasterize_cpu(&b)).unwrap(),
        Complete::Published(2)
    );
    assert!(!h.state().drawing);
    assert_eq!(h.state().undo, 2);
}

#[test]
fn drawing_prefix_is_read_only_frozen_and_retired_on_fence() {
    let mut h = host();
    let panel = h.attach_panel().unwrap();
    h.admit_input(0, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    let prefix = h.preview_work().unwrap().unwrap();
    assert_eq!(prefix.stroke().points.len(), 1);
    assert_eq!(prefix.stroke().diameter, 16);
    assert!(h.admits_preview(prefix.key()));
    assert_eq!(h.state().doc_revision, 0);
    assert_eq!(h.state().undo, 0);
    h.panel(req(
        panel.panel_lease,
        1,
        PanelAction::SetBrushSize {
            expected_config_revision: 0,
            diameter: 64,
        },
    ));
    h.admit_input(0, event(2, Phase::Move, 260., 125.), viewport())
        .unwrap();
    let next = h.preview_work().unwrap().unwrap();
    assert_eq!(next.stroke().diameter, 16);
    assert_eq!(next.stroke().points.len(), 2);
    assert!(!h.admits_preview(prefix.key()));
    assert!(h.admits_preview(next.key()));
    assert_eq!(h.state().undo, 0);
    h.fence().unwrap();
    assert!(!h.admits_preview(next.key()));
    assert!(h.preview_work().unwrap().is_none());
    assert_eq!(h.state().doc_revision, 0);
    h.admit_input(1, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    let fresh = h.preview_work().unwrap().unwrap();
    assert_ne!(fresh.key(), prefix.key());
    assert_eq!(fresh.stroke().diameter, 64);
    h.admit_input(1, event(2, Phase::Up, 250., 125.), viewport())
        .unwrap();
    assert!(!h.admits_preview(fresh.key()));
    assert!(h.preview_work().unwrap().is_none());
    assert_eq!(h.state().undo, 0);
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_eq!(h.state().undo, 1);
}

#[test]
fn prefix_based_on_older_published_root_is_retired() {
    let mut h = host();
    h.admit_input(0, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    h.admit_input(0, event(2, Phase::Up, 250., 125.), viewport())
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    let mut down = event(3, Phase::Down, 250., 125.);
    down.stroke_id = 2;
    h.admit_input(0, down, viewport()).unwrap();
    let prefix = h.preview_work().unwrap().unwrap();
    assert_eq!(prefix.key().revision, 0);
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert!(!h.admits_preview(prefix.key()));
    let rebased = h.preview_work().unwrap().unwrap();
    assert_eq!(rebased.key().revision, 1);
    assert_eq!(prefix.stroke(), rebased.stroke());
    assert!(h.admits_preview(rebased.key()));
    assert_eq!(h.state().undo, 1);
}
