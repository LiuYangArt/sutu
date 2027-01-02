//! Move gestures use the real native owner and existing immutable transform
//! transaction; repeated selected drags are never individually composited.
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::{CanvasCommand as Cmd, HostSession, Viewport};
use sutu_native_protocol::{CanvasTool, PanelAction, PanelError, PanelReply, PanelRequest};
fn view() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}
fn pt(seq: u64, stroke: u64, phase: Phase, p: [f32; 2]) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 1,
        device_id: "move-fixture".into(),
        source: Backend::WinTab,
        phase,
        x_px: p[0],
        y_px: p[1],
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
fn admit<T: TileData>(
    h: &mut HostSession<T>,
    seq: u64,
    stroke: u64,
    phase: Phase,
    p: [f32; 2],
) -> Option<RequestId> {
    h.admit_input(h.generation(), pt(seq, stroke, phase, p), view())
        .unwrap()
}
fn drag<T: TileData>(
    h: &mut HostSession<T>,
    seq: u64,
    stroke: u64,
    a: [f32; 2],
    b: [f32; 2],
) -> Option<RequestId> {
    assert!(admit(h, seq, stroke, Phase::Down, a).is_none());
    assert!(admit(h, seq + 1, stroke, Phase::Move, b).is_none());
    admit(h, seq + 2, stroke, Phase::Up, b)
}
fn cpu_root() -> Snapshot {
    let size = CanvasSize::new(520, 260).unwrap();
    let mut rgba = vec![0u8; 520 * 260 * 4];
    for (x, y, color) in [
        (250, 100, [210, 40, 30, 255]),
        (256, 100, [10, 70, 250, 255]),
        (265, 102, [20, 190, 70, 128]),
        (480, 200, [255, 10, 40, 255]),
    ] {
        let i = (y * 520 + x) * 4;
        rgba[i..i + 4].copy_from_slice(&color);
    }
    Snapshot::from_rgba8(7, size, &rgba, 16).unwrap()
}
fn host() -> HostSession {
    HostSession::new(
        Engine::from_recovered_root(cpu_root(), Limits::default()).unwrap(),
        Backend::WinTab,
    )
}
fn commit(h: &mut HostSession) -> Complete {
    let job = h.dispatch_next().unwrap().expect("expected admitted move");
    h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap()
}
fn select_mask(h: &mut HostSession) -> PixelSelection {
    let root = h.snapshot();
    let s = PixelSelection::Rect(PixelRect::new([248, 98], [269, 106]).unwrap())
        .feathered(root.size(), 4, || false)
        .unwrap();
    h.set_pixel_selection(root.revision(), s.clone()).unwrap();
    s
}
fn direct_translation(root: Snapshot, dx: i32, dy: i32) -> Snapshot {
    use sutu_native_engine::transform::{rect_quad, translate, TransformEdit};
    let source = root.pixel_selection().shape.bounds(root.size()).unwrap();
    let edit = TransformEdit::new(
        source,
        translate(rect_quad(source), [f64::from(dx), f64::from(dy)]),
    )
    .unwrap()
    .with_cell_centers();
    let revision = root.revision();
    let mut engine = Engine::from_recovered_root(root, Limits::default()).unwrap();
    engine
        .submit_local(
            1,
            revision,
            RasterEdit::Transform(std::sync::Arc::new(edit)),
        )
        .unwrap();
    let job = engine.next_job().unwrap().unwrap();
    assert!(matches!(
        engine.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(_)
    ));
    engine.snapshot()
}
#[test]
fn layer_move_v_threshold_rounding_one_undo_without_panel() {
    let mut h = host();
    h.local_command(Cmd::Move).unwrap();
    assert_eq!(h.state().tool, CanvasTool::Move);
    assert!(drag(&mut h, 1, 1, [100., 100.], [101., 100.]).is_none());
    assert!(h.state().transform.is_none());
    assert_eq!(h.state().doc_revision, 0);
    assert!(admit(&mut h, 4, 2, Phase::Down, [100., 100.]).is_none());
    assert!(admit(&mut h, 5, 2, Phase::Up, [120., 130.]).is_none());
    assert_eq!(h.state().doc_revision, 0);
    assert!(admit(&mut h, 6, 3, Phase::Down, [100., 100.]).is_none());
    assert!(admit(&mut h, 7, 3, Phase::Move, [97.5, 103.5]).is_none());
    let state = h.state().transform.unwrap();
    assert!(state.move_only && state.dragging);
    assert_eq!((state.settings.dx, state.settings.dy), (-2, 4));
    assert_eq!(h.snapshot().pixel(250, 100), Ok([210, 40, 30, 255]));
    assert_eq!(h.state().undo, 0);
    assert!(admit(&mut h, 8, 3, Phase::Up, [97.5, 103.5]).is_some());
    assert!(h.state().transform.is_none());
    assert_eq!(commit(&mut h), Complete::Published(1));
    assert_eq!(h.snapshot().pixel(248, 104), Ok([210, 40, 30, 255]));
    assert_eq!(h.snapshot().pixel(254, 104), Ok([10, 70, 250, 255]));
    assert_eq!(h.snapshot().pixel(250, 100), Ok([0; 4]));
    assert_eq!(h.state().undo, 1);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        cpu_root().rgba8(540800).unwrap()
    );
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel(248, 104), Ok([210, 40, 30, 255]));
}
#[test]
fn floating_soft_selection_repeated_move_fence_and_ctrl_t_one_frozen_source() {
    let mut h = host();
    h.attach_panel().unwrap();
    select_mask(&mut h);
    let original = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(drag(&mut h, 1, 1, [100., 100.], [110., 102.]).is_none());
    assert_eq!(h.snapshot().revision(), 1);
    let t = h.state().transform.unwrap();
    assert!(t.move_only && !t.dragging);
    assert_eq!((t.settings.dx, t.settings.dy), (10, 2));
    assert!(drag(&mut h, 4, 2, [500., 230.], [496.5, 235.]).is_none());
    let t = h.state().transform.unwrap();
    assert_eq!((t.settings.dx, t.settings.dy), (7, 7));
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        original.rgba8(540800).unwrap()
    );
    assert!(admit(&mut h, 7, 3, Phase::Down, [100., 100.]).is_none());
    assert!(admit(&mut h, 8, 3, Phase::Move, [140., 120.]).is_none());
    assert_eq!(h.state().transform.unwrap().settings.dx, 47);
    // Focus fence retires current gesture but keeps the previously floating offset.
    let next = h.fence().unwrap();
    assert!(h
        .admit_input(next - 1, pt(9, 3, Phase::Up, [140., 120.]), view())
        .unwrap()
        .is_none());
    let t = h.state().transform.unwrap();
    assert_eq!((t.settings.dx, t.settings.dy), (7, 7));
    assert_eq!(h.state().undo, 1);
    h.local_command(Cmd::Transform).unwrap();
    let t = h.state().transform.unwrap();
    assert!(!t.move_only);
    assert_eq!((t.settings.dx, t.settings.dy), (7, 7));
    assert_eq!(h.state().doc_revision, 1);
    let state = h.state();
    assert!(matches!(
        h.panel(PanelRequest {
            document: state.document,
            panel_lease: state.panel_lease,
            request_id: 1,
            action: PanelAction::FinishTransform {
                session: t.session,
                expected_sequence: t.sequence,
                apply: true
            }
        }),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(commit(&mut h), Complete::Published(2));
    let expected = direct_translation(original.clone(), 7, 7);
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        expected.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        expected.pixel_selection().shape
    );
    assert_eq!(h.state().undo, 2);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        original.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        original.pixel_selection().shape
    );
}
#[test]
fn switch_tool_anchors_floating_selection_once_and_blocks_contact_tails() {
    let mut h = host();
    select_mask(&mut h);
    let original = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(drag(&mut h, 1, 1, [100., 100.], [112., 104.]).is_none());
    let state = h.attach_panel().unwrap(); // modal lease replacement discards draft
    assert!(state.transform.is_none());
    assert_eq!(state.doc_revision, 1);
    assert!(drag(&mut h, 4, 2, [100., 100.], [112., 104.]).is_none());
    let t = h.state();
    let stale = PanelRequest {
        document: t.document,
        panel_lease: t.panel_lease,
        request_id: 1,
        action: PanelAction::SetTool {
            expected_config_revision: t.config_revision - 1,
            tool: CanvasTool::Brush,
        },
    };
    assert!(matches!(
        h.panel(stale),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert!(h.state().transform.is_some());
    h.local_command(Cmd::Brush).unwrap();
    assert_eq!(h.state().tool, CanvasTool::Brush);
    assert!(h.state().transform.is_none());
    assert_eq!(h.state().doc_revision, 1);
    assert!(admit(&mut h, 7, 3, Phase::Down, [330., 150.]).is_none());
    assert_eq!(commit(&mut h), Complete::Published(2));
    assert!(admit(&mut h, 8, 3, Phase::Up, [350., 150.]).is_none());
    assert_eq!(h.state().doc_revision, 2);
    let expected = direct_translation(original, 12, 4);
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        expected.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        expected.pixel_selection().shape
    );
    assert!(h.dispatch_next().unwrap().is_none());
}
