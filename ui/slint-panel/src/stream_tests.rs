use super::*;
pub(super) fn state(revision: u64) -> HostState {
    HostState {
        panel_lease: 1,
        document: 7,
        doc_revision: revision,
        config_revision: 0,
        brush_size: 16,
        max_brush_size: 512,
        eyedropper_sample_size: 1,
        temporary_eyedropper: false,
        tool: Default::default(),
        curves: None,
        transform: None,
        gradient: None,
        pixel_selection_revision: 0,
        has_pixel_selection: false,
        can_transform: true,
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
    reply(request.request_id, s);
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

#[test]
fn actual_foreground_color_popover_emits_one_versioned_rgb_edit() {
    use slint::platform::PointerEventButton;
    use sutu_native_protocol::RoundBrushState;
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut initial = state(0);
    initial.config_revision = 7;
    initial.round_brush = Some(RoundBrushState {
        spacing_percent: 10,
        flow_percent: 100,
        opacity_percent: 100,
        hardness_percent: 100,
        roundness_percent: 100,
        angle_degrees: 0,
        rgb: [255, 0, 0],
        pressure_size: true,
        pressure_flow: false,
        pressure_opacity: false,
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
                state: initial,
                accepting_commands: true,
            },
        )
        .unwrap();
    let w = panel.window();
    crate::tap(w, 266., 298.);
    let p = slint::LogicalPosition::new(260., 163.);
    w.dispatch_event(slint::platform::WindowEvent::PointerMoved { position: p });
    w.dispatch_event(slint::platform::WindowEvent::PointerPressed {
        position: p,
        button: PointerEventButton::Left,
    });
    assert!(rx.try_recv().is_err());
    w.dispatch_event(slint::platform::WindowEvent::PointerReleased {
        position: p,
        button: PointerEventButton::Left,
    });
    let request = rx
        .try_recv()
        .expect("actual color picker must send RGB once on release");
    assert_eq!(
        request.action,
        PanelAction::EditRoundBrush {
            expected_config_revision: 7,
            edit: RoundBrushEdit::Color { rgb: [0, 255, 255] }
        }
    );
    assert!(rx.try_recv().is_err());
    assert!(panel.get_command_pending());
    panel.hide().unwrap();
}

#[test]
fn achromatic_foreground_remembers_hue_across_popover_reopen() {
    use sutu_native_protocol::RoundBrushState;
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut initial = state(0);
    initial.round_brush = Some(RoundBrushState {
        spacing_percent: 10,
        flow_percent: 100,
        opacity_percent: 100,
        hardness_percent: 100,
        roundness_percent: 100,
        angle_degrees: 0,
        rgb: [255; 3],
        pressure_size: true,
        pressure_flow: false,
        pressure_opacity: false,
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
                state: initial,
                accepting_commands: true,
            },
        )
        .unwrap();
    let w = panel.window();
    crate::tap(w, 266., 298.);
    crate::tap(w, 260., 192.); // hue 240 in a white color
    assert!(rx.try_recv().is_err());
    let text: slint::SharedString = slint::platform::Key::Escape.into();
    w.dispatch_event(slint::platform::WindowEvent::KeyPressed { text: text.clone() });
    w.dispatch_event(slint::platform::WindowEvent::KeyReleased { text });
    crate::tap(w, 266., 298.);
    crate::drag_value(w, 150., 76., 245.); // S=1, V=1
    let request = rx
        .try_recv()
        .expect("reopened picker should still contain blue hue");
    assert_eq!(
        request.action,
        PanelAction::EditRoundBrush {
            expected_config_revision: 0,
            edit: RoundBrushEdit::Color { rgb: [0, 0, 255] }
        }
    );
    assert!(rx.try_recv().is_err());
    panel.hide().unwrap();
}

#[test]
fn modal_lease_renewal_retires_held_identity_and_late_reply() {
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    let mut client = Client::default();
    let old = state(2);
    client
        .apply(
            &panel,
            PanelUpdate::State {
                state: old.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    let old_token = panel.get_brush_state_token();
    let (tx, rx) = mpsc::sync_channel(1);
    client.submit(
        &panel,
        &tx,
        PanelAction::Undo {
            expected_doc_revision: 2,
        },
    );
    let pending = rx.recv().unwrap();
    assert_eq!(pending.panel_lease, 1);
    let mut modal = old.clone();
    modal.panel_lease = 2;
    client
        .apply(
            &panel,
            PanelUpdate::State {
                state: modal.clone(),
                accepting_commands: false,
            },
        )
        .unwrap();
    assert_ne!(old_token, panel.get_brush_state_token());
    assert!(!client.accepting);
    client.submit(
        &panel,
        &tx,
        PanelAction::Undo {
            expected_doc_revision: 2,
        },
    );
    assert!(rx.try_recv().is_err());
    let mut resumed = modal;
    resumed.panel_lease = 3;
    client
        .apply(
            &panel,
            PanelUpdate::State {
                state: resumed.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    client
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: pending.request_id,
                reply: PanelReply::Accepted { state: old },
            },
        )
        .unwrap();
    assert_eq!(client.state.as_ref().unwrap().panel_lease, 3);
    assert!(client.accepting && client.pending.is_none());
    client.submit(
        &panel,
        &tx,
        PanelAction::Undo {
            expected_doc_revision: 2,
        },
    );
    assert_eq!(rx.recv().unwrap().panel_lease, 3);
    // A regressed state is an error even when the document is the same.
    assert!(client
        .apply(
            &panel,
            PanelUpdate::State {
                state: state(2),
                accepting_commands: true
            }
        )
        .is_err());
}

#[test]
fn actual_brush_eraser_buttons_emit_versioned_actions_and_gate_erase_toggle() {
    use sutu_native_protocol::{CanvasTool, RoundBrushState};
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
        rgb: [0, 0, 0],
        pressure_size: false,
        pressure_flow: false,
        pressure_opacity: true,
        buildup: false,
        transparent_erase: false,
        smoothing_basic: false,
        smoothing_available: false,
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
    crate::tap(panel.window(), 194., 95.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 0,
            tool: CanvasTool::Eraser
        }
    );
    s.tool = CanvasTool::Eraser;
    s.config_revision = 1;
    s.brush_size = 20;
    s.round_brush.as_mut().unwrap().transparent_erase = true;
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
    assert!(panel.get_eraser_tool());
    // Shape controls work on the independent eraser profile too, one edit per commit.
    crate::tap(panel.window(), 118., 298.);
    crate::enter_value(panel.window(), 180., 496., "42");
    let shape = rx.try_recv().unwrap();
    assert_eq!(
        shape.action,
        PanelAction::EditRoundBrush {
            expected_config_revision: 1,
            edit: RoundBrushEdit::Roundness { percent: 42 },
        }
    );
    s.config_revision = 2;
    s.round_brush.as_mut().unwrap().roundness_percent = 42;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: shape.request_id,
                reply: PanelReply::Accepted { state: s.clone() },
            },
        )
        .unwrap();
    crate::enter_value(panel.window(), 180., 528., "90");
    let angle = rx.try_recv().unwrap();
    assert_eq!(
        angle.action,
        PanelAction::EditRoundBrush {
            expected_config_revision: 2,
            edit: RoundBrushEdit::Angle { degrees: 90 }
        }
    );
    s.config_revision = 3;
    s.round_brush.as_mut().unwrap().angle_degrees = 90;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: angle.request_id,
                reply: PanelReply::Accepted { state: s.clone() },
            },
        )
        .unwrap();
    assert_eq!(panel.get_round_brush().roundness, 42);
    assert_eq!(panel.get_round_brush().angle, 90);
    assert!(rx.try_recv().is_err());
    // Independent eraser cannot be flipped to paint by its legacy composite toggle.
    crate::tap(panel.window(), 211., 298.);
    crate::tap(panel.window(), 266., 298.);
    assert!(rx.try_recv().is_err());
    crate::tap(panel.window(), 135., 95.);
    let request = rx.try_recv().unwrap();
    assert_eq!(
        request.action,
        PanelAction::SetTool {
            expected_config_revision: 3,
            tool: CanvasTool::Brush
        }
    );
}

#[test]
fn actual_size_slider_uses_owner_advertised_limit() {
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
    s.max_brush_size = 1024;
    s.config_revision = 4;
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
    crate::enter_value(panel.window(), 111., 227., "1000");
    assert_eq!(
        rx.try_recv().unwrap().action,
        PanelAction::SetBrushSize {
            expected_config_revision: 4,
            diameter: 1000
        }
    );
}

#[test]
fn actual_eyedropper_button_and_sample_select_emit_versioned_commands() {
    use sutu_native_protocol::{CanvasTool, RoundBrushState};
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
        rgb: [10, 20, 30],
        pressure_size: false,
        pressure_flow: false,
        pressure_opacity: true,
        buildup: false,
        transparent_erase: false,
        smoothing_basic: false,
        smoothing_available: false,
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
    crate::tap(panel.window(), 255., 95.);
    let first = rx.try_recv().unwrap();
    assert_eq!(
        first.action,
        PanelAction::SetTool {
            expected_config_revision: 0,
            tool: CanvasTool::Eyedropper
        }
    );
    s.tool = CanvasTool::Eyedropper;
    s.config_revision = 1;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: first.request_id,
                reply: PanelReply::Accepted { state: s.clone() },
            },
        )
        .unwrap();
    assert!(panel.get_eyedropper_tool());
    assert_eq!(panel.get_pick_index(), 0);
    crate::tap(panel.window(), 225., 57.);
    assert!(rx.try_recv().is_err());
    // Actual shared selector supports keyboard selection.
    crate::tap(panel.window(), 245., 227.);
    for text in [slint::platform::Key::End, slint::platform::Key::Return] {
        let text: slint::SharedString = text.into();
        panel
            .window()
            .dispatch_event(slint::platform::WindowEvent::KeyPressed { text: text.clone() });
        panel
            .window()
            .dispatch_event(slint::platform::WindowEvent::KeyReleased { text });
    }
    let request = rx.try_recv().expect("actual size selector command");
    assert_eq!(
        request.action,
        PanelAction::SetEyedropperSize {
            expected_config_revision: 1,
            sample_size: 101
        }
    );
}

#[test]
fn temporary_pick_retires_stale_control_identity_without_permanent_tool_change() {
    use sutu_native_protocol::{CanvasTool, RoundBrushState};
    slint::platform::set_platform(Box::new(crate::Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut s = state(0);
    s.tool = CanvasTool::Eraser;
    s.round_brush = Some(RoundBrushState {
        spacing_percent: 25,
        flow_percent: 100,
        opacity_percent: 100,
        hardness_percent: 100,
        roundness_percent: 100,
        angle_degrees: 0,
        rgb: [0, 0, 0],
        pressure_size: false,
        pressure_flow: false,
        pressure_opacity: true,
        buildup: false,
        transparent_erase: true,
        smoothing_basic: false,
        smoothing_available: false,
        static_tip: false,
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
            .unwrap()
    };
    update(s.clone());
    assert!(panel.get_eraser_tool());
    let before = panel.get_brush_state_token();
    s.temporary_eyedropper = true;
    s.round_brush.as_mut().unwrap().transparent_erase = false;
    s.round_brush.as_mut().unwrap().rgb = [50, 60, 70];
    update(s.clone());
    assert!(!panel.get_eraser_tool());
    assert!(panel.get_eyedropper_tool());
    assert_ne!(panel.get_brush_state_token(), before);
    assert_eq!(panel.get_round_brush().red, 50);
    assert!(rx.try_recv().is_err());
    s.temporary_eyedropper = false;
    s.round_brush.as_mut().unwrap().transparent_erase = true;
    s.round_brush.as_mut().unwrap().rgb = [0, 0, 0];
    update(s);
    assert!(panel.get_eraser_tool() && !panel.get_eyedropper_tool());
    assert_eq!(panel.get_round_brush().red, 0);
}
