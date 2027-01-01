
use super::*;
fn state(revision: u64) -> HostState {
    HostState {
        panel_lease: 1,
        document: 7,
        doc_revision: revision,
        config_revision: 0,
        brush_size: 16,
        tool: Default::default(),
        pixel_selection_revision: 0,
        has_pixel_selection: false,
        can_delete_selection: false,
        round_brush: None,
        undo: 0,
        redo: 0,
        drawing: false,
        layer_view_revision: 0,
        layer_count: 1,
        layer_page_start: 0,
        layer_rows: Arc::new(Vec::new()),
        active_layer: 1,
        layer_editable: true,
    }
}
#[test]
fn actual_selection_controls_emit_versioned_commands_and_gate_unselected_delete() {
    use sutu_native_protocol::CanvasTool;
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 678));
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
    crate::tap(panel.window(), 241., 656.);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 58., 656.);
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
    s.doc_revision = 2;
    s.pixel_selection_revision = 2;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    update(s.clone());
    // Change the active layer while the button is held: don't clear a new layer.
    let position = slint::LogicalPosition::new(241., 656.);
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
    crate::tap(panel.window(), 241., 656.);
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
    crate::tap(panel.window(), 154., 656.);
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
    reply(request.request_id, s);
    crate::tap(panel.window(), 154., 656.);
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}

#[test]
fn coalesced_inbox_keeps_reply_order_and_only_one_scheduled_wake() {
    let mut inbox = Inbox::default();
    for revision in 0..1000 {
        assert_eq!(
            inbox
                .push(PanelUpdate::State {
                    state: state(revision),
                    accepting_commands: true
                })
                .unwrap(),
            revision == 0
        );
    }
    let reply = PanelUpdate::Reply {
        request_id: 1,
        reply: PanelReply::Accepted { state: state(999) },
    };
    assert!(!inbox.push(reply.clone()).unwrap());
    for revision in 1000..2000 {
        assert!(!inbox
            .push(PanelUpdate::State {
                state: state(revision),
                accepting_commands: false
            })
            .unwrap());
    }
    let items = inbox.take();
    assert_eq!(items.len(), 3);
    assert_eq!(
        items[0],
        PanelUpdate::State {
            state: state(999),
            accepting_commands: true
        }
    );
    assert_eq!(items[1], reply);
    assert_eq!(
        items[2],
        PanelUpdate::State {
            state: state(1999),
            accepting_commands: false
        }
    );
    assert!(inbox
        .push(PanelUpdate::State {
            state: state(2000),
            accepting_commands: true
        })
        .unwrap());
    for id in 2..=16 {
        inbox
            .push(PanelUpdate::Reply {
                request_id: id,
                reply: PanelReply::Accepted { state: state(2000) },
            })
            .unwrap();
    }
    assert!(inbox
        .push(PanelUpdate::Reply {
            request_id: 17,
            reply: PanelReply::Accepted { state: state(2000) }
        })
        .is_err());
    assert_eq!(inbox.take().len(), 16);
}
