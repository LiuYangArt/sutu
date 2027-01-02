use super::tests::state;
use super::*;
use sutu_native_protocol::{CanvasTool, GradientSettings, GradientState};
#[test]
fn actual_gradient_rail_add_drag_out_delete_and_versioned_shape() {
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
    s.tool = CanvasTool::Gradient;
    s.gradient = Some(GradientState {
        settings: GradientSettings::default(),
        foreground: [255, 50, 0],
        background: [255; 3],
        budget_rejected: false,
        round_available: true,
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
    assert!(panel.get_gradient_tool());
    assert!(!panel.get_layers_tab());
    crate::tap(panel.window(), 220., 196.);
    assert!(panel.get_layers_tab());
    crate::tap(panel.window(), 80., 196.);
    assert!(!panel.get_layers_tab());
    assert!(rx.try_recv().is_err());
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
    // Upper rail blank, away from midpoint. Adding emits one full, versioned configuration.
    crate::tap(panel.window(), 100., 338.);
    let add = rx.try_recv().unwrap();
    let PanelAction::SetGradient {
        expected_config_revision,
        settings,
    } = add.action
    else {
        panic!("gradient add")
    };
    assert_eq!(expected_config_revision, 0);
    assert_eq!(settings.alphas.len(), 3);
    assert_eq!(settings.colors.len(), 2);
    s.config_revision = 1;
    s.gradient.as_mut().unwrap().settings = settings;
    reply(add.request_id, s.clone());
    // Clicking a marker selects without shifting the position or sending a command.
    crate::tap(panel.window(), 100., 338.);
    assert!(rx.try_recv().is_err());
    let button = slint::platform::PointerEventButton::Left;
    let move_to = |x, y| {
        let position = slint::LogicalPosition::new(x, y);
        panel
            .window()
            .dispatch_event(slint::platform::WindowEvent::PointerMoved { position });
        position
    };
    let p = move_to(100., 338.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerPressed {
            position: p,
            button,
        });
    move_to(126., 347.);
    assert!(rx.try_recv().is_err()); // local only while held
    move_to(126., 177.);
    let del = rx.try_recv().unwrap();
    let PanelAction::SetGradient {
        expected_config_revision,
        settings,
    } = del.action
    else {
        panic!("gradient delete")
    };
    assert_eq!(expected_config_revision, 1);
    assert_eq!(settings.alphas.len(), 2);
    s.config_revision = 2;
    s.gradient.as_mut().unwrap().settings = settings;
    reply(del.request_id, s.clone());
    let position = move_to(126., 338.);
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerReleased { position, button });
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}
