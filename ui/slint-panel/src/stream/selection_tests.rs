use super::tests::state;
use super::*;

#[test]
fn actual_selection_controls_emit_versioned_commands_and_gate_unselected_delete() {
    use sutu_native_protocol::CanvasTool;
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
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
    crate::tap(panel.window(), 241., 162.);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 58., 162.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 0,
            tool: CanvasTool::RectangleSelect
        }
    );
    s.config_revision = 1;
    s.tool = CanvasTool::RectangleSelect;
    reply(request.request_id, s.clone());
    assert!(panel.get_rectangle_tool());
    crate::tap(panel.window(), 115., 162.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 1,
            tool: CanvasTool::LassoSelect
        }
    );
    s.config_revision = 2;
    s.tool = CanvasTool::LassoSelect;
    reply(request.request_id, s.clone());
    assert!(panel.get_lasso_tool());
    assert!(!panel.get_rectangle_tool());
    s.doc_revision = 2;
    s.pixel_selection_revision = 2;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    update(s.clone());
    // Change the active layer while the button is held: don't clear a new layer.
    let position = slint::LogicalPosition::new(241., 162.);
    let button = slint::platform::PointerEventButton::Left;
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerMoved { position });
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerPressed { position, button });
    s.active_layer = 2;
    s.layer_view_revision = 1;
    update(s.clone());
    panel
        .window()
        .dispatch_event(slint::platform::WindowEvent::PointerReleased { position, button });
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 241., 162.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::DeleteSelection {
            expected_doc_revision: 2,
            expected_selection_revision: 2,
            layer: 2
        }
    );
    s.doc_revision = 3;
    reply(request.request_id, s.clone());
    crate::tap(panel.window(), 154., 162.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::Deselect {
            expected_doc_revision: 3,
            expected_selection_revision: 2
        }
    );
    s.doc_revision = 4;
    s.pixel_selection_revision = 4;
    s.has_pixel_selection = false;
    s.can_delete_selection = false;
    reply(request.request_id, s.clone());
    crate::tap(panel.window(), 154., 162.);
    crate::tap(panel.window(), 210., 260.);
    assert!(rx.try_recv().is_err()); // invert without a selection
    crate::tap(panel.window(), 84., 260.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SelectAll {
            expected_doc_revision: 4,
            expected_selection_revision: 4
        }
    );
    s.doc_revision = 5;
    s.pixel_selection_revision = 5;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    reply(request.request_id, s.clone());
    crate::tap(panel.window(), 210., 260.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::InvertSelection {
            expected_doc_revision: 5,
            expected_selection_revision: 5
        }
    );
    s.doc_revision = 6;
    s.pixel_selection_revision = 6;
    s.can_delete_selection = false; // inverted entire canvas becomes empty, not unrestricted
    reply(request.request_id, s.clone());
    // Select all again, then type the shared slider and explicitly apply feather.
    crate::tap(panel.window(), 84., 260.);
    let request = rx.try_recv().unwrap();
    s.doc_revision = 7;
    s.pixel_selection_revision = 7;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    reply(request.request_id, s.clone());
    crate::enter_value(panel.window(), 180., 380., "19");
    assert!(rx.try_recv().is_err()); // number editing is local until Apply.
    crate::tap(panel.window(), 210., 416.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::FeatherSelection {
            expected_doc_revision: 7,
            expected_selection_revision: 7,
            radius: 19
        }
    );
    s.selection_feather_pending = true;
    s.drawing = true;
    s.config_revision += 1;
    reply(request.request_id, s.clone());
    crate::tap(panel.window(), 84., 260.); // can't change selection while worker is active
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 210., 416.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::CancelSelectionFeather {
            expected_config_revision: s.config_revision
        }
    );
    s.selection_feather_pending = false;
    s.drawing = false;
    s.config_revision += 1;
    reply(request.request_id, s);
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}
