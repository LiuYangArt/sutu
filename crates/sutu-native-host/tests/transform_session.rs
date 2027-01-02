//! Real owner session/ingress/transaction regression for the native layer transform.
use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::{CanvasCommand, HostSession, Viewport};
use sutu_native_protocol::{
    PanelAction, PanelError, PanelReply, PanelRequest, TransformMode, TransformSettings,
};
fn viewport() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}
fn sample(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 1,
        device_id: "transform-fixture".into(),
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
fn panel<T: TileData>(h: &mut HostSession<T>, id: u64, action: PanelAction) -> PanelReply {
    let s = h.state();
    h.panel(PanelRequest {
        document: s.document,
        panel_lease: s.panel_lease,
        request_id: id,
        action,
    })
}
fn accepted(r: PanelReply) {
    assert!(matches!(r, PanelReply::Accepted { .. }), "{r:?}")
}
fn drag<T: TileData>(h: &mut HostSession<T>, seq: u64, stroke: u64, from: [f32; 2], to: [f32; 2]) {
    for (i, phase, p) in [
        (0, Phase::Down, from),
        (1, Phase::Move, to),
        (2, Phase::Up, to),
    ] {
        assert!(h
            .admit_input(
                h.generation(),
                sample(seq + i, stroke, phase, p[0], p[1]),
                viewport()
            )
            .unwrap()
            .is_none());
    }
}
fn begin<T: TileData>(h: &mut HostSession<T>) {
    h.local_command(CanvasCommand::Transform).unwrap();
    assert!(h.state().transform.is_some());
}
fn settings<T: TileData>(h: &HostSession<T>) -> TransformSettings {
    h.state().transform.unwrap().settings
}
fn mode<T: TileData>(h: &mut HostSession<T>, request: u64, mode: TransformMode) {
    let t = h.state().transform.unwrap();
    accepted(panel(
        h,
        request,
        PanelAction::UpdateTransform {
            session: t.session,
            expected_sequence: t.sequence,
            settings: TransformSettings { mode, ..t.settings },
        },
    ));
}
fn finish<T: TileData>(h: &mut HostSession<T>, request: u64, apply: bool) {
    let t = h.state().transform.unwrap();
    accepted(panel(
        h,
        request,
        PanelAction::FinishTransform {
            session: t.session,
            expected_sequence: t.sequence,
            apply,
        },
    ));
}
#[test]
fn projective_modes_preserve_shape_and_reject_foldovers() {
    let size = CanvasSize::new(520, 520).unwrap();
    let mut image = vec![0; 520 * 520 * 4];
    for y in 60..100 {
        for x in 60..100 {
            let i = (y * 520 + x) * 4;
            image[i..i + 4].copy_from_slice(&[210, 50, 20, 255]);
        }
    }
    let root = Snapshot::from_rgba8(5, size, &image, 16).unwrap();
    let mut h = HostSession::new(
        Engine::from_recovered_root(root, Limits::default()).unwrap(),
        Backend::WinTab,
    );
    h.attach_panel().unwrap();
    begin(&mut h);
    mode(&mut h, 1, TransformMode::Distort);
    drag(&mut h, 1, 1, [0., 0.], [30., 20.]);
    assert_eq!(
        settings(&h).corners,
        [[30 * 256, 20 * 256], [0; 2], [0; 2], [0; 2]]
    );
    mode(&mut h, 2, TransformMode::Perspective);
    drag(&mut h, 4, 2, [30., 20.], [20., 40.]);
    assert_eq!(
        settings(&h).corners,
        [[20 * 256, 40 * 256], [0; 2], [10 * 256, -20 * 256], [0; 2]]
    );
    mode(&mut h, 3, TransformMode::Skew);
    // Old explicit Skew moves both edge endpoints by the same document delta.
    drag(&mut h, 7, 3, [138., 20.], [158., 55.]);
    let prior = settings(&h);
    assert_eq!(
        prior.corners,
        [
            [40 * 256, 75 * 256],
            [20 * 256, 35 * 256],
            [10 * 256, -20 * 256],
            [0; 2]
        ]
    );
    mode(&mut h, 4, TransformMode::Distort);
    // Drag an actual deformed corner across the diagonal: invalid geometry is
    // rejected without publishing or changing the last valid draft.
    drag(&mut h, 10, 4, [40., 75.], [400., 400.]);
    assert!(h.state().transform.unwrap().drag_rejected);
    assert_eq!(settings(&h).corners, prior.corners);
    mode(&mut h, 5, TransformMode::Warp);
    let before_soft = h.preview_key().unwrap();
    let gen = h.generation();
    h.admit_input(gen, sample(13, 5, Phase::Down, 120., 120.), viewport())
        .unwrap();
    h.admit_input(gen, sample(14, 5, Phase::Move, 128., 128.), viewport())
        .unwrap();
    assert!(h.preview_key().unwrap().sequence > before_soft.sequence);
    h.fence().unwrap();
    // The partial soft gesture was canceled, not made authoritative. New
    // generation starts a fresh held gesture from the original shape.
    drag(&mut h, 1, 6, [120., 120.], [128., 128.]);
    assert!(h
        .preview_work()
        .unwrap()
        .unwrap()
        .transform()
        .unwrap()
        .warp()
        .is_some());
    mode(&mut h, 6, TransformMode::Free);
    assert_eq!(settings(&h).corners, prior.corners);
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
    assert_eq!(h.state().undo, 0);
    finish(&mut h, 7, true);
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_ne!(h.snapshot().rgba8(image.len()).unwrap(), image);
    assert_eq!(h.state().undo, 1);
    accepted(panel(
        &mut h,
        8,
        PanelAction::Undo {
            expected_doc_revision: 1,
        },
    ));
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
}

#[test]
fn layer_transform_gizmos_freeze_draft_cancel_and_publish_one_edit() {
    let size = CanvasSize::new(520, 520).unwrap();
    let mut image = vec![0u8; 520 * 520 * 4];
    for y in 66..74 {
        for x in 56..64 {
            let i = (y * 520 + x) * 4;
            image[i..i + 4].copy_from_slice(&[200, 80, 20, 255]);
        }
    }
    let root = Snapshot::from_rgba8(5, size, &image, 16).unwrap();
    let mut h = HostSession::new(
        Engine::from_recovered_root(root, Limits::default()).unwrap(),
        Backend::WinTab,
    );
    h.attach_panel().unwrap();
    begin(&mut h);
    let first = h.state().transform.unwrap();
    assert_eq!(first.source, [0, 0, 256, 256]);
    assert!(h.preview_work().unwrap().is_none());
    drag(&mut h, 1, 1, [128., 128.], [158., 228.]);
    assert_eq!((settings(&h).dx, settings(&h).dy), (30, 100));
    let old = h.preview_key().unwrap();
    assert_eq!(old.domain, PreviewDomain::Transform);
    // Right edge scales both axes, holding the opposite midpoint fixed.
    drag(&mut h, 4, 2, [286., 228.], [350., 228.]);
    let s = settings(&h);
    assert_eq!((s.scale_x, s.scale_y, s.dx, s.dy), (125, 125, 62, 100));
    // The visible outer rotation handle rotates clockwise about the same center.
    drag(&mut h, 7, 3, [190., 44.], [374., 228.]);
    assert_eq!(settings(&h).angle, 90);
    assert!(!h.admits_preview(old));
    // A held move canceled by focus/capture fence returns to the prior draft.
    let prior = settings(&h);
    let gen = h.generation();
    h.admit_input(gen, sample(10, 4, Phase::Down, 190., 228.), viewport())
        .unwrap();
    h.admit_input(gen, sample(11, 4, Phase::Move, 202., 238.), viewport())
        .unwrap();
    assert_ne!(settings(&h), prior);
    h.fence().unwrap();
    assert_eq!(settings(&h), prior);
    h.admit_input(gen, sample(12, 4, Phase::Up, 202., 238.), viewport())
        .unwrap();
    assert_eq!(settings(&h), prior);
    h.set_pan_modifier(true);
    drag(&mut h, 1, 10, [10., 10.], [25., 30.]);
    assert_eq!(h.take_pan_delta(), [15., 20.]);
    assert_eq!(settings(&h), prior);
    h.set_pan_modifier(false);
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
    assert_eq!(h.state().undo, 0);
    finish(&mut h, 1, false);
    assert!(h.preview_key().is_none());
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
    h.fence().unwrap();
    begin(&mut h);
    let t = h.state().transform.unwrap();
    assert_ne!(t.session, first.session);
    assert!(matches!(
        panel(
            &mut h,
            2,
            PanelAction::FinishTransform {
                session: first.session,
                expected_sequence: 0,
                apply: true
            }
        ),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    drag(&mut h, 1, 5, [128., 128.], [168., 148.]);
    let s = settings(&h);
    assert_eq!((s.dx, s.dy), (40, 20));
    let config = h.state().config_revision;
    assert!(matches!(
        panel(
            &mut h,
            3,
            PanelAction::SetTool {
                expected_config_revision: config,
                tool: sutu_native_protocol::CanvasTool::Brush
            }
        ),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    finish(&mut h, 4, true);
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_eq!(h.snapshot().pixel(60, 70).unwrap()[3], 0);
    assert_eq!(h.snapshot().pixel(100, 90).unwrap(), [200, 80, 20, 255]);
    assert_eq!(h.state().undo, 1);
    accepted(panel(
        &mut h,
        5,
        PanelAction::Undo {
            expected_doc_revision: 1,
        },
    ));
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
    accepted(panel(
        &mut h,
        6,
        PanelAction::Redo {
            expected_doc_revision: 2,
        },
    ));
    assert_eq!(h.snapshot().pixel(100, 90).unwrap(), [200, 80, 20, 255]);
    // Explicit empty selection has no transform source: reject entry.
    let revision = h.state().doc_revision;
    h.set_pixel_selection(revision, PixelSelection::Empty)
        .unwrap();
    let rev = h.state().doc_revision;
    assert!(matches!(
        panel(
            &mut h,
            7,
            PanelAction::BeginTransform {
                expected_doc_revision: rev,
                layer: 1
            }
        ),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
}

#[cfg(all(windows, feature = "gpu-runtime"))]
#[test]
#[ignore = "actual native GPU worker; synthetic contacts"]
fn actual_gpu_transform_session_preview_commit_and_undo_match_cpu() {
    use std::time::{Duration, Instant};
    use sutu_native_gpu::{GpuTile, GpuWorker};
    let size = CanvasSize::new(520, 520).unwrap();
    let gpu = GpuWorker::start().unwrap();
    let mut actual = HostSession::new(
        Engine::<GpuTile>::new_with_tiles(5, size, Limits::default()),
        Backend::WinTab,
    );
    let mut cpu = HostSession::new(Engine::new(5, size, Limits::default()), Backend::WinTab);
    let complete = |h: &mut HostSession<GpuTile>| {
        let job = h.dispatch_next().unwrap().unwrap();
        gpu.dispatch(job).unwrap();
        let start = Instant::now();
        loop {
            if let Some(done) = gpu.poll().unwrap() {
                return h.complete_job(done.ticket, done.result).unwrap();
            }
            assert!(start.elapsed() < Duration::from_secs(30));
            std::thread::sleep(Duration::from_millis(1));
        }
    };
    for (seq, phase) in [(1, Phase::Down), (2, Phase::Up)] {
        actual
            .admit_input(0, sample(seq, 1, phase, 60., 70.), viewport())
            .unwrap();
        cpu.admit_input(0, sample(seq, 1, phase, 60., 70.), viewport())
            .unwrap();
    }
    assert_eq!(complete(&mut actual), Complete::Published(1));
    let job = cpu.dispatch_next().unwrap().unwrap();
    assert_eq!(
        cpu.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    let before = gpu.readback_for_validation(actual.snapshot()).unwrap();
    let selection = PixelSelection::Rect(PixelRect::new([0, 0], [256, 256]).unwrap());
    actual.set_pixel_selection(1, selection.clone()).unwrap();
    cpu.set_pixel_selection(1, selection.clone()).unwrap();
    actual.attach_panel().unwrap();
    cpu.attach_panel().unwrap();
    begin(&mut actual);
    begin(&mut cpu);
    drag(&mut actual, 3, 2, [128., 128.], [158., 228.]);
    drag(&mut cpu, 3, 2, [128., 128.], [158., 228.]);
    drag(&mut actual, 6, 3, [286., 228.], [350., 228.]);
    drag(&mut cpu, 6, 3, [286., 228.], [350., 228.]);
    drag(&mut actual, 9, 4, [190., 44.], [374., 228.]);
    drag(&mut cpu, 9, 4, [190., 44.], [374., 228.]);
    mode(&mut actual, 1, TransformMode::Perspective);
    mode(&mut cpu, 1, TransformMode::Perspective);
    drag(&mut actual, 12, 5, [350., 68.], [370., 80.]);
    drag(&mut cpu, 12, 5, [350., 68.], [370., 80.]);
    assert_ne!(settings(&actual).corners, [[0; 2]; 4]);
    mode(&mut actual, 2, TransformMode::Warp);
    mode(&mut cpu, 2, TransformMode::Warp);
    // Pull TL outgoing boundary tangent outward, retaining corner geometry.
    drag(&mut actual, 15, 6, [363.333, 182.667], [395., 187.]);
    drag(&mut cpu, 15, 6, [363.333, 182.667], [395., 187.]);
    assert_ne!(settings(&actual).warp_handles, [[[0; 2]; 2]; 4]);
    let before_soft = actual.preview_key().unwrap();
    drag(&mut actual, 18, 7, [190., 228.], [202., 238.]);
    drag(&mut cpu, 18, 7, [190., 228.], [202., 238.]);
    assert!(actual.preview_key().unwrap().sequence > before_soft.sequence);

    assert_eq!(settings(&actual), settings(&cpu));
    let key = actual.preview_key().unwrap();
    gpu.dispatch_preview(actual.preview_work().unwrap().unwrap())
        .unwrap();
    let start = Instant::now();
    loop {
        if let Some(done) = gpu.poll_preview().unwrap() {
            assert_eq!(done.key, key);
            assert!(done.result.is_ok());
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(30));
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(
        gpu.readback_for_validation(actual.snapshot()).unwrap(),
        before
    );
    finish(&mut actual, 3, true);
    finish(&mut cpu, 3, true);
    assert_eq!(complete(&mut actual), Complete::Published(3));
    let job = cpu.dispatch_next().unwrap().unwrap();
    assert_eq!(
        cpu.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(3)
    );
    let result = gpu.readback_for_validation(actual.snapshot()).unwrap();
    let expected = cpu.snapshot().rgba8(result.len()).unwrap();
    let mut max_alpha = 0u8;
    let mut max_pm = 0u16;
    for (a, b) in result
        .as_chunks::<4>()
        .0
        .iter()
        .zip(expected.as_chunks::<4>().0)
    {
        max_alpha = max_alpha.max(a[3].abs_diff(b[3]));
        for c in 0..3 {
            max_pm = max_pm.max(
                (u16::from(a[c]) * u16::from(a[3])).abs_diff(u16::from(b[c]) * u16::from(b[3])),
            );
        }
    }
    assert!(
        max_alpha <= 1 && max_pm <= 255,
        "alpha={max_alpha} premul={max_pm}"
    );
    assert_ne!(result, before);
    let transformed = actual.snapshot().pixel_selection().shape;
    assert_eq!(transformed, cpu.snapshot().pixel_selection().shape);
    assert_ne!(transformed, selection);
    accepted(panel(
        &mut actual,
        4,
        PanelAction::Undo {
            expected_doc_revision: 3,
        },
    ));
    assert_eq!(
        gpu.readback_for_validation(actual.snapshot()).unwrap(),
        before
    );
    assert_eq!(actual.snapshot().pixel_selection().shape, selection);
    accepted(panel(
        &mut actual,
        5,
        PanelAction::Redo {
            expected_doc_revision: 4,
        },
    ));
    assert_eq!(
        gpu.readback_for_validation(actual.snapshot()).unwrap(),
        result
    );
    assert_eq!(actual.snapshot().pixel_selection().shape, transformed);
    println!("PASS native transform drag/scale/rotate/perspective/warp boundary+soft GPU preview + single commit + exact undo/redo, alpha delta {max_alpha}, premul bound {max_pm}");
}

#[test]
fn rectangular_transform_uses_selection_not_layer_tiles() {
    let size = CanvasSize::new(520, 520).unwrap();
    let mut image = vec![0; 520 * 520 * 4];
    for (x, y) in [(60, 70), (80, 70), (500, 500)] {
        let i = (y * 520 + x) * 4;
        image[i..i + 4].copy_from_slice(&[200, 80, 20, 255]);
    }
    let root = Snapshot::from_rgba8(7, size, &image, 16).unwrap();
    let mut h = HostSession::new(
        Engine::from_recovered_root(root, Limits::default()).unwrap(),
        Backend::WinTab,
    );
    let rectangle = PixelRect::new([50, 60], [70, 80]).unwrap();
    h.set_pixel_selection(0, PixelSelection::Rect(rectangle))
        .unwrap();
    assert!(h.state().can_transform);
    h.attach_panel().unwrap();
    begin(&mut h);
    assert_eq!(h.state().transform.unwrap().source, [50, 60, 70, 80]);
    assert_eq!(h.selection_overlay(), None);
    drag(&mut h, 1, 1, [60., 70.], [100., 110.]);
    finish(&mut h, 1, true);
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(2)
    );
    let dest = PixelRect::new([90, 100], [110, 120]).unwrap();
    assert_eq!(h.selection_overlay(), Some(dest));
    assert_eq!(h.snapshot().pixel(60, 70), Ok([0; 4]));
    for (x, y) in [(100, 110), (80, 70), (500, 500)] {
        assert_eq!(h.snapshot().pixel(x, y), Ok([200, 80, 20, 255]));
    }
    accepted(panel(
        &mut h,
        2,
        PanelAction::Undo {
            expected_doc_revision: 2,
        },
    ));
    assert_eq!(h.selection_overlay(), Some(rectangle));
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
    let mask = polygon_selection(size, &[[40., 50.], [90., 50.], [40., 100.]]).unwrap();
    h.set_pixel_selection(h.snapshot().revision(), mask.clone())
        .unwrap();
    assert!(h.state().can_transform);
    begin(&mut h);
    assert_eq!(h.state().transform.unwrap().source, [40, 50, 90, 100]);
    let t = h.state().transform.unwrap();
    accepted(panel(
        &mut h,
        3,
        PanelAction::UpdateTransform {
            session: t.session,
            expected_sequence: t.sequence,
            settings: TransformSettings {
                dx: 50,
                dy: 40,
                ..Default::default()
            },
        },
    ));
    finish(&mut h, 4, true);
    let job = h.dispatch_next().unwrap().unwrap();
    assert!(matches!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(_)
    ));
    assert_eq!(
        h.snapshot()
            .pixel_selection()
            .shape
            .coverage([110, 110], size),
        mask.coverage([60, 70], size)
    );
    assert_eq!(
        h.snapshot().pixel(110, 110).unwrap()[3],
        mask.coverage([60, 70], size)
    );
}

#[test]
fn whole_layer_flip_keeps_exclusive_edge_pixels_and_roundtrips_history() {
    let size = CanvasSize::new(256, 256).unwrap();
    let mut image = vec![0; 256 * 256 * 4];
    for (x, y, color) in [
        (0, 0, [255, 10, 20, 255]),
        (255, 0, [10, 255, 20, 255]),
        (0, 255, [60, 90, 240, 255]),
        (255, 255, [90, 80, 60, 255]),
    ] {
        let i = (y * 256 + x) * 4;
        image[i..i + 4].copy_from_slice(&color);
    }
    let root = Snapshot::from_rgba8(8, size, &image, 16).unwrap();
    let mut h = HostSession::new(
        Engine::from_recovered_root(root, Limits::default()).unwrap(),
        Backend::WinTab,
    );
    h.attach_panel().unwrap();
    begin(&mut h);
    let t = h.state().transform.unwrap();
    let mut settings = t.settings;
    settings.flip_horizontal();
    accepted(panel(
        &mut h,
        1,
        PanelAction::UpdateTransform {
            session: t.session,
            expected_sequence: t.sequence,
            settings,
        },
    ));
    finish(&mut h, 2, true);
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_eq!(h.snapshot().pixel(255, 0), Ok([255, 10, 20, 255]));
    assert_eq!(h.snapshot().pixel(0, 0), Ok([10, 255, 20, 255]));
    assert_eq!(h.snapshot().pixel(255, 255), Ok([60, 90, 240, 255]));
    assert_eq!(h.snapshot().pixel(0, 255), Ok([90, 80, 60, 255]));
    accepted(panel(
        &mut h,
        3,
        PanelAction::Undo {
            expected_doc_revision: 1,
        },
    ));
    assert_eq!(h.snapshot().rgba8(image.len()).unwrap(), image);
}
