use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::*;
use sutu_native_host::{HostError, HostSession, Viewport};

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
#[test]
fn discrete_clear_holds_new_contact_until_its_up_without_crossing_edit_boundary() {
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let rect = PixelRect::new([0, 0], [520, 260]).unwrap();
    h.input(0, pt(1, 1, Down, 100., 100.), v).unwrap();
    assert_eq!(
        h.admit_clear_rect(0, LayerId::BASE, rect),
        Err(HostError::Engine(EngineError::Busy))
    );
    h.input(0, pt(2, 1, Move, 130., 100.), v).unwrap();
    assert_eq!(
        h.input(0, pt(3, 1, Up, 130., 100.), v).unwrap(),
        Some(Complete::Published(1))
    );
    assert_eq!(
        h.admit_clear_rect(0, LayerId::BASE, rect),
        Err(HostError::Engine(EngineError::RevisionConflict))
    );
    assert_eq!(h.admit_clear_rect(1, LayerId::BASE, rect).unwrap(), 2);
    assert!(h.preview_work().unwrap().is_none());
    let job = h.dispatch_next().unwrap().unwrap();
    // This contact begins while a clear is pending; even if the edit publishes
    // before Up, the tail must not seed a fresh stroke.
    assert!(h
        .admit_input(0, pt(4, 2, Down, 100., 100.), v)
        .unwrap()
        .is_none());
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(2)
    );
    assert!(h
        .admit_input(0, pt(5, 2, Move, 130., 100.), v)
        .unwrap()
        .is_none());
    assert!(h
        .admit_input(0, pt(6, 2, Up, 130., 100.), v)
        .unwrap()
        .is_none());
    assert_eq!(h.snapshot().tile_count(), 0);
    h.input(0, pt(7, 3, Down, 150., 100.), v).unwrap();
    assert_eq!(
        h.input(0, pt(8, 3, Up, 150., 100.), v).unwrap(),
        Some(Complete::Published(3))
    );
}

#[test]
fn delete_selection_uses_document_shape_and_rejects_stale_identity() {
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    assert_eq!(h.admit_delete_selection(0, LayerId::BASE, 0).unwrap(), None);
    let rect = PixelRect::new([111, 96], [119, 106]).unwrap();
    h.input(0, pt(1, 1, Down, 100., 100.), v).unwrap();
    assert_eq!(
        h.set_pixel_selection(0, PixelSelection::Rect(rect)),
        Err(HostError::Engine(EngineError::Busy))
    );
    h.input(0, pt(2, 1, Move, 130., 100.), v).unwrap();
    h.input(0, pt(3, 1, Up, 130., 100.), v).unwrap();
    assert!(h
        .set_pixel_selection(1, PixelSelection::Rect(rect))
        .unwrap());
    let before = h.snapshot();
    assert_eq!(
        h.admit_delete_selection(2, LayerId::BASE, 0),
        Err(HostError::Engine(EngineError::RevisionConflict))
    );
    assert!(h
        .admit_delete_selection(2, LayerId::BASE, 2)
        .unwrap()
        .is_some());
    let j = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(j.ticket(), rasterize_cpu(&j)).unwrap(),
        Complete::Published(3)
    );
    let after = h.snapshot();
    assert_eq!(after.pixel_selection(), before.pixel_selection());
    for y in 90..110 {
        for x in 90..140 {
            assert_eq!(
                after.pixel(x, y).unwrap(),
                if rect.contains([x, y]) {
                    [0; 4]
                } else {
                    before.pixel(x, y).unwrap()
                }
            );
        }
    }
}

#[test]
fn rectangle_capture_uses_single_owner_without_paint_or_intermediate_history() {
    use sutu_native_protocol::{CanvasTool, PanelAction, PanelError, PanelReply, PanelRequest};
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let lease = h.attach_panel().unwrap().panel_lease;
    let req = |id, action| PanelRequest {
        panel_lease: lease,
        document: 9,
        request_id: id,
        action,
    };
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    assert!(matches!(
        h.panel(req(
            1,
            PanelAction::SetTool {
                expected_config_revision: 0,
                tool: CanvasTool::RectangleSelect
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(0, pt(1, 1, Down, 260., 130.), v).unwrap();
    assert!(h.selection_drag_active());
    h.input(0, pt(2, 1, Move, 250., 120.), v).unwrap();
    let rect = PixelRect::new([250, 120], [260, 130]).unwrap();
    assert_eq!(h.selection_overlay(), Some(rect));
    assert_eq!(h.state().doc_revision, 0);
    assert_eq!(h.state().undo, 0);
    assert!(h.preview_work().unwrap().is_none());
    assert!(matches!(
        h.panel(req(
            2,
            PanelAction::SetTool {
                expected_config_revision: 1,
                tool: CanvasTool::Brush
            }
        )),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    h.input(0, pt(3, 1, Up, 250., 120.), v).unwrap();
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        PixelSelection::Rect(rect)
    );
    assert_eq!(h.state().doc_revision, 1);
    assert_eq!(h.state().undo, 1);
    assert_eq!(h.snapshot().tile_count(), 0);
    assert!(!h.selection_drag_active());
    assert_eq!(h.selection_overlay(), Some(rect));
    h.input(0, pt(4, 2, Down, 10., 10.), v).unwrap();
    h.input(0, pt(5, 2, Move, 20., 20.), v).unwrap();
    assert_ne!(h.selection_overlay(), Some(rect));
    let epoch = h.fence().unwrap();
    assert_eq!(h.selection_overlay(), Some(rect));
    assert_eq!(h.state().doc_revision, 1);
    assert!(matches!(
        h.panel(req(
            3,
            PanelAction::SetTool {
                expected_config_revision: 1,
                tool: CanvasTool::Brush
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(epoch, pt(6, 3, Down, 255., 125.), v).unwrap();
    h.input(epoch, pt(7, 3, Up, 255., 125.), v).unwrap();
    assert!(h.snapshot().pixel(255, 125).unwrap()[3] > 0);
    assert_eq!(h.snapshot().pixel(249, 125).unwrap(), [0; 4]);
    let s = h.state();
    assert!(matches!(
        h.panel(req(
            4,
            PanelAction::Deselect {
                expected_doc_revision: s.doc_revision,
                expected_selection_revision: s.pixel_selection_revision
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        PixelSelection::Unrestricted
    );
}

#[test]
fn local_commands_share_document_gate_and_do_not_require_panel_lease() {
    use sutu_native_host::CanvasCommand as Cmd;
    use sutu_native_protocol::{CanvasTool, PanelAction, PanelError, PanelReply, PanelRequest};
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    assert_eq!(h.state().panel_lease, 0);
    h.local_command(Cmd::ClearSelection).unwrap();
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(h.state().doc_revision, 0);
    h.input(0, pt(1, 1, Down, 100., 100.), v).unwrap();
    assert_eq!(h.local_command(Cmd::Rectangle), Err(PanelError::Busy));
    h.input(0, pt(2, 1, Up, 100., 100.), v).unwrap();
    let initial = h.snapshot().pixel(100, 100).unwrap();
    assert!(initial[3] > 0);
    h.local_command(Cmd::ClearSelection).unwrap();
    assert_eq!(h.state().doc_revision, 1);
    assert_eq!(h.snapshot().layer_count(), 1);
    h.local_command(Cmd::Rectangle).unwrap();
    assert_eq!(h.state().tool, CanvasTool::RectangleSelect);
    let lease = h.attach_panel().unwrap().panel_lease;
    let req = |id, action| PanelRequest {
        panel_lease: lease,
        document: 9,
        request_id: id,
        action,
    };
    assert!(matches!(
        h.panel(req(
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
    h.input(0, pt(3, 2, Down, 96., 96.), v).unwrap();
    assert_eq!(h.local_command(Cmd::Undo), Err(PanelError::Busy));
    h.input(0, pt(4, 2, Move, 104., 104.), v).unwrap();
    h.input(0, pt(5, 2, Up, 104., 104.), v).unwrap();
    let selected = h.snapshot().pixel_selection();
    h.local_command(Cmd::Brush).unwrap();
    h.input(0, pt(6, 3, Down, 101., 101.), v).unwrap();
    assert_eq!(h.local_command(Cmd::ClearSelection), Err(PanelError::Busy));
    assert_eq!(h.local_command(Cmd::Deselect), Err(PanelError::Busy));
    h.input(0, pt(7, 3, Up, 101., 101.), v).unwrap();
    let before = h.snapshot();
    h.local_command(Cmd::ClearSelection).unwrap();
    assert_eq!(h.local_command(Cmd::Deselect), Err(PanelError::Busy));
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(before.revision() + 1)
    );
    assert_eq!(h.snapshot().pixel(100, 100).unwrap(), [0; 4]);
    assert_eq!(
        h.snapshot().pixel(95, 100).unwrap(),
        before.pixel(95, 100).unwrap()
    );
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(
        h.snapshot().pixel(100, 100).unwrap(),
        before.pixel(100, 100).unwrap()
    );
    assert_eq!(h.snapshot().pixel_selection().shape, selected.shape);
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel(100, 100).unwrap(), [0; 4]);
    h.local_command(Cmd::Deselect).unwrap();
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        PixelSelection::Unrestricted
    );
    let s = h.state();
    assert!(matches!(
        h.panel(req(
            2,
            PanelAction::DeleteSelection {
                expected_doc_revision: before.revision(),
                expected_selection_revision: selected.revision,
                layer: s.active_layer
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    h.local_command(Cmd::ClearSelection).unwrap();
    assert_eq!(h.state().doc_revision, s.doc_revision);
    assert_eq!(h.snapshot().layer_count(), 1);
}

#[test]
fn select_all_invert_preserve_exact_coverage_history_and_owner_gate() {
    use sutu_native_host::CanvasCommand as Cmd;
    use sutu_native_protocol::{PanelAction, PanelError, PanelReply, PanelRequest};
    let size = CanvasSize::new(520, 260).unwrap();
    let mut h = HostSession::new(Engine::new(9, size, Limits::default()), Backend::WinTab);
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    h.local_command(Cmd::InvertSelection).unwrap();
    assert_eq!(h.state().doc_revision, 0);
    h.admit_input(0, pt(1, 1, Phase::Down, 100., 100.), v)
        .unwrap();
    assert_eq!(h.local_command(Cmd::SelectAll), Err(PanelError::Busy));
    h.input(0, pt(2, 1, Phase::Up, 100., 100.), v).unwrap();
    let before = h.snapshot().pixel(100, 100).unwrap();
    h.local_command(Cmd::SelectAll).unwrap();
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        PixelSelection::select_all(size)
    );
    assert_eq!(h.state().doc_revision, 2);
    h.local_command(Cmd::SelectAll).unwrap();
    assert_eq!(h.state().doc_revision, 2);
    h.local_command(Cmd::InvertSelection).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, PixelSelection::Empty);
    assert!(h.state().has_pixel_selection && !h.state().can_delete_selection);
    h.local_command(Cmd::ClearSelection).unwrap();
    assert_eq!(h.state().doc_revision, 3);
    assert_eq!(h.snapshot().pixel(100, 100).unwrap(), before);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(
        h.snapshot().pixel_selection().shape,
        PixelSelection::select_all(size)
    );
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, PixelSelection::Empty);
    let rect = PixelSelection::Rect(PixelRect::new([90, 90], [110, 110]).unwrap());
    h.set_pixel_selection(h.state().doc_revision, rect.clone())
        .unwrap();
    let state = h.attach_panel().unwrap();
    let req = |id, expected_selection_revision| PanelRequest {
        panel_lease: state.panel_lease,
        document: 9,
        request_id: id,
        action: PanelAction::InvertSelection {
            expected_doc_revision: state.doc_revision,
            expected_selection_revision,
        },
    };
    assert!(matches!(
        h.panel(req(1, state.pixel_selection_revision - 1)),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    let command = req(2, state.pixel_selection_revision);
    let reply = h.panel(command.clone());
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert_eq!(h.panel(command), reply);
    assert_eq!(h.state().doc_revision, state.doc_revision + 1);
    let inverted = h.snapshot().pixel_selection().shape;
    assert_eq!(inverted.coverage([100, 100], size), 0);
    assert_eq!(inverted.coverage([0, 0], size), 255);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, rect);
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, inverted);
    assert_eq!(h.snapshot().pixel(100, 100).unwrap(), before);
}

#[test]
fn feather_worker_wakes_owner_blocks_contact_and_cancels_without_publication() {
    use std::{
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
        time::{Duration, Instant},
    };
    use sutu_native_host::CanvasCommand as Cmd;
    use sutu_native_protocol::{PanelAction, PanelError, PanelReply, PanelRequest};
    let size = CanvasSize::new(520, 260).unwrap();
    let mut h = HostSession::new(Engine::new(9, size, Limits::default()), Backend::WinTab);
    let wakes = Arc::new(AtomicUsize::new(0));
    let wake = wakes.clone();
    h.set_selection_wakeup(move || {
        wake.fetch_add(1, Ordering::Release);
    });
    let wait = |count| {
        let start = Instant::now();
        while wakes.load(Ordering::Acquire) < count {
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "worker did not signal"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    };
    let shape = PixelSelection::Rect(PixelRect::new([236, 231], [280, 260]).unwrap());
    h.set_pixel_selection(0, shape.clone()).unwrap();
    let state = h.attach_panel().unwrap();
    let req = |id, action| PanelRequest {
        panel_lease: state.panel_lease,
        document: 9,
        request_id: id,
        action,
    };
    let begin = |s: &sutu_native_protocol::HostState, radius| PanelAction::FeatherSelection {
        expected_doc_revision: s.doc_revision,
        expected_selection_revision: s.pixel_selection_revision,
        radius,
    };
    let request = req(1, begin(&state, 8));
    let reply = h.panel(request.clone());
    assert!(
        matches!(reply,PanelReply::Accepted{ref state} if state.selection_feather_pending&&state.doc_revision==1)
    );
    assert_eq!(reply, h.panel(request));
    assert_eq!(h.local_command(Cmd::SelectAll), Err(PanelError::Busy));
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    assert!(h
        .admit_input(0, pt(1, 1, Phase::Down, 245., 240.), v)
        .unwrap()
        .is_none());
    wait(1);
    assert!(!h.poll_selection_feather().unwrap()); // suppressed Down is still held
    assert_eq!(h.snapshot().pixel_selection().shape, shape);
    assert!(h
        .admit_input(0, pt(2, 1, Phase::Up, 245., 240.), v)
        .unwrap()
        .is_none());
    assert!(h.poll_selection_feather().unwrap());
    let expected = shape.feathered(size, 8, || false).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, expected);
    assert_eq!(h.state().doc_revision, 2);
    assert_eq!(h.state().undo, 2);
    assert!(!h.state().selection_feather_pending);
    assert_eq!(h.snapshot().tile_count(), 0);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, shape);
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, expected);
    let state = h.state();
    let rev = state.doc_revision;
    assert!(matches!(
        h.panel(req(2, begin(&state, 500))),
        PanelReply::Accepted { .. }
    ));
    assert!(h.state().selection_feather_pending);
    assert!(matches!(
        h.panel(req(
            3,
            PanelAction::CancelSelectionFeather {
                expected_config_revision: state.config_revision
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    let cfg = h.state().config_revision;
    assert!(matches!(
        h.panel(req(
            4,
            PanelAction::CancelSelectionFeather {
                expected_config_revision: cfg
            }
        )),
        PanelReply::Accepted { .. }
    ));
    wait(2);
    assert!(!h.poll_selection_feather().unwrap());
    assert!(!h.state().selection_feather_pending);
    assert_eq!(h.state().doc_revision, rev);
    assert_eq!(h.snapshot().pixel_selection().shape, expected);
    // A panel replacement cancels a still-running/ready result and old lease.
    let state = h.state();
    assert!(matches!(
        h.panel(req(5, begin(&state, 8))),
        PanelReply::Accepted { .. }
    ));
    h.attach_panel().unwrap();
    wait(3);
    assert!(!h.poll_selection_feather().unwrap());
    assert_eq!(h.state().doc_revision, rev);
    assert_eq!(h.snapshot().pixel_selection().shape, expected);
    assert!(matches!(
        h.panel(req(6, begin(&state, 8))),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
}

#[test]
fn selection_modifier_is_frozen_at_down_and_each_shape_is_one_history_entry() {
    use sutu_native_host::CanvasCommand as Cmd;
    use Phase::*;
    let size = CanvasSize::new(520, 260).unwrap();
    let mut h = HostSession::new(Engine::new(9, size, Limits::default()), Backend::WinTab);
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    h.local_command(Cmd::Rectangle).unwrap();
    h.input(0, pt(1, 1, Down, 10., 10.), v).unwrap();
    h.input(0, pt(2, 1, Up, 30., 30.), v).unwrap();
    let first = h.snapshot().pixel_selection().shape;
    assert_eq!(h.state().undo, 1);
    // Shift at admission adds, even though Ctrl is held before Move/Up.
    h.set_selection_modifiers(true, false);
    h.input(0, pt(3, 2, Down, 20., 20.), v).unwrap();
    h.set_selection_modifiers(false, true);
    h.input(0, pt(4, 2, Move, 40., 40.), v).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, first);
    assert_eq!(h.state().undo, 1);
    h.input(0, pt(5, 2, Up, 40., 40.), v).unwrap();
    let union = h.snapshot().pixel_selection().shape;
    for p in [[15, 15], [25, 25], [35, 35]] {
        assert_eq!(union.coverage(p, size), 255);
    }
    assert_eq!(union.coverage([35, 15], size), 0);
    assert_eq!(h.state().undo, 2);
    // Ctrl now subtracts; a zero-area modifier click cannot discard the base.
    h.input(0, pt(6, 3, Down, 24., 24.), v).unwrap();
    h.input(0, pt(7, 3, Up, 24., 24.), v).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, union);
    assert_eq!(h.state().undo, 2);
    h.input(0, pt(8, 4, Down, 23., 23.), v).unwrap();
    h.input(0, pt(9, 4, Up, 27., 27.), v).unwrap();
    let subtracted = h.snapshot().pixel_selection().shape;
    assert_eq!(subtracted.coverage([25, 25], size), 0);
    assert_eq!(subtracted.coverage([15, 15], size), 255);
    assert_eq!(h.state().undo, 3);
    // The lasso intersects with the same frozen selection and preserves its hole.
    h.local_command(Cmd::Lasso).unwrap();
    h.set_selection_modifiers(true, true);
    h.input(0, pt(10, 5, Down, 20., 20.), v).unwrap();
    h.set_selection_modifiers(false, false);
    h.input(0, pt(11, 5, Move, 33., 20.), v).unwrap();
    h.input(0, pt(12, 5, Move, 33., 33.), v).unwrap();
    h.input(0, pt(13, 5, Move, 20., 33.), v).unwrap();
    h.input(0, pt(14, 5, Up, 20., 20.), v).unwrap();
    let intersected = h.snapshot().pixel_selection().shape;
    assert_eq!(intersected.coverage([21, 21], size), 255);
    assert_eq!(intersected.coverage([25, 25], size), 0);
    assert_eq!(intersected.coverage([15, 15], size), 0);
    assert_eq!(h.state().undo, 4);
    h.local_command(Cmd::Undo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, subtracted);
    h.local_command(Cmd::Redo).unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, intersected);
    let before = h.state().doc_revision;
    h.set_selection_modifiers(true, false);
    h.input(0, pt(15, 6, Down, 210., 210.), v).unwrap();
    h.input(0, pt(16, 6, Move, 220., 210.), v).unwrap();
    let generation = h.fence().unwrap();
    assert_ne!(generation, 0);
    assert_eq!(h.state().doc_revision, before);
    assert_eq!(h.snapshot().pixel_selection().shape, intersected);
    assert!(h.input(0, pt(17, 6, Up, 220., 220.), v).unwrap().is_none());
    assert_eq!(h.state().doc_revision, before);
    assert_eq!(h.snapshot().tile_count(), 0);
}

#[test]
fn lasso_capture_is_one_selection_transaction_and_keeps_paint_off() {
    use sutu_native_protocol::{CanvasTool, PanelAction, PanelReply, PanelRequest};
    use Phase::*;
    let mut h = HostSession::new(
        Engine::new(9, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
    );
    let lease = h.attach_panel().unwrap().panel_lease;
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    assert!(matches!(
        h.panel(PanelRequest {
            document: 9,
            panel_lease: lease,
            request_id: 1,
            action: PanelAction::SetTool {
                expected_config_revision: 0,
                tool: CanvasTool::LassoSelect
            }
        }),
        PanelReply::Accepted { .. }
    ));
    for (seq, phase, x, y) in [
        (1, Down, 250.5, 120.),
        (2, Move, 264.5, 120.),
        (3, Move, 264.5, 130.),
    ] {
        h.input(0, pt(seq, 1, phase, x, y), v).unwrap();
        assert!(h.selection_drag_active());
        assert_eq!(h.state().doc_revision, 0);
        assert!(h.preview_work().unwrap().is_none());
    }
    h.input(0, pt(4, 1, Up, 250.5, 130.), v).unwrap();
    let shape = h.snapshot().pixel_selection().shape;
    assert_eq!(shape.coverage([250, 125], h.snapshot().size()), 128);
    assert_eq!(shape.coverage([256, 125], h.snapshot().size()), 255);
    assert_eq!(h.state().doc_revision, 1);
    assert_eq!(h.state().undo, 1);
    assert_eq!(h.snapshot().tile_count(), 0);
    assert!(h.state().can_delete_selection);
    h.input(0, pt(5, 2, Down, 10., 10.), v).unwrap();
    h.fence().unwrap();
    assert_eq!(h.snapshot().pixel_selection().shape, shape);
}
