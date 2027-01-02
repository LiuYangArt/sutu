use super::*;
use crate::{show_state, tap, Offscreen};
use slint::platform::{Key, PointerEventButton, WindowEvent};
use slint::{LogicalPosition, PhysicalSize};
use std::sync::mpsc;
use sutu_native_protocol::{PanelLayer, PanelReply, PanelUpdate};

#[test]
fn actual_layer_page_drag_rename_and_retired_identity() {
    slint::platform::set_platform(Box::new(Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel
        .window()
        .dispatch_event(WindowEvent::ScaleFactorChanged { scale_factor: 1.5 });
    panel.window().set_size(PhysicalSize::new(450, 975));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    super::super::setup(&panel, model.clone(), tx);
    let mut state = super::super::tests::state(7);
    state.layer_count = 12;
    state.layer_page_start = 8;
    state.layer_view_revision = 11;
    state.active_layer = 11;
    state.layer_rows = Arc::new(
        (9..=12)
            .map(|id| PanelLayer {
                id,
                blend: PanelBlendMode::Normal,
                display_name: format!("Layer {id}"),
                opacity: 255,
                visible: true,
                locked: false,
            })
            .collect(),
    );
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: state.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    let w = panel.window();
    tap(w, 220., 196.);
    assert!(panel.get_layers_tab());
    assert_eq!(w.size(), PhysicalSize::new(450, 975));
    tap(w, 80., 196.);
    assert!(!panel.get_layers_tab());
    tap(w, 220., 196.);
    assert!(panel.get_layers_tab());
    assert_eq!(panel.get_revision(), "7");
    assert_eq!(panel.get_active_layer_id(), "11");
    assert!(
        rx.try_recv().is_err(),
        "changing tabs must not change the document or config"
    );
    let button = PointerEventButton::Left;
    let from = LogicalPosition::new(31., 354.);
    let to = LogicalPosition::new(31., 264.);
    let drag_start = || {
        w.dispatch_event(WindowEvent::PointerMoved { position: from });
        w.dispatch_event(WindowEvent::PointerPressed {
            position: from,
            button,
        });
        w.dispatch_event(WindowEvent::PointerMoved { position: to });
    };
    let drag_end = || {
        w.dispatch_event(WindowEvent::PointerReleased {
            position: to,
            button,
        });
    };
    tap(w, 31., 354.);
    assert!(
        rx.try_recv().is_err(),
        "click on grip must not select or reorder"
    );
    drag_start();
    panel.set_layer_state_token("retired grip".into());
    slint::platform::update_timers_and_animations();
    drag_end();
    assert!(rx.try_recv().is_err(), "retired drag moved another layer");
    show_state(&panel, &state);
    drag_start();
    drag_end();
    let move_req = rx.try_recv().expect("drag should commit exactly one move");
    assert_eq!(
        move_req.action,
        PanelAction::LayerEdit {
            expected_doc_revision: 7,
            expected_layer_view_revision: 11,
            layer: 9,
            edit: PanelLayerEdit::MoveTo { index: 11 }
        }
    );
    assert!(rx.try_recv().is_err());
    let mut rows = state.layer_rows.as_ref().clone();
    let moved = rows.remove(0);
    rows.push(moved);
    state.layer_rows = Arc::new(rows);
    state.doc_revision = 8;
    state.layer_view_revision = 12;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: move_req.request_id,
                reply: PanelReply::Accepted {
                    state: state.clone(),
                },
            },
        )
        .unwrap();
    assert_eq!(panel.get_active_layer_id(), "11");
    let key = |text: slint::SharedString| {
        w.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
        w.dispatch_event(WindowEvent::KeyReleased { text });
    };
    tap(w, 138., 230.);
    key("x".into());
    key(Key::Escape.into());
    assert!(rx.try_recv().is_err(), "Escape must cancel renaming");
    tap(w, 138., 230.);
    key("x".into());
    panel.set_layer_state_token("retired rename".into());
    slint::platform::update_timers_and_animations();
    key(Key::Return.into());
    assert!(
        rx.try_recv().is_err(),
        "retired editor must not rename another layer"
    );
    show_state(&panel, &state);
    tap(w, 138., 230.);
    key("墨".into());
    key("线".into());
    key(Key::Return.into());
    let rename_req = rx.try_recv().expect("rename should commit once");
    assert_eq!(
        rename_req.action,
        PanelAction::LayerEdit {
            expected_doc_revision: 8,
            expected_layer_view_revision: 12,
            layer: 11,
            edit: PanelLayerEdit::Rename {
                name: "墨线".into()
            }
        }
    );
    assert!(rx.try_recv().is_err());
    let mut rows = state.layer_rows.as_ref().clone();
    rows.iter_mut().find(|r| r.id == 11).unwrap().display_name = "墨线".into();
    state.layer_rows = Arc::new(rows);
    state.doc_revision = 9;
    state.layer_view_revision = 13;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::Reply {
                request_id: rename_req.request_id,
                reply: PanelReply::Accepted {
                    state: state.clone(),
                },
            },
        )
        .unwrap();
    assert_eq!(panel.get_active_layer_id(), "11");
    assert!(layer_rename(&state, "11", "墨线").is_none());
    assert!(layer_rename(&state, "11", &"x".repeat(256)).is_none());
    assert!(layer_action(&state, "move-to", "11", 7).is_none());
    // The wire exposes a bounded display label, not the full imported name.
    // An abbreviated label cannot accidentally be saved as a full name.
    let mut rows = state.layer_rows.as_ref().clone();
    rows.iter_mut().find(|r| r.id == 11).unwrap().display_name = "very long original…".into();
    state.layer_rows = Arc::new(rows);
    state.doc_revision = 10;
    state.layer_view_revision = 14;
    model
        .lock()
        .unwrap()
        .apply(
            &panel,
            PanelUpdate::State {
                state: state.clone(),
                accepting_commands: true,
            },
        )
        .unwrap();
    tap(w, 138., 230.);
    key(Key::Return.into());
    assert!(
        rx.try_recv().is_err(),
        "abbreviated name must not be submitted as the source"
    );
    tap(w, 138., 230.);
    key("新".into());
    key(Key::Return.into());
    let replacement = rx.try_recv().unwrap();
    assert_eq!(
        replacement.action,
        PanelAction::LayerEdit {
            expected_doc_revision: 10,
            expected_layer_view_revision: 14,
            layer: 11,
            edit: PanelLayerEdit::Rename { name: "新".into() }
        }
    );
    println!("PASS actual Slint grip drag within nonzero layer page, one versioned move, rename Unicode, Escape/stale identity guards and explicit abbreviated-name replacement");
}

#[test]
fn actual_idle_floating_move_enables_only_layer_select_and_history_controls() {
    use sutu_native_protocol::{CanvasTool, TransformSettings, TransformState};
    slint::platform::set_platform(Box::new(Offscreen)).unwrap();
    let panel = Panel::new().unwrap();
    panel.window().set_size(PhysicalSize::new(300, 650));
    panel.show().unwrap();
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    super::super::setup(&panel, model.clone(), tx);
    let mut state = super::super::tests::state(7);
    state.layer_count = 2;
    state.active_layer = 1;
    state.layer_rows = Arc::new(
        (1..=2)
            .map(|id| PanelLayer {
                id,
                blend: PanelBlendMode::Normal,
                display_name: format!("Layer {id}"),
                opacity: 255,
                visible: true,
                locked: false,
            })
            .collect(),
    );
    state.tool = CanvasTool::Move;
    state.drawing = true;
    state.has_pixel_selection = true;
    state.redo = 0;
    state.transform = Some(TransformState {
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
    let update = |state: HostState| {
        model
            .lock()
            .unwrap()
            .apply(
                &panel,
                PanelUpdate::State {
                    state,
                    accepting_commands: true,
                },
            )
            .unwrap()
    };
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
    update(state.clone());
    tap(panel.window(), 220., 196.);
    assert!(panel.get_layers_tab());
    tap(panel.window(), 100., 264.);
    tap(panel.window(), 70., 130.);
    tap(panel.window(), 220., 130.);
    assert!(rx.try_recv().is_err());
    state.transform.as_mut().unwrap().dragging = false;
    update(state.clone());
    tap(panel.window(), 220., 264.); // visibility stays disabled
    tap(panel.window(), 260., 264.); // lock stays disabled
    assert!(rx.try_recv().is_err());
    tap(panel.window(), 100., 264.);
    let select = rx.try_recv().unwrap();
    assert_eq!(
        select.action,
        PanelAction::LayerSelect {
            expected_doc_revision: 7,
            expected_layer_view_revision: state.layer_view_revision,
            layer: 2
        }
    );
    let mut pending = state.clone();
    pending.transform = None;
    reply(select.request_id, pending.clone());
    tap(panel.window(), 100., 294.);
    assert!(rx.try_recv().is_err());
    // Simulate owner state for a new idle floating move after publication;
    // Undo/Redo both send versioned intent even when redo depth is zero.
    state.active_layer = 2;
    state.doc_revision = 8;
    update(state.clone());
    tap(panel.window(), 70., 130.);
    let undo = rx.try_recv().unwrap();
    assert_eq!(
        undo.action,
        PanelAction::Undo {
            expected_doc_revision: 8
        }
    );
    pending.doc_revision = 8;
    reply(undo.request_id, pending);
    state.doc_revision = 10;
    update(state.clone());
    tap(panel.window(), 220., 130.);
    let redo = rx.try_recv().unwrap();
    assert_eq!(
        redo.action,
        PanelAction::Redo {
            expected_doc_revision: 10
        }
    );
    panel.hide().unwrap();
}
