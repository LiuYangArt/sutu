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
    assert_eq!(prefix.stroke().reference().unwrap().points.len(), 1);
    assert_eq!(prefix.stroke().reference().unwrap().diameter, 16);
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
    assert_eq!(next.stroke().reference().unwrap().diameter, 16);
    assert_eq!(next.stroke().reference().unwrap().points.len(), 2);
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
    assert_eq!(fresh.stroke().reference().unwrap().diameter, 64);
    h.admit_input(1, event(2, Phase::Up, 250., 125.), viewport())
        .unwrap();
    assert!(!h.admits_preview(fresh.key()));
    let pending = h.preview_work().unwrap().unwrap();
    assert!(!pending.key().active);
    assert_eq!(pending.key().pending.unwrap().count, 1);
    assert_eq!(pending.stroke().reference().unwrap().diameter, 64);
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
    assert_eq!(prefix.strokes().len(), 2);
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert!(!h.admits_preview(prefix.key()));
    let rebased = h.preview_work().unwrap().unwrap();
    assert_eq!(rebased.key().revision, 1);
    assert_eq!(rebased.strokes().len(), 1);
    assert_eq!(prefix.stroke(), rebased.stroke());
    assert!(h.admits_preview(rebased.key()));
    assert_eq!(h.state().undo, 1);
}

#[test]
fn panned_canvas_geometry_agrees_with_fresh_pen_down_after_docking() {
    let placement = CanvasPlacement {
        screen_origin: [150., 90.],
        physical_extent: [320, 240],
        document_origin: [40., 20.],
        logical_zoom: 2.,
        dpi_scale: 1.5,
    };
    let a = CanvasGeometry::new(1, placement).unwrap();
    let b = a
        .update(CanvasPlacement {
            screen_origin: [390., 90.],
            ..placement
        })
        .unwrap();
    assert_eq!(a.render_parameters(), b.render_parameters());
    assert_eq!(a.render_parameters(), ([320, 240], [40., 20.], 3.));
    assert_ne!(a.revision(), b.revision());
    assert_eq!(a.update(placement).unwrap(), a);
    let mut h = host();
    let view = a.input_viewport();
    // Independently derive the sampled document pixel from the renderer's local
    // physical sample (61,31). Both placements must hit that same landmark.
    let (_, origin, zoom) = a.render_parameters();
    let landmark = [
        (origin[0] + 61. / zoom).floor() as u32,
        (origin[1] + 31. / zoom).floor() as u32,
    ];
    assert_eq!(landmark, [60, 30]);
    assert!(a.contains_screen([211., 121.]));
    h.admit_input(0, event(1, Phase::Down, 211., 121.), view)
        .unwrap();
    let prefix = h.preview_work().unwrap().unwrap();
    assert_eq!(
        [
            prefix.stroke().reference().unwrap().points[0].x,
            prefix.stroke().reference().unwrap().points[0].y
        ],
        landmark
    );
    // No canvas change on a panel-only toggle: keep the held session.
    let unchanged = a.update(placement).unwrap();
    h.admit_input(
        0,
        event(2, Phase::Move, 211., 121.),
        unchanged.input_viewport(),
    )
    .unwrap();
    assert!(h.preview_work().unwrap().is_some());
    h.admit_input(0, event(3, Phase::Up, 211., 121.), view)
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    let before = h.snapshot().rgba8(520 * 260 * 4).unwrap();
    assert_eq!(h.state().undo, 1);
    h.fence().unwrap();
    // Delayed old capture cannot create a new contact after geometry change.
    h.admit_input(0, event(4, Phase::Move, 211., 121.), b.input_viewport())
        .unwrap();
    h.admit_input(0, event(5, Phase::Up, 211., 121.), b.input_viewport())
        .unwrap();
    assert!(h.preview_work().unwrap().is_none());
    assert_eq!(h.state().undo, 1);
    assert!(!h.admits_preview(prefix.key()));
    assert_eq!(h.snapshot().rgba8(520 * 260 * 4).unwrap(), before);
    assert!(!b.contains_screen([211., 121.]));
    assert!(b.contains_screen([451., 121.]));
    h.admit_input(1, event(1, Phase::Down, 451., 121.), b.input_viewport())
        .unwrap();
    let new_prefix = h.preview_work().unwrap().unwrap();
    assert_eq!(
        [
            new_prefix.stroke().reference().unwrap().points[0].x,
            new_prefix.stroke().reference().unwrap().points[0].y
        ],
        landmark
    );
    assert_eq!(h.state().undo, 1);
    assert_eq!(h.snapshot().rgba8(520 * 260 * 4).unwrap(), before);
}

#[test]
fn geometry_rejects_invalid_scale_and_clips_new_downs() {
    let p = CanvasPlacement {
        screen_origin: [-200., 30.],
        physical_extent: [100, 100],
        document_origin: [0., 0.],
        logical_zoom: 1.,
        dpi_scale: 1.5,
    };
    let g = CanvasGeometry::new(7, p).unwrap();
    assert!(g.contains_screen([-200., 30.]));
    assert!(!g.contains_screen([-100., 30.]));
    assert!(!g.contains_screen([-201., 30.]));
    assert!(!g.contains_screen([-200., 130.]));
    assert_eq!(
        g.update(CanvasPlacement { dpi_scale: 0., ..p }),
        Err(GeometryError::InvalidTransform)
    );
    assert_eq!(
        g.update(CanvasPlacement {
            document_origin: [f32::NAN, 0.],
            ..p
        }),
        Err(GeometryError::InvalidTransform)
    );
}

#[test]
fn pending_preview_is_invalidated_even_when_predecessor_fails_without_revision_change() {
    let mut h = host();
    h.admit_input(0, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    h.admit_input(0, event(2, Phase::Up, 250., 125.), viewport())
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    let mut b = event(3, Phase::Down, 250., 125.);
    b.stroke_id = 2;
    h.admit_input(0, b, viewport()).unwrap();
    let combined = h.preview_work().unwrap().unwrap();
    assert_eq!(combined.strokes().len(), 2);
    assert_eq!(combined.key().pending.unwrap().first, 1);
    assert_eq!(
        h.complete_job(job.ticket(), Err(EngineError::InvalidCandidate))
            .unwrap(),
        Complete::Failed(EngineError::InvalidCandidate)
    );
    assert_eq!(h.state().doc_revision, 0);
    assert!(!h.admits_preview(combined.key()));
    let fresh = h.preview_work().unwrap().unwrap();
    assert_eq!(fresh.strokes().len(), 1);
    assert!(fresh.key().pending.is_none());
    assert_eq!(fresh.stroke(), combined.stroke());
}

#[test]
fn progressive_preview_accepts_nonregressing_held_prefix_but_never_a_new_session() {
    let mut h = host();
    let mut gate = LivePreviewGate::default();
    h.admit_input(0, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    let first = h.preview_key().unwrap();
    h.admit_input(0, event(2, Phase::Move, 251., 125.), viewport())
        .unwrap();
    h.admit_input(0, event(3, Phase::Move, 252., 125.), viewport())
        .unwrap();
    let latest = h.preview_key().unwrap();
    assert!(!h.admits_preview(first));
    assert!(gate.accept(Some(latest), first));
    assert!(gate.accept(Some(latest), latest));
    assert!(!gate.accept(Some(latest), first));
    assert!(!gate.accept(Some(latest), latest));
    h.admit_input(0, event(4, Phase::Up, 253., 125.), viewport())
        .unwrap();
    let ended = h.preview_key().unwrap();
    assert!(!gate.accept(Some(ended), latest));
    assert!(gate.accept(Some(ended), ended));
    h.fence().unwrap();
    assert!(!gate.accept(h.preview_key(), ended));
    h.admit_input(1, event(1, Phase::Down, 250., 125.), viewport())
        .unwrap();
    assert!(!gate.accept(h.preview_key(), first));
}

#[test]
fn close_waits_for_last_admitted_up_and_exact_recovery_with_retry_cancel() {
    let mut h = host();
    let mut d = Durability::new(7, 0);
    let mut guard = CloseGuard::new(7, 0);
    h.input(0, event(1, Phase::Down, 240., 100.), viewport())
        .unwrap();
    assert!(matches!(
        h.input(0, event(2, Phase::Up, 250., 100.), viewport())
            .unwrap(),
        Some(Complete::Published(1))
    ));
    d.committed(1).unwrap();
    let old = d.begin_recovery(1, 1).unwrap();

    h.admit_input(0, event(3, Phase::Down, 300., 180.), viewport())
        .unwrap();
    h.admit_input(0, event(4, Phase::Up, 310., 180.), viewport())
        .unwrap();
    let last = h.dispatch_next().unwrap().unwrap();
    assert!(guard.request());
    h.fence().unwrap();
    assert!(!guard.request());
    assert!(!guard.admits_input());
    guard.observe(d.status(), h.state().drawing, false).unwrap();
    assert_eq!(guard.state(), CloseState::Settling);
    assert!(matches!(
        h.complete_job(last.ticket(), rasterize_cpu(&last)).unwrap(),
        Complete::Published(2)
    ));
    d.committed(2).unwrap();
    let final_pixels = h.snapshot().rgba8(520 * 260 * 4).unwrap();
    assert_eq!(h.state().undo, 2);
    guard.observe(d.status(), h.state().drawing, false).unwrap();
    assert_eq!(guard.state(), CloseState::Choose { revision: 2 });
    assert!(guard.keep_recovery());
    d.recovery_done(old, Some((7, 1))).unwrap();
    guard.observe(d.status(), h.state().drawing, false).unwrap();
    assert_eq!(guard.state(), CloseState::Recovering { revision: 2 });
    assert_eq!(d.status().saved, None);
    let failed = d.begin_recovery(2, 2).unwrap();
    d.recovery_done(failed, None).unwrap();
    guard.observe(d.status(), h.state().drawing, true).unwrap();
    assert_eq!(guard.state(), CloseState::RecoveryFailed { revision: 2 });
    assert!(guard.cancel());
    assert!(guard.admits_input());
    assert_eq!(h.state().undo, 2);
    assert_eq!(h.snapshot().rgba8(520 * 260 * 4).unwrap(), final_pixels);
    // A new, valid contact can be admitted after cancelling exit. Fence it
    // before Up to preserve the final revision and exercise Retry.
    h.admit_input(h.generation(), event(5, Phase::Down, 50., 50.), viewport())
        .unwrap();
    assert!(h.state().drawing);
    h.fence().unwrap();
    assert!(!h.state().drawing);
    assert!(guard.request());
    guard.observe(d.status(), false, false).unwrap();
    assert!(guard.keep_recovery());
    guard.observe(d.status(), false, true).unwrap();
    assert_eq!(guard.state(), CloseState::RecoveryFailed { revision: 2 });
    assert!(guard.keep_recovery());
    let retry = d.begin_recovery(3, 2).unwrap();
    guard.observe(d.status(), false, false).unwrap();
    assert_eq!(guard.state(), CloseState::Recovering { revision: 2 });
    d.recovery_done(retry, Some((7, 2))).unwrap();
    guard.observe(d.status(), false, false).unwrap();
    assert_eq!(guard.state(), CloseState::Ready { revision: 2 });
    assert_eq!(d.status().saved, None);
    assert!(!guard.cancel());
}

#[test]
fn untouched_and_saved_close_without_a_recovery_prompt() {
    for revision in [0, 42] {
        let d = Durability::new(7, revision);
        let mut guard = CloseGuard::new(7, revision);
        assert!(guard.request());
        guard.observe(d.status(), false, false).unwrap();
        assert_eq!(guard.state(), CloseState::Ready { revision });
    }
    let mut d = Durability::new(7, 0);
    d.committed(1).unwrap();
    let t = d.begin_save(1, 1).unwrap();
    d.save_done(t, Some((7, 1, 0))).unwrap();
    let mut guard = CloseGuard::new(7, 0);
    guard.request();
    guard.observe(d.status(), false, false).unwrap();
    assert_eq!(guard.state(), CloseState::Ready { revision: 1 });
}

#[test]
fn close_rejects_changed_document_or_revision_after_decision() {
    let mut d = Durability::new(7, 0);
    d.committed(1).unwrap();
    let mut guard = CloseGuard::new(7, 0);
    guard.request();
    guard.observe(d.status(), false, false).unwrap();
    assert!(guard.keep_recovery());
    assert!(guard
        .observe(Durability::new(8, 1).status(), false, false)
        .is_err());
    d.committed(2).unwrap();
    assert!(guard.observe(d.status(), false, false).is_err());
    assert_ne!(guard.state(), CloseState::Ready { revision: 2 });
}

#[test]
fn close_failed_accepted_edit_cannot_be_mistaken_for_untouched_canvas() {
    let d = Durability::new(7, 0);
    let mut guard = CloseGuard::new(7, 0);
    guard.request();
    assert!(guard.fail_edit(d.status(), false));
    guard.observe(d.status(), false, false).unwrap();
    assert_eq!(guard.state(), CloseState::EditFailed { revision: 0 });
    assert!(!guard.keep_recovery());
    assert!(guard.cancel());
    assert!(guard.admits_input());
}

#[test]
fn long_lived_panel_can_continue_after_bounded_replay_window_without_reexecuting_retired_id() {
    let mut h = host();
    let lease = h.attach_panel().unwrap().panel_lease;
    let first = req(
        lease,
        1,
        PanelAction::SetBrushSize {
            expected_config_revision: 0,
            diameter: 32,
        },
    );
    let accepted = h.panel(first.clone());
    assert!(matches!(accepted, PanelReply::Accepted { .. }));
    assert_eq!(h.panel(first.clone()), accepted);
    for id in 2..=2050 {
        assert!(matches!(
            h.panel(req(lease, id, PanelAction::Inspect)),
            PanelReply::Accepted { .. }
        ));
    }
    assert!(matches!(
        h.panel(first),
        PanelReply::Rejected {
            error: PanelError::RequestIdReused,
            ..
        }
    ));
    assert_eq!(h.state().brush_size, 32);
    assert!(matches!(
        h.panel(req(
            lease,
            2051,
            PanelAction::SetBrushSize {
                expected_config_revision: 1,
                diameter: 48
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let replacement = h.attach_panel().unwrap();
    assert!(matches!(
        h.panel(req(replacement.panel_lease, 1, PanelAction::Inspect)),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().brush_size, 48);
}

#[test]
fn panel_command_rejected_while_closing_is_not_replayed_as_new_edit_after_cancel() {
    let mut host = host();
    let lease = host.attach_panel().unwrap().panel_lease;
    let request = req(
        lease,
        1,
        PanelAction::SetBrushSize {
            expected_config_revision: 0,
            diameter: 48,
        },
    );
    let rejected = host.panel_gated(request.clone(), false);
    assert!(matches!(
        rejected,
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    assert_eq!(host.panel(request), rejected);
    assert_eq!(host.state().brush_size, 16);
    assert!(matches!(
        host.panel(req(
            lease,
            2,
            PanelAction::SetBrushSize {
                expected_config_revision: 0,
                diameter: 48
            }
        )),
        PanelReply::Accepted { .. }
    ));
}

#[test]
fn layer_owner_commands_are_versioned_and_held_contact_never_retargets() {
    use sutu_native_protocol::PanelLayerEdit;
    let mut h = host();
    let lease = h.attach_panel().unwrap().panel_lease;
    assert!(matches!(
        h.panel(req(
            lease,
            1,
            PanelAction::LayerAdd {
                expected_doc_revision: 0,
                expected_layer_view_revision: 0,
                name: "Top".into()
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let s = h.state();
    let top = s.active_layer;
    assert_eq!(
        (s.doc_revision, s.layer_count, s.layer_view_revision),
        (1, 2, 1)
    );
    assert!(matches!(
        h.panel(req(
            lease,
            2,
            PanelAction::LayerEdit {
                expected_doc_revision: 1,
                expected_layer_view_revision: 1,
                layer: top,
                edit: PanelLayerEdit::Locked { value: true }
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let s = h.state();
    assert!(!s.layer_editable);
    assert_eq!(s.doc_revision, 2);
    // The held contact on the locked layer must be consumed, not redirected
    // into the base layer after a panel selection or external callback.
    assert_eq!(
        h.input(0, event(1, Phase::Down, 12., 12.), viewport())
            .unwrap(),
        None
    );
    assert!(h.state().drawing);
    assert!(h.preview_key().is_none());
    assert!(matches!(
        h.panel(req(
            lease,
            3,
            PanelAction::LayerSelect {
                expected_doc_revision: 2,
                expected_layer_view_revision: 2,
                layer: LayerId::BASE.get()
            }
        )),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    assert_eq!(
        h.input(0, event(2, Phase::Move, 13., 12.), viewport())
            .unwrap(),
        None
    );
    assert_eq!(
        h.input(0, event(3, Phase::Up, 14., 12.), viewport())
            .unwrap(),
        None
    );
    assert!(!h.state().drawing);
    assert_eq!(h.snapshot().total_tile_count(), 0);
    assert!(matches!(
        h.panel(req(
            lease,
            4,
            PanelAction::LayerSelect {
                expected_doc_revision: 2,
                expected_layer_view_revision: 2,
                layer: LayerId::BASE.get()
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().doc_revision, 2);
    assert_eq!(h.state().layer_view_revision, 3);
    assert!(matches!(
        h.panel(req(
            lease,
            5,
            PanelAction::LayerSelect {
                expected_doc_revision: 2,
                expected_layer_view_revision: 2,
                layer: top
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    h.input(0, event(4, Phase::Down, 12., 12.), viewport())
        .unwrap();
    assert!(matches!(
        h.panel(req(
            lease,
            6,
            PanelAction::LayerSelect {
                expected_doc_revision: 2,
                expected_layer_view_revision: 3,
                layer: top
            }
        )),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    assert_eq!(
        h.input(0, event(5, Phase::Up, 13., 12.), viewport())
            .unwrap(),
        Some(Complete::Published(3))
    );
    let root = h.snapshot();
    assert_ne!(
        root.for_layer(LayerId::BASE)
            .unwrap()
            .pixel(12, 12)
            .unwrap(),
        [0; 4]
    );
    assert_eq!(
        root.for_layer(LayerId::from_raw(top).unwrap())
            .unwrap()
            .pixel(12, 12)
            .unwrap(),
        [0; 4]
    );
    assert_eq!(h.state().undo, 3);
}

#[test]
fn layer_page_is_bounded_cached_and_stale_page_actions_do_not_execute() {
    use sutu_native_protocol::{
        write_frame, PanelUpdate, LAYER_DISPLAY_NAME_BYTES, LAYER_PAGE_SIZE,
    };
    let mut e = Engine::new(7, CanvasSize::new(32, 32).unwrap(), Limits::default());
    for _ in 0..20 {
        e.add_raster_layer("\"".repeat(256)).unwrap();
    }
    let mut h = HostSession::new(e, Backend::WinTab);
    let initial = h.attach_panel().unwrap();
    assert_eq!(initial.layer_page_start, 16);
    assert!(initial
        .layer_rows
        .iter()
        .any(|row| row.id == initial.active_layer));
    assert!(matches!(
        h.panel(req(
            initial.panel_lease,
            1,
            PanelAction::LayerPage {
                expected_doc_revision: 20,
                expected_layer_view_revision: 0,
                start: 0
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let first = h.state();
    assert_eq!(first.layer_count, 21);
    assert_eq!(first.layer_rows.len(), LAYER_PAGE_SIZE);
    assert!(first
        .layer_rows
        .iter()
        .all(|v| v.display_name.len() <= LAYER_DISPLAY_NAME_BYTES));
    assert!(std::sync::Arc::ptr_eq(
        &first.layer_rows,
        &h.state().layer_rows
    ));
    let mut bytes = Vec::new();
    write_frame(
        &mut bytes,
        &PanelUpdate::Reply {
            request_id: 1,
            reply: PanelReply::Accepted {
                state: first.clone(),
            },
        },
    )
    .unwrap();
    assert!(bytes.len() <= 4096 + 4);
    let lease = first.panel_lease;
    assert!(matches!(
        h.panel(req(
            lease,
            2,
            PanelAction::LayerPage {
                expected_doc_revision: 20,
                expected_layer_view_revision: 1,
                start: 16
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let page = h.state();
    assert_eq!(
        (
            page.layer_page_start,
            page.layer_rows.len(),
            page.doc_revision,
            page.layer_view_revision
        ),
        (16, 5, 20, 2)
    );
    assert!(matches!(
        h.panel(req(
            lease,
            3,
            PanelAction::LayerSelect {
                expected_doc_revision: 20,
                expected_layer_view_revision: 0,
                layer: 1
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    let second = h.attach_panel().unwrap();
    assert_eq!(second.layer_page_start, 16);
    assert_eq!(second.active_layer, page.active_layer);
    assert!(matches!(
        h.panel(req(
            lease,
            4,
            PanelAction::LayerPage {
                expected_doc_revision: 20,
                expected_layer_view_revision: 1,
                start: 0
            }
        )),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
}

#[test]
fn active_layer_page_follows_selection_and_history_but_not_manual_navigation() {
    use sutu_native_protocol::PanelLayerEdit;
    let mut e = Engine::new(7, CanvasSize::new(32, 32).unwrap(), Limits::default());
    for _ in 0..8 {
        e.add_raster_layer("Layer".into()).unwrap();
    }
    let mut h = HostSession::new(e, Backend::WinTab);
    let lease = h.attach_panel().unwrap().panel_lease;
    let active = h.state().active_layer;
    assert_eq!(h.state().layer_page_start, 8);
    let mut id = 0;
    let mut send = |h: &mut HostSession, action| {
        id += 1;
        assert!(matches!(
            h.panel(req(lease, id, action)),
            PanelReply::Accepted { .. }
        ));
    };
    send(
        &mut h,
        PanelAction::LayerPage {
            expected_doc_revision: 8,
            expected_layer_view_revision: 0,
            start: 0,
        },
    );
    assert_eq!(h.state().layer_page_start, 0);
    send(
        &mut h,
        PanelAction::LayerSelect {
            expected_doc_revision: 8,
            expected_layer_view_revision: 1,
            layer: active,
        },
    );
    assert_eq!(h.state().layer_page_start, 8);
    assert_eq!(h.state().undo, 8);
    send(
        &mut h,
        PanelAction::LayerEdit {
            expected_doc_revision: 8,
            expected_layer_view_revision: 2,
            layer: active,
            edit: PanelLayerEdit::MoveTo { index: 7 },
        },
    );
    assert_eq!(h.state().layer_page_start, 0);
    assert_eq!(h.state().active_layer, active);
    send(
        &mut h,
        PanelAction::Undo {
            expected_doc_revision: 9,
        },
    );
    assert_eq!(h.state().layer_page_start, 8);
    send(
        &mut h,
        PanelAction::Redo {
            expected_doc_revision: 10,
        },
    );
    assert_eq!(h.state().layer_page_start, 0);
    send(
        &mut h,
        PanelAction::LayerSelect {
            expected_doc_revision: 11,
            expected_layer_view_revision: 3,
            layer: 1,
        },
    );
    assert_eq!(h.state().active_layer, 1);
    assert_eq!(h.state().layer_page_start, 0);
}

#[cfg(windows)]
#[test]
fn wintab_owner_uses_physical_geometry_and_never_admits_old_or_mixed_source() {
    use sutu_native_host::windows_capture::{NativeInputBackend, PointerOwner, PointerOwnerError};
    assert_eq!(NativeInputBackend::WinTab.source(), Backend::WinTab);
    assert_eq!(NativeInputBackend::Pointer.source(), Backend::PointerEvent);
    let mut h = host();
    let mut owner = PointerOwner::new(h.generation());
    let mut geometry = CanvasGeometry::new(
        1,
        CanvasPlacement {
            screen_origin: [-800., 100.],
            physical_extent: [400, 300],
            document_origin: [20., 30.],
            logical_zoom: 1.,
            dpi_scale: 1.5,
        },
    )
    .unwrap();
    // Outside the actual client even though inside the larger document.
    let outside = event(1, Phase::Down, -399., 175.);
    let entered = event(2, Phase::Move, -650., 175.);
    let up = event(3, Phase::Up, -650., 175.);
    assert_eq!(
        owner
            .accept_wintab(&mut h, 0, vec![outside, entered, up], &mut geometry)
            .unwrap(),
        3
    );
    assert!(h.dispatch_next().unwrap().is_none());
    assert!(!h.state().drawing);
    let down = event(4, Phase::Down, -650., 175.);
    let mut other = event(5, Phase::Move, -620., 175.);
    other.source = Backend::PointerEvent;
    assert_eq!(
        owner.accept_wintab(&mut h, 0, vec![down.clone(), other], &mut geometry),
        Err(PointerOwnerError::WrongBackend)
    );
    assert!(!h.state().drawing);
    assert!(h.dispatch_next().unwrap().is_none());
    owner.fence_to(&mut h, 1).unwrap();
    assert_eq!(
        owner
            .accept_wintab(&mut h, 0, vec![down], &mut geometry)
            .unwrap(),
        0
    );
    owner
        .accept_wintab(
            &mut h,
            1,
            vec![
                event(6, Phase::Down, -650., 175.),
                event(7, Phase::Move, -620., 175.),
                event(8, Phase::Up, -620., 175.),
            ],
            &mut geometry,
        )
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_ne!(h.snapshot().pixel(120, 80).unwrap(), [0; 4]);
    assert_ne!(h.snapshot().pixel(140, 80).unwrap(), [0; 4]);
    assert_eq!(h.snapshot().pixel(300, 80).unwrap(), [0; 4]);
    assert_eq!(h.state().undo, 1);
}

#[test]
fn round_recipe_and_subpixel_samples_are_frozen_until_next_contact() {
    use sutu_native_engine::brush::{BrushPhase, BrushRecipe, PressureLut, RoundBrushSettings};
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            color: [30, 40, 210],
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
    let lease = h.attach_panel().unwrap().panel_lease;
    let mut down = event(1, Phase::Down, 245.25, 125.5);
    down.pressure_0_1 = 0.25;
    down.rotation_deg = 270.;
    h.admit_input(0, down, viewport()).unwrap();
    let initial = h.preview_work().unwrap().unwrap();
    let round = initial.stroke().round().unwrap();
    assert_eq!(round.first_sample().unwrap().position, [245.25, 125.5]);
    assert_eq!(round.first_sample().unwrap().pressure, 0.25);
    assert_eq!(round.first_sample().unwrap().tilt_deg, [25., -10.]);
    assert_eq!(round.first_sample().unwrap().rotation_deg, 270.);
    assert_eq!(round.first_sample().unwrap().time_us, 1000);
    assert_eq!(round.first_sample().unwrap().phase, BrushPhase::Down);
    assert_eq!(round.recipe().settings().size_px, 20.);
    assert!(round.dabs(Limits::default()).unwrap().is_empty());
    assert!(matches!(
        h.panel(req(
            lease,
            1,
            PanelAction::SetBrushSize {
                expected_config_revision: 0,
                diameter: 40
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().brush_size, 40);
    h.admit_input(0, event(2, Phase::Move, 260.75, 125.5), viewport())
        .unwrap();
    let held = h.preview_work().unwrap().unwrap();
    assert_eq!(
        held.stroke().round().unwrap().recipe().settings().size_px,
        20.
    );
    h.admit_input(0, event(3, Phase::Up, 260.75, 125.5), viewport())
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(
        job.stroke()
            .unwrap()
            .round()
            .unwrap()
            .recipe()
            .settings()
            .size_px,
        20.
    );
    assert_eq!(
        job.stroke()
            .unwrap()
            .round()
            .unwrap()
            .last_sample()
            .unwrap()
            .phase,
        BrushPhase::Up
    );
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    assert_ne!(h.snapshot().pixel(255, 125).unwrap(), [0; 4]);
    let mut fresh = event(4, Phase::Down, 20., 20.);
    fresh.stroke_id = 2;
    h.admit_input(0, fresh, viewport()).unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .settings()
            .size_px,
        40.
    );
    h.fence().unwrap();
    assert_eq!(h.state().undo, 1);
}

#[test]
fn round_panel_edits_are_versioned_and_preserve_frozen_recipe_and_lut() {
    use sutu_native_engine::brush::{
        BrushRecipe, DabRecoveryMode, PressureLut, RoundBrushSettings,
    };
    use sutu_native_protocol::{RoundBrushEdit as Edit, RoundBrushState};
    let lut = PressureLut::from_samples(vec![0., 0.15, 0.8, 1.]).unwrap();
    let original = BrushRecipe::round_v1(RoundBrushSettings::default(), lut.clone())
        .unwrap()
        .with_dab_recovery(DabRecoveryMode::NativeFallback);
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        original.clone(),
    );
    let initial = h.attach_panel().unwrap();
    assert_eq!(
        initial.round_brush,
        Some(RoundBrushState {
            spacing_percent: 25,
            flow_percent: 100,
            opacity_percent: 100,
            hardness_percent: 100,
            roundness_percent: 100,
            angle_degrees: 0,
            rgb: [0; 3],
            pressure_size: false,
            pressure_flow: false,
            pressure_opacity: true,
            buildup: false,
            transparent_erase: false,
            smoothing_basic: false,
            smoothing_available: false,
            static_tip: false,
        })
    );
    let lease = initial.panel_lease;
    let action = |revision, edit| PanelAction::EditRoundBrush {
        expected_config_revision: revision,
        edit,
    };
    h.admit_input(0, event(1, Phase::Down, 100., 100.), viewport())
        .unwrap();
    let edits = [
        Edit::Spacing { percent: 40 },
        Edit::Flow { percent: 80 },
        Edit::Opacity { percent: 60 },
        Edit::Hardness { percent: 70 },
        Edit::Color { rgb: [210, 40, 30] },
        Edit::PressureSize { enabled: true },
        Edit::PressureFlow { enabled: true },
        Edit::PressureOpacity { enabled: false },
        Edit::Buildup { enabled: true },
    ];
    for (rev, edit) in edits.into_iter().enumerate() {
        let cmd = req(lease, rev as u64 + 1, action(rev as u64, edit));
        let reply = h.panel(cmd.clone());
        assert!(matches!(reply, PanelReply::Accepted { .. }));
        assert_eq!(h.panel(cmd), reply);
        assert_eq!(h.state().config_revision, rev as u64 + 1);
        assert_eq!(h.state().doc_revision, 0);
        assert_eq!(h.state().undo, 0);
    }
    let expected = RoundBrushState {
        spacing_percent: 40,
        flow_percent: 80,
        opacity_percent: 60,
        hardness_percent: 70,
        roundness_percent: 100,
        angle_degrees: 0,
        rgb: [210, 40, 30],
        pressure_size: true,
        pressure_flow: true,
        pressure_opacity: false,
        buildup: true,
        transparent_erase: false,
        smoothing_basic: false,
        smoothing_available: false,
        static_tip: false,
    };
    assert_eq!(h.state().round_brush, Some(expected));
    assert!(matches!(
        h.panel(req(lease, 10, action(9, Edit::Opacity { percent: 60 }))),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().config_revision, 9);
    for (id, edit) in [
        (11, Edit::Spacing { percent: 0 }),
        (12, Edit::Spacing { percent: 1001 }),
        (13, Edit::Flow { percent: 101 }),
        (14, Edit::Opacity { percent: 101 }),
        (15, Edit::Hardness { percent: 101 }),
    ] {
        assert!(matches!(
            h.panel(req(lease, id, action(9, edit))),
            PanelReply::Rejected {
                error: PanelError::Rejected,
                ..
            }
        ));
    }
    assert!(matches!(
        h.panel(req(lease, 16, action(8, Edit::Color { rgb: [1, 2, 3] }))),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert_eq!(h.state().round_brush, Some(expected));
    for (id, rev, edit) in [
        (18, 9, Edit::Roundness { percent: 0 }),
        (19, 9, Edit::Angle { degrees: 361 }),
    ] {
        assert!(matches!(
            h.panel(req(lease, id, action(rev, edit))),
            PanelReply::Rejected { .. }
        ));
    }
    assert!(matches!(
        h.panel(req(lease, 20, action(9, Edit::Roundness { percent: 42 }))),
        PanelReply::Accepted { .. }
    ));
    assert!(matches!(
        h.panel(req(lease, 21, action(10, Edit::Angle { degrees: 35 }))),
        PanelReply::Accepted { .. }
    ));
    let expected = RoundBrushState {
        roundness_percent: 42,
        angle_degrees: 35,
        ..expected
    };
    assert_eq!(h.state().round_brush, Some(expected));
    h.admit_input(0, event(2, Phase::Move, 120., 100.), viewport())
        .unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe(),
        &original
    );
    let replacement = h.attach_panel().unwrap();
    assert_eq!(replacement.round_brush, Some(expected));
    assert!(matches!(
        h.panel(req(lease, 22, action(11, Edit::Flow { percent: 30 }))),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
    h.admit_input(0, event(3, Phase::Up, 120., 100.), viewport())
        .unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(job.stroke().unwrap().round().unwrap().recipe(), &original);
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(1)
    );
    let mut down = event(4, Phase::Down, 300., 100.);
    down.stroke_id = 2;
    let mut next = event(5, Phase::Move, 330., 100.);
    next.stroke_id = 2;
    let mut up = event(6, Phase::Up, 330., 100.);
    up.stroke_id = 2;
    h.admit_input(0, down, viewport()).unwrap();
    h.admit_input(0, next, viewport()).unwrap();
    let work = h.preview_work().unwrap().unwrap();
    let recipe = work.stroke().round().unwrap().recipe();
    assert_eq!(recipe.pressure_lut().samples(), lut.samples());
    assert_eq!(recipe.tip_roundness(), 0.42);
    assert!((recipe.tip_angle().to_degrees() - 35.).abs() < 1e-10);
    assert_eq!(recipe.dab_recovery(), DabRecoveryMode::NativeFallback);
    assert_eq!(
        recipe.settings(),
        RoundBrushSettings {
            spacing: 0.4,
            flow: 0.8,
            opacity: 0.6,
            hardness: 0.7,
            color: [210, 40, 30],
            pressure_size: true,
            pressure_flow: true,
            pressure_opacity: false,
            buildup: true,
            ..RoundBrushSettings::default()
        }
    );
    h.admit_input(0, up, viewport()).unwrap();
    let job = h.dispatch_next().unwrap().unwrap();
    assert_eq!(job.stroke().unwrap().round().unwrap().recipe(), recipe);
    assert_eq!(
        h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
        Complete::Published(2)
    );
    let old = h.snapshot().pixel(110, 100).unwrap();
    let new = h.snapshot().pixel(310, 100).unwrap();
    assert_eq!(&old[0..3], &[0, 0, 0]);
    assert!(old[3] > 0);
    assert!(new[0] > new[1] && new[1] > new[2] && new[3] > 0 && new[3] <= 153);
    assert_eq!(h.state().undo, 2);
    let mut reference = host();
    let l = reference.attach_panel().unwrap().panel_lease;
    assert!(reference.state().round_brush.is_none());
    assert!(matches!(
        reference.panel(req(l, 1, action(0, Edit::Opacity { percent: 50 }))),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
    assert_eq!(reference.state().config_revision, 0);
}

#[test]
fn pointer_basic_smoothing_is_frozen_by_recipe_and_logical_geometry() {
    use sutu_native_engine::brush::{
        BrushRecipe, DabRecoveryMode, PressureLut, RoundBrushSettings,
    };
    use sutu_native_protocol::RoundBrushEdit;
    let recipe = BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())
        .unwrap()
        .with_dab_recovery(DabRecoveryMode::Standard);
    let make = || Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default());
    let make_action = |revision, enabled| PanelAction::EditRoundBrush {
        expected_config_revision: revision,
        edit: RoundBrushEdit::BasicSmoothing { enabled },
    };
    let mut host = HostSession::new_round(make(), Backend::PointerEvent, recipe.clone());
    let state = host.attach_panel().unwrap();
    assert!(state.round_brush.unwrap().smoothing_available);
    assert!(!state.round_brush.unwrap().smoothing_basic);
    host.set_smoothing_geometry(2.).unwrap();
    assert!(matches!(
        host.panel(req(state.panel_lease, 1, make_action(0, true))),
        PanelReply::Accepted { .. }
    ));
    let mk = |id, stroke, phase, x, y| {
        let mut p = event(id, phase, x, y);
        p.source = Backend::PointerEvent;
        p.stroke_id = stroke;
        p
    };
    host.admit_input(0, mk(1, 1, Phase::Down, 100., 100.), viewport())
        .unwrap();
    assert!(matches!(
        host.panel(req(state.panel_lease, 2, make_action(1, false))),
        PanelReply::Accepted { .. }
    ));
    host.admit_input(0, mk(2, 1, Phase::Move, 120., 100.), viewport())
        .unwrap();
    let prefix = host.preview_work().unwrap().unwrap();
    let frozen = prefix.stroke().round().unwrap();
    assert_eq!(frozen.recipe().basic_smoothing_scale(), Some(0.5));
    assert!(!host.state().round_brush.unwrap().smoothing_basic);
    host.admit_input(0, mk(3, 1, Phase::Up, 130., 100.), viewport())
        .unwrap();
    let job = host.dispatch_next().unwrap().unwrap();
    assert_eq!(
        job.stroke().unwrap().round().unwrap().recipe(),
        frozen.recipe()
    );
    assert_eq!(
        host.complete_job(job.ticket(), rasterize_cpu(&job))
            .unwrap(),
        Complete::Published(1)
    );
    host.admit_input(0, mk(4, 2, Phase::Down, 200., 100.), viewport())
        .unwrap();
    assert_eq!(
        host.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .basic_smoothing_scale(),
        None
    );
    host.fence().unwrap();
    host.set_smoothing_geometry(1.).unwrap();
    assert!(matches!(
        host.panel(req(state.panel_lease, 3, make_action(2, true))),
        PanelReply::Accepted { .. }
    ));
    host.admit_input(1, mk(5, 3, Phase::Down, 250., 100.), viewport())
        .unwrap();
    assert_eq!(
        host.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .basic_smoothing_scale(),
        Some(1.)
    );
    let mut wintab = HostSession::new_round(
        make(),
        Backend::WinTab,
        recipe.with_basic_smoothing(Some(1.)).unwrap(),
    );
    let lease = wintab.attach_panel().unwrap().panel_lease;
    assert!(!wintab.state().round_brush.unwrap().smoothing_available);
    assert!(!wintab.state().round_brush.unwrap().smoothing_basic);
    assert!(matches!(
        wintab.panel(req(lease, 1, make_action(0, true))),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
}

#[test]
fn static_tip_panel_state_disables_hardness_and_preserves_frozen_asset() {
    use sutu_native_engine::brush::{
        BrushRecipe, PressureLut, RoundBrushSettings, StaticTip, TipTexture,
    };
    use sutu_native_protocol::RoundBrushEdit as Edit;
    let asset = TipTexture::new(5, 3, vec![255; 15]).unwrap();
    let recipe = BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())
        .unwrap()
        .with_static_tip(Some(StaticTip::new(asset.clone(), 0.5, 0.2).unwrap()));
    let mut host = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let state = host.attach_panel().unwrap();
    assert!(state.round_brush.unwrap().static_tip);
    host.admit_input(0, event(1, Phase::Down, 100., 100.), viewport())
        .unwrap();
    let edit = |id, edit| {
        req(
            state.panel_lease,
            id,
            PanelAction::EditRoundBrush {
                expected_config_revision: 0,
                edit,
            },
        )
    };
    assert!(matches!(
        host.panel(edit(1, Edit::Hardness { percent: 50 })),
        PanelReply::Rejected { .. }
    ));
    assert_eq!(host.state().config_revision, 0);
    assert!(matches!(
        host.panel(edit(2, Edit::Flow { percent: 50 })),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(host.state().config_revision, 1);
    let held = host.preview_work().unwrap().unwrap();
    let held = held.stroke().round().unwrap().recipe();
    assert_eq!(held.settings().flow, 1.);
    assert!(held.static_tip().unwrap().texture().same_asset(&asset));
    host.fence().unwrap();
    let mut fresh = event(2, Phase::Down, 20., 20.);
    fresh.stroke_id = 2;
    host.admit_input(1, fresh, viewport()).unwrap();
    let held = host.preview_work().unwrap().unwrap();
    let held = held.stroke().round().unwrap().recipe();
    assert_eq!(held.settings().flow, 0.5);
    assert!(held.static_tip().unwrap().texture().same_asset(&asset));
}

#[test]
fn layer_blend_panel_command_is_versioned_undoable_and_never_retargets() {
    use sutu_native_protocol::{PanelBlendMode, PanelLayerEdit};
    let mut h = host();
    let lease = h.attach_panel().unwrap().panel_lease;
    let edit = |doc, view, value| PanelAction::LayerEdit {
        expected_doc_revision: doc,
        expected_layer_view_revision: view,
        layer: 1,
        edit: PanelLayerEdit::Blend { value },
    };
    assert!(matches!(
        h.panel(req(lease, 1, edit(0, 0, PanelBlendMode::Multiply))),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().layer_rows[0].blend, PanelBlendMode::Multiply);
    assert_eq!(
        h.snapshot().layer_info().next().unwrap().blend,
        LayerBlend::Multiply
    );
    assert_eq!(h.state().undo, 1);
    assert!(matches!(
        h.panel(req(lease, 2, edit(0, 0, PanelBlendMode::Screen))),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    h.input(0, event(1, Phase::Down, 12., 12.), viewport())
        .unwrap();
    assert!(matches!(
        h.panel(req(lease, 3, edit(1, 1, PanelBlendMode::Overlay))),
        PanelReply::Rejected {
            error: PanelError::Busy,
            ..
        }
    ));
    h.fence().unwrap();
    assert_eq!(h.state().layer_rows[0].blend, PanelBlendMode::Multiply);
    assert!(matches!(
        h.panel(req(
            lease,
            4,
            PanelAction::Undo {
                expected_doc_revision: 1
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().layer_rows[0].blend, PanelBlendMode::Normal);
    assert!(matches!(
        h.panel(req(
            lease,
            5,
            PanelAction::Redo {
                expected_doc_revision: 2
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().layer_rows[0].blend, PanelBlendMode::Multiply);
}

#[test]
fn explicit_dont_save_waits_for_admitted_edit_but_does_not_require_file_or_recovery() {
    let mut d = Durability::new(7, 0);
    let mut guard = CloseGuard::new(7, 0);
    assert!(guard.request());
    assert!(!guard.discard());
    d.committed(1).unwrap();
    guard.observe(d.status(), false, false).unwrap();
    assert_eq!(guard.state(), CloseState::Choose { revision: 1 });
    assert!(guard.cancel());
    assert!(guard.admits_input());
    assert!(guard.request());
    guard.observe(d.status(), false, false).unwrap();
    assert!(guard.discard());
    assert_eq!(guard.state(), CloseState::Ready { revision: 1 });
    assert_eq!(d.status().saved, None);
    assert_eq!(d.status().recoverable, None);
}

#[test]
fn owner_can_continue_painting_past_the_request_receipt_budget() {
    let mut h = HostSession::new(
        Engine::new(
            7,
            CanvasSize::new(520, 260).unwrap(),
            Limits {
                max_requests: 4,
                ..Default::default()
            },
        ),
        Backend::WinTab,
    );
    for i in 0..16u64 {
        let x = 20. + 25. * i as f32;
        let mut down = event(2 * i + 1, Phase::Down, x, 50.);
        down.stroke_id = i + 1;
        let mut up = event(2 * i + 2, Phase::Up, x, 50.);
        up.stroke_id = i + 1;
        h.input(0, down, viewport()).unwrap();
        assert_eq!(
            h.input(0, up, viewport()).unwrap(),
            Some(Complete::Published(i + 1))
        );
    }
    assert_eq!(h.snapshot().revision(), 16);
    assert_eq!(h.state().undo, 16);
}
