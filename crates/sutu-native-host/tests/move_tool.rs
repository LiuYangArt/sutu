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
    let previous = h.state();
    let state = h.attach_panel().unwrap();
    assert_eq!(state.transform, previous.transform);
    assert_eq!(state.doc_revision, 1);
    assert_ne!(state.panel_lease, previous.panel_lease);
    let old = PanelRequest {
        document: state.document,
        panel_lease: previous.panel_lease,
        request_id: 1,
        action: PanelAction::FinishTransform {
            session: state.transform.unwrap().session,
            expected_sequence: state.transform.unwrap().sequence,
            apply: false,
        },
    };
    assert!(matches!(
        h.panel(old),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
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
    assert!(admit(&mut h, 4, 2, Phase::Down, [330., 150.]).is_none());
    assert_eq!(commit(&mut h), Complete::Published(2));
    assert!(admit(&mut h, 5, 2, Phase::Up, [350., 150.]).is_none());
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

#[test]
fn ctrl_layer_hit_freezes_click_rejects_stale_and_never_moves_wrong_layer() {
    let mut engine = Engine::from_recovered_root(cpu_root(), Limits::default()).unwrap();
    let top = engine.add_raster_layer("Top".into()).unwrap();
    let locked = engine.add_raster_layer("Locked visible".into()).unwrap();
    engine
        .edit_layer(
            engine.snapshot().revision(),
            locked,
            LayerEdit::Locked(true),
        )
        .unwrap();
    let mut h = HostSession::new(engine, Backend::WinTab);
    h.attach_panel().unwrap();
    h.local_command(Cmd::Move).unwrap();
    let before = h.state();
    assert!(!before.layer_editable);
    h.set_move_control(true);
    assert!(admit(&mut h, 1, 1, Phase::Down, [250.8, 100.8]).is_none());
    let intent = h.queued_pick().expect("Ctrl layer hit");
    assert_eq!(intent.tool, CanvasTool::Move);
    assert_eq!(intent.point, Some([250, 100]));
    assert_eq!(intent.sample_size, 1);
    h.handled_pick(intent);
    // Release Ctrl during the same contact; its motion and Up do not change hit.
    h.set_move_control(false);
    assert!(admit(&mut h, 2, 1, Phase::Move, [480., 200.]).is_none());
    assert!(admit(&mut h, 3, 1, Phase::Up, [480., 200.]).is_none());
    assert!(h.current_pick(intent));
    assert!(h.queued_pick().is_none());
    // A new plain Move while the hit is not resolved is suppressed until Up.
    assert!(admit(&mut h, 4, 2, Phase::Down, [250., 100.]).is_none());
    assert!(h.commit_layer_pick(intent, Some(LayerId::BASE)).unwrap());
    assert!(admit(&mut h, 5, 2, Phase::Move, [280., 100.]).is_none());
    assert!(admit(&mut h, 6, 2, Phase::Up, [280., 100.]).is_none());
    assert_eq!(h.state().active_layer, LayerId::BASE.get());
    assert_eq!(h.state().doc_revision, before.doc_revision);
    assert_eq!(h.state().undo, before.undo);
    assert!(h.state().transform.is_none());
    assert!(h.dispatch_next().unwrap().is_none());
    // A later UI layer switch (no document revision) invalidates a hit.
    h.set_move_control(true);
    assert!(admit(&mut h, 7, 3, Phase::Down, [250., 100.]).is_none());
    let stale = h.queued_pick().unwrap();
    h.handled_pick(stale);
    assert!(admit(&mut h, 8, 3, Phase::Up, [250., 100.]).is_none());
    let s = h.state();
    assert!(matches!(
        h.panel(PanelRequest {
            document: s.document,
            panel_lease: s.panel_lease,
            request_id: 1,
            action: PanelAction::LayerSelect {
                expected_doc_revision: s.doc_revision,
                expected_layer_view_revision: s.layer_view_revision,
                layer: top.get()
            }
        }),
        PanelReply::Accepted { .. }
    ));
    assert!(!h.commit_layer_pick(stale, Some(LayerId::BASE)).unwrap());
    assert_eq!(h.state().active_layer, top.get());
    // Empty result retires the pending hit without changing target/undo.
    assert!(admit(&mut h, 9, 4, Phase::Down, [0., 0.]).is_none());
    let empty = h.queued_pick().unwrap();
    h.handled_pick(empty);
    assert!(admit(&mut h, 10, 4, Phase::Up, [0., 0.]).is_none());
    assert!(!h.commit_layer_pick(empty, None).unwrap());
    assert_eq!(h.state().active_layer, top.get());
    assert_eq!(h.state().doc_revision, before.doc_revision);
    assert_eq!(h.state().undo, before.undo);
}

#[test]
fn panel_attach_during_canvas_move_keeps_held_gesture_and_single_commit() {
    let mut h = host();
    select_mask(&mut h);
    let original = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(admit(&mut h, 1, 1, Phase::Down, [100., 100.]).is_none());
    h.attach_panel().unwrap(); // before threshold, no TransformSession yet
    assert!(admit(&mut h, 2, 1, Phase::Move, [105., 102.]).is_none());
    let before = h.state().transform.unwrap();
    assert!(before.dragging);
    assert_eq!(h.attach_panel().unwrap().transform, Some(before));
    assert!(admit(&mut h, 3, 1, Phase::Up, [112., 104.]).is_none());
    assert_eq!(h.state().doc_revision, 1);
    h.local_command(Cmd::Brush).unwrap();
    assert_eq!(commit(&mut h), Complete::Published(2));
    let expected = direct_translation(original, 12, 4);
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        expected.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        expected.pixel_selection().shape
    );
    assert_eq!(h.state().undo, 2);
}

#[test]
fn selection_shortcuts_anchor_floating_move_and_publish_final_selection_once() {
    for soft in [false, true] {
        for command in [Cmd::Deselect, Cmd::SelectAll, Cmd::InvertSelection] {
            let mut h = host();
            h.attach_panel().unwrap();
            let shape = if soft {
                select_mask(&mut h)
            } else {
                let rect = PixelSelection::Rect(PixelRect::new([248, 98], [269, 106]).unwrap());
                h.set_pixel_selection(0, rect.clone()).unwrap();
                rect
            };
            let original = h.snapshot();
            h.local_command(Cmd::Move).unwrap();
            assert!(admit(&mut h, 1, 1, Phase::Down, [100., 100.]).is_none());
            assert!(admit(&mut h, 2, 1, Phase::Move, [110., 104.]).is_none());
            assert_eq!(h.local_command(command), Err(PanelError::Busy));
            assert!(admit(&mut h, 3, 1, Phase::Up, [110., 104.]).is_none());
            let s = h.state();
            let action = match command {
                Cmd::Deselect => PanelAction::Deselect {
                    expected_doc_revision: s.doc_revision,
                    expected_selection_revision: s.pixel_selection_revision - 1,
                },
                Cmd::SelectAll => PanelAction::SelectAll {
                    expected_doc_revision: s.doc_revision,
                    expected_selection_revision: s.pixel_selection_revision - 1,
                },
                Cmd::InvertSelection => PanelAction::InvertSelection {
                    expected_doc_revision: s.doc_revision,
                    expected_selection_revision: s.pixel_selection_revision - 1,
                },
                _ => unreachable!(),
            };
            assert!(matches!(
                h.panel(PanelRequest {
                    document: s.document,
                    panel_lease: s.panel_lease,
                    request_id: 1,
                    action
                }),
                PanelReply::Rejected {
                    error: PanelError::RevisionConflict,
                    ..
                }
            ));
            assert!(h.state().transform.is_some());
            h.local_command(command).unwrap();
            assert_eq!(h.state().doc_revision, 1);
            assert!(h.state().transform.is_none());
            assert_eq!(h.snapshot().pixel_selection().shape, shape);
            assert_eq!(commit(&mut h), Complete::Published(2));
            let expected = direct_translation(original.clone(), 10, 4);
            let final_shape = match command {
                Cmd::Deselect => PixelSelection::Unrestricted,
                Cmd::SelectAll => PixelSelection::select_all(original.size()),
                Cmd::InvertSelection => expected
                    .pixel_selection()
                    .shape
                    .inverted(original.size())
                    .unwrap(),
                _ => unreachable!(),
            };
            assert_eq!(
                h.snapshot().rgba8(540800).unwrap(),
                expected.rgba8(540800).unwrap()
            );
            assert_eq!(h.snapshot().pixel_selection().shape, final_shape);
            assert_eq!(h.state().undo, 2);
            h.local_command(Cmd::Undo).unwrap();
            assert_eq!(h.snapshot().pixel_selection().shape, shape);
            assert_eq!(
                h.snapshot().rgba8(540800).unwrap(),
                original.rgba8(540800).unwrap()
            );
            h.local_command(Cmd::Redo).unwrap();
            assert_eq!(h.snapshot().pixel_selection().shape, final_shape);
            assert_eq!(
                h.snapshot().rgba8(540800).unwrap(),
                expected.rgba8(540800).unwrap()
            );
            assert_eq!(h.state().undo, 2);
        }
    }
}

#[test]
fn floating_undo_targets_just_anchored_move_and_redo_restores_it() {
    let mut h = host();
    select_mask(&mut h);
    let original = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(drag(&mut h, 1, 1, [100., 100.], [112., 104.]).is_none());
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(h.state().doc_revision, 1);
    assert_eq!(h.local_command(Cmd::Undo), Err(PanelError::Busy));
    assert_eq!(commit(&mut h), Complete::Published(2));
    assert_eq!(h.state().doc_revision, 3);
    assert_eq!((h.state().undo, h.state().redo), (1, 1));
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        original.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        original.pixel_selection().shape
    );
    h.local_command(Cmd::Redo).unwrap();
    let moved = direct_translation(original, 12, 4);
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        moved.rgba8(540800).unwrap()
    );
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        moved.pixel_selection().shape
    );
    assert_eq!((h.state().undo, h.state().redo), (2, 0));
    let prior = h.snapshot();
    assert!(drag(&mut h, 4, 2, [100., 100.], [107., 110.]).is_none());
    // Old history-redo first anchors floating and then has no redo after
    // the new edit. It must still anchor from an empty redo stack.
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(commit(&mut h), Complete::Published(5));
    let expected = direct_translation(prior, 7, 10);
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        expected.rgba8(540800).unwrap()
    );
    assert_eq!((h.state().undo, h.state().redo), (3, 0));
}
#[test]
fn failed_floating_anchor_never_undoes_an_older_transaction() {
    let mut h = host();
    select_mask(&mut h);
    let before = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(drag(&mut h, 1, 1, [100., 100.], [112., 104.]).is_none());
    h.local_command(Cmd::Undo).unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), Err(EngineError::BudgetExceeded))
            .unwrap(),
        Complete::Failed(EngineError::BudgetExceeded)
    );
    assert_eq!(h.state().doc_revision, 1);
    assert_eq!((h.state().undo, h.state().redo), (1, 0));
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        before.pixel_selection().shape
    );
    assert_eq!(
        h.snapshot().rgba8(540800).unwrap(),
        before.rgba8(540800).unwrap()
    );
    h.local_command(Cmd::Undo).unwrap(); // explicitly requested new undo still works
    assert_eq!(h.state().doc_revision, 2);
}
#[test]
fn layer_switch_waits_for_frozen_move_commit_and_survives_panel_reconnect() {
    let mut engine = Engine::from_recovered_root(cpu_root(), Limits::default()).unwrap();
    let upper = engine.add_raster_layer("Blank upper".into()).unwrap();
    engine.select_layer(LayerId::BASE).unwrap();
    let mut h = HostSession::new(engine, Backend::WinTab);
    h.attach_panel().unwrap();
    select_mask(&mut h);
    let before = h.snapshot();
    h.local_command(Cmd::Move).unwrap();
    assert!(drag(&mut h, 1, 1, [100., 100.], [112., 104.]).is_none());
    let s = h.state();
    let send = |h: &mut HostSession, id, view, target| {
        h.panel(PanelRequest {
            document: s.document,
            panel_lease: s.panel_lease,
            request_id: id,
            action: PanelAction::LayerSelect {
                expected_doc_revision: s.doc_revision,
                expected_layer_view_revision: view,
                layer: target,
            },
        })
    };
    assert!(matches!(
        send(&mut h, 1, s.layer_view_revision + 1, upper.get()),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert!(matches!(
        send(&mut h, 2, s.layer_view_revision, 999),
        PanelReply::Rejected { .. }
    ));
    assert!(h.state().transform.is_some());
    assert!(matches!(
        send(&mut h, 3, s.layer_view_revision, upper.get()),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().active_layer, LayerId::BASE.get());
    assert_eq!(h.state().doc_revision, s.doc_revision);
    assert!(h.state().transform.is_none());
    h.fence().unwrap();
    h.attach_panel().unwrap();
    assert!(matches!(
        send(&mut h, 4, s.layer_view_revision, LayerId::BASE.get()),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
    assert_eq!(commit(&mut h), Complete::Published(s.doc_revision + 1));
    assert_eq!(h.state().active_layer, upper.get());
    assert_eq!(h.state().layer_view_revision, s.layer_view_revision + 1);
    assert_eq!(h.state().undo, s.undo + 1);
    let single = Snapshot::from_rgba8(
        7,
        before.size(),
        &before
            .for_layer(LayerId::BASE)
            .unwrap()
            .layer_rgba8(540800)
            .unwrap(),
        16,
    )
    .unwrap();
    let mut cpu = Engine::from_recovered_root(single, Limits::default()).unwrap();
    cpu.set_pixel_selection(0, before.pixel_selection().shape)
        .unwrap();
    let expected = direct_translation(cpu.snapshot(), 12, 4);
    let root = h.snapshot();
    assert_eq!(
        root.for_layer(LayerId::BASE)
            .unwrap()
            .layer_rgba8(540800)
            .unwrap(),
        expected.rgba8(540800).unwrap()
    );
    assert!(root
        .for_layer(upper)
        .unwrap()
        .layer_rgba8(540800)
        .unwrap()
        .iter()
        .all(|&v| v == 0));
    assert_eq!(
        root.pixel_selection().shape,
        expected.pixel_selection().shape
    );
}
