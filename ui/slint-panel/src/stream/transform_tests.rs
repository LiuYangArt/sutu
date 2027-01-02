use super::tests::state;
use super::*;
use sutu_native_protocol::{TransformSettings, TransformState};
#[test]
fn actual_slint_transform_panel_edits_authoritative_settings_and_applies() {
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let m = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, m.clone(), tx);
    let mut s = state(7);
    s.has_pixel_selection = true;
    s.can_transform = false; // empty selection has no source
    m.lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: s.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    assert!(!panel.get_transform_available());
    crate::tap(panel.window(), 168., 22.);
    assert!(rx.try_recv().is_err());
    s.can_transform = true; // rectangular or mask selection is supported
    m.lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: s.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    crate::tap(panel.window(), 168., 22.);
    let begin = rx.try_recv().unwrap();
    assert_eq!(
        begin.action,
        PanelAction::BeginTransform {
            expected_doc_revision: 7,
            layer: 1
        }
    );
    s.transform = Some(TransformState {
        session: 4,
        sequence: 0,
        source: [0, 0, 256, 256],
        settings: TransformSettings::default(),
        dragging: false,
        drag_rejected: false,
        bounds_pending: true,
        move_only: false,
        exact_layer_bounds: false,
    });
    s.drawing = true;
    s.config_revision = 1;
    let reply = |request_id, s: &HostState| {
        m.lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::Reply {
                    request_id,
                    reply: PanelReply::Accepted { state: s.clone() },
                },
            )
            .unwrap();
    };
    reply(begin.request_id, &s);
    assert!(panel.get_transform_active());
    assert!(panel.get_transform_view().bounds_pending);
    crate::tap(panel.window(), 150., 359.);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 220., 466.);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 149., 199.);
    assert!(rx.try_recv().is_err());
    s.transform.as_mut().unwrap().bounds_pending = false;
    s.transform.as_mut().unwrap().exact_layer_bounds = true;
    m.lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: s.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    assert!(!panel.get_transform_view().bounds_pending);

    crate::enter_value(panel.window(), 200., 127., "40");
    let dx = rx.try_recv().unwrap();
    let mut expected = TransformSettings {
        dx: 40,
        ..Default::default()
    };
    assert_eq!(
        dx.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 0,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 1;
    s.config_revision = 2;
    reply(dx.request_id, &s);
    crate::enter_value(panel.window(), 200., 233., "125");
    let scale = rx.try_recv().unwrap();
    expected.scale_x = 125;
    expected.scale_y = 125;
    assert_eq!(
        scale.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 1,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 2;
    s.config_revision = 3;
    reply(scale.request_id, &s);
    crate::tap(panel.window(), 60., 199.);
    let link = rx.try_recv().unwrap();
    expected.linked = false;
    assert_eq!(
        link.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 2,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 3;
    s.config_revision = 4;
    reply(link.request_id, &s);
    crate::enter_value(panel.window(), 200., 269., "90");
    let scale_y = rx.try_recv().unwrap();
    expected.scale_y = 90;
    assert_eq!(
        scale_y.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 3,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 4;
    s.config_revision = 5;
    reply(scale_y.request_id, &s);
    // Actual shared buttons reflect current orientation and preserve the
    // versioned owner command, including angle sign for a document-axis flip.
    crate::tap(panel.window(), 149., 199.);
    let flip = rx.try_recv().unwrap();
    expected.flip_horizontal();
    assert_eq!(
        flip.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 4,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 5;
    s.config_revision = 5;
    reply(flip.request_id, &s);
    assert!(panel.get_transform_view().flip_x);
    crate::tap(panel.window(), 150., 359.);
    let mode = rx.try_recv().unwrap();
    expected.mode = sutu_native_protocol::TransformMode::Perspective;
    assert_eq!(
        mode.action,
        PanelAction::UpdateTransform {
            session: 4,
            expected_sequence: 5,
            settings: expected
        }
    );
    s.transform.as_mut().unwrap().settings = expected;
    s.transform.as_mut().unwrap().sequence = 6;
    s.config_revision = 6;
    reply(mode.request_id, &s);
    assert_eq!(panel.get_transform_view().mode, 2);
    crate::tap(panel.window(), 220., 466.);
    let apply = rx.try_recv().unwrap();
    assert_eq!(
        apply.action,
        PanelAction::FinishTransform {
            session: 4,
            expected_sequence: 6,
            apply: true
        }
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn actual_move_tool_switch_and_floating_handoff_use_versioned_owner() {
    use sutu_native_protocol::{CanvasTool, TransformSettings, TransformState};
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = crate::Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = super::tests::state(7);
    let update = |s: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::State {
                    state: s,
                    accepting_commands: true,
                },
            )
            .unwrap();
    };
    let reply = |id, s: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::Reply {
                    request_id: id,
                    reply: PanelReply::Accepted { state: s },
                },
            )
            .unwrap();
    };
    update(s.clone());
    crate::tap(panel.window(), 57., 96.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 0,
            tool: CanvasTool::Move
        }
    );
    s.tool = CanvasTool::Move;
    s.config_revision = 1;
    reply(request.request_id, s.clone());
    assert!(panel.get_move_tool());
    s.has_pixel_selection = true;
    s.transform = Some(TransformState {
        session: 4,
        sequence: 2,
        source: [30, 40, 80, 90],
        settings: TransformSettings {
            dx: 12,
            dy: 7,
            ..Default::default()
        },
        dragging: false,
        drag_rejected: false,
        bounds_pending: false,
        exact_layer_bounds: false,
        move_only: true,
    });
    s.drawing = true;
    s.config_revision = 3;
    update(s.clone());
    assert!(panel.get_transform_view().move_only);
    crate::tap(panel.window(), 168., 22.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::BeginTransform {
            expected_doc_revision: 7,
            layer: 1
        }
    );
    s.transform.as_mut().unwrap().move_only = false;
    s.transform.as_mut().unwrap().sequence = 3;
    s.config_revision = 4;
    reply(request.request_id, s.clone());
    assert!(!panel.get_transform_view().move_only);
    // Simulate a fresh owner floating draft, then switch tool through actual UI.
    s.transform.as_mut().unwrap().move_only = true;
    s.transform.as_mut().unwrap().sequence = 4;
    s.config_revision = 5;
    update(s.clone());
    crate::tap(panel.window(), 132., 96.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 5,
            tool: CanvasTool::Brush
        }
    );
    s.transform = None;
    s.tool = CanvasTool::Brush;
    s.config_revision = 7;
    s.drawing = true;
    reply(request.request_id, s);
    assert!(!panel.get_move_tool());
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}

#[test]
fn actual_deselect_accepts_idle_floating_move_but_not_held_or_pending() {
    use sutu_native_protocol::{CanvasTool, TransformSettings, TransformState};
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = crate::Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = super::tests::state(7);
    s.tool = CanvasTool::Move;
    s.drawing = true;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    s.pixel_selection_revision = 5;
    s.transform = Some(TransformState {
        session: 4,
        sequence: 2,
        source: [30, 40, 80, 90],
        settings: TransformSettings {
            dx: 12,
            dy: 7,
            ..Default::default()
        },
        dragging: true,
        drag_rejected: false,
        bounds_pending: false,
        exact_layer_bounds: false,
        move_only: true,
    });
    let update = |s: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::State {
                    state: s,
                    accepting_commands: true,
                },
            )
            .unwrap();
    };
    update(s.clone());
    crate::tap(panel.window(), 180., 162.);
    assert!(rx.try_recv().is_err());
    s.transform.as_mut().unwrap().dragging = false;
    update(s.clone());
    crate::tap(panel.window(), 180., 162.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::Deselect {
            expected_doc_revision: s.doc_revision,
            expected_selection_revision: 5
        }
    );
    s.transform = None;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: request.request_id,
                reply: PanelReply::Accepted { state: s.clone() },
            },
        )
        .unwrap();
    crate::tap(panel.window(), 180., 162.);
    assert!(rx.try_recv().is_err()); // admitted Move commit is still pending
    s.drawing = false;
    s.has_pixel_selection = false;
    s.doc_revision += 1;
    s.pixel_selection_revision = s.doc_revision;
    update(s);
    crate::tap(panel.window(), 180., 162.);
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}
