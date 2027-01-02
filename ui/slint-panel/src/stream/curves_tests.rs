use super::tests::state;
use super::*;
#[test]
fn curve_graph_actual_click_drag_out_and_commit_controls() {
    use sutu_native_protocol::CurvesState;
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: s.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    let reply = |id, state: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::Reply {
                    request_id: id,
                    reply: PanelReply::Accepted { state },
                },
            )
            .unwrap();
    };
    crate::tap(panel.window(), 250., 20.);
    let begin = rx.try_recv().unwrap();
    assert_eq!(
        begin.action,
        PanelAction::BeginCurves {
            expected_doc_revision: 0,
            layer: 1
        }
    );
    s.config_revision = 1;
    s.curves = Some(CurvesState {
        session: 7,
        sequence: 0,
        preview: true,
    });
    s.drawing = true;
    reply(begin.request_id, s.clone());
    assert!(panel.get_curves_active());
    crate::tap(panel.window(), 72., 167.);
    let add = rx.try_recv().unwrap();
    match add.action {
        PanelAction::UpdateCurves {
            session: 7,
            expected_sequence: 0,
            points,
            preview: true,
        } => assert_eq!(points[0], vec![[0, 0], [50, 172], [255, 255]]),
        _ => panic!("invalid curve update"),
    }
    s.config_revision = 2;
    s.curves.as_mut().unwrap().sequence = 1;
    reply(add.request_id, s.clone());
    let button = slint::platform::PointerEventButton::Left;
    let move_to = |x, y| {
        let pos = slint::LogicalPosition::new(x, y);
        panel
            .window()
            .dispatch_event(slint::platform::WindowEvent::PointerMoved { position: pos });
        pos
    };
    let p = move_to(72., 167.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerPressed {
            position: p,
            button,
        });
    move_to(72., 50.); // 34 px outside: clamp but do not delete.
    let clamp = rx.try_recv().unwrap();
    match clamp.action {
        PanelAction::UpdateCurves { points, .. } => assert_eq!(points[0].len(), 3),
        _ => panic!("expected curve clamp"),
    }
    move_to(72., 46.); // 38 px outside: delete; another move must not re-add it.
    move_to(72., 150.);
    let pos = move_to(72., 150.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerReleased {
            position: pos,
            button,
        });
    s.config_revision = 3;
    s.curves.as_mut().unwrap().sequence = 2;
    reply(clamp.request_id, s.clone());
    let deletion = rx.try_recv().unwrap();
    match deletion.action {
        PanelAction::UpdateCurves {
            expected_sequence: 2,
            points,
            ..
        } => assert_eq!(points[0], vec![[0, 0], [255, 255]]),
        _ => panic!("expected coalesced deletion"),
    }
    s.config_revision = 4;
    s.curves.as_mut().unwrap().sequence = 3;
    reply(deletion.request_id, s.clone());
    crate::tap(panel.window(), 210., 487.);
    let finish = rx.try_recv().unwrap();
    assert_eq!(
        finish.action,
        PanelAction::FinishCurves {
            session: 7,
            expected_sequence: 3,
            apply: true
        }
    );
    s.config_revision = 5;
    s.curves = None;
    s.drawing = false;
    reply(finish.request_id, s);
    assert!(!panel.get_curves_active());
    panel.hide().unwrap();
}

#[test]
fn actual_global_pressure_curve_preset_and_custom_edit_only_submit_on_ok() {
    use sutu_native_protocol::{PressureCurveState, RoundBrushState};
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
    s.round_brush = Some(RoundBrushState {
        spacing_percent: 25,
        flow_percent: 100,
        opacity_percent: 100,
        hardness_percent: 100,
        roundness_percent: 100,
        angle_degrees: 0,
        rgb: [0; 3],
        pressure_size: true,
        pressure_flow: false,
        pressure_opacity: true,
        buildup: false,
        transparent_erase: false,
        smoothing_basic: false,
        smoothing_available: true,
        static_tip: false,
    });
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: s.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    let reply = |id, state: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::Reply {
                    request_id: id,
                    reply: PanelReply::Accepted { state },
                },
            )
            .unwrap()
    };
    crate::tap(panel.window(), 118., 298.); // Tip tab
    crate::tap(panel.window(), 140., 560.); // global pressure editor button
    let open = rx.try_recv().unwrap();
    assert_eq!(
        open.action,
        PanelAction::BeginPressureCurve {
            expected_config_revision: 0
        }
    );
    s.config_revision = 1;
    s.drawing = true;
    s.pressure_curve = Some(PressureCurveState {
        session: 1,
        points: vec![[0, 0], [255, 255]],
    });
    reply(open.request_id, s.clone());
    assert!(panel.get_curve_pressure_mode());
    crate::tap(panel.window(), 155., 57.); // open preset menu
    crate::tap(panel.window(), 155., 120.); // Soft row
    assert_eq!(panel.get_curve_channel(), 1);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 72., 167.); // add a local custom point
    assert_eq!(panel.get_curve_channel(), 4);
    assert!(rx.try_recv().is_err());
    let button = slint::platform::PointerEventButton::Left;
    let move_to = |x, y| {
        let position = slint::LogicalPosition::new(x, y);
        panel
            .window()
            .dispatch_event(slint::platform::WindowEvent::PointerMoved { position });
        position
    };
    let position = move_to(72., 167.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerPressed { position, button });
    move_to(72., 46.);
    let position = move_to(72., 150.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerReleased { position, button });
    assert_eq!(panel.get_curve_channel(), 1);
    assert!(rx.try_recv().is_err()); // pressure edit changes no document preview
    crate::tap(panel.window(), 215., 487.);
    let apply = rx.try_recv().unwrap();
    assert_eq!(
        apply.action,
        PanelAction::FinishPressureCurve {
            session: 1,
            expected_config_revision: 1,
            points: Some(vec![[0, 0], [128, 184], [255, 255]])
        }
    );
    s.config_revision = 2;
    s.pressure_curve = None;
    s.drawing = false;
    reply(apply.request_id, s.clone());
    assert!(!panel.get_curves_active());
    crate::tap(panel.window(), 140., 560.);
    let reopen = rx.try_recv().unwrap();
    assert_eq!(
        reopen.action,
        PanelAction::BeginPressureCurve {
            expected_config_revision: 2
        }
    );
    s.drawing = true;
    s.config_revision = 3;
    s.pressure_curve = Some(PressureCurveState {
        session: 3,
        points: vec![[0, 0], [128, 184], [255, 255]],
    });
    reply(reopen.request_id, s.clone());
    assert_eq!(panel.get_curve_channel(), 1);
    crate::tap(panel.window(), 155., 57.);
    crate::tap(panel.window(), 155., 148.); // Hard
    assert_eq!(panel.get_curve_channel(), 2);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 80., 487.);
    let cancel = rx.try_recv().unwrap();
    assert_eq!(
        cancel.action,
        PanelAction::FinishPressureCurve {
            session: 3,
            expected_config_revision: 3,
            points: None
        }
    );
    panel.hide().unwrap();
}
