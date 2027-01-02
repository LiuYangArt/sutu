//! Independent panel binary. Its only document access is the command protocol.
use slint::platform::software_renderer::{MinimalSoftwareWindow, RepaintBufferType};
use slint::platform::{Platform, PlatformError, PointerEventButton, WindowAdapter, WindowEvent};
use slint::{ComponentHandle, LogicalPosition, ModelRc, VecModel};
mod brush_tip_picker;
mod gallery_probe;
mod legacy_picker;
mod startup_dialog;
mod stream;
use std::{
    cell::{Cell, RefCell},
    io,
    rc::Rc,
};
use sutu_native_protocol::{
    read_frame, write_frame, HostState, PanelAction, PanelReply, PanelRequest,
};
slint::include_modules!();

struct Offscreen;
impl Platform for Offscreen {
    fn create_window_adapter(&self) -> Result<Rc<dyn WindowAdapter>, PlatformError> {
        Ok(MinimalSoftwareWindow::new(RepaintBufferType::NewBuffer))
    }
}

fn show_state(panel: &Panel, state: &HostState) {
    panel.set_brush_size(i32::from(state.brush_size));
    panel.set_brush_size_limit(i32::from(state.max_brush_size));
    let brush_token = format!(
        "{}:{}:{}:{}",
        state.panel_lease, state.document, state.config_revision, state.temporary_eyedropper
    );
    if panel.get_brush_state_token().as_str() != brush_token {
        // Invalidate old gesture identity before displaying a new recipe.
        panel.set_brush_state_token(brush_token.into());
        panel.set_has_round(state.round_brush.is_some());
        if let Some(v) = state.round_brush {
            panel.set_round_brush(RoundBrushView {
                spacing: i32::from(v.spacing_percent),
                flow: i32::from(v.flow_percent),
                opacity: i32::from(v.opacity_percent),
                hardness: i32::from(v.hardness_percent),
                roundness: i32::from(v.roundness_percent),
                angle: i32::from(v.angle_degrees),
                red: i32::from(v.rgb[0]),
                green: i32::from(v.rgb[1]),
                blue: i32::from(v.rgb[2]),
                pressure_size: v.pressure_size,
                pressure_flow: v.pressure_flow,
                pressure_opacity: v.pressure_opacity,
                buildup: v.buildup,
                transparent_erase: v.transparent_erase,
                smoothing_basic: v.smoothing_basic,
                smoothing_available: v.smoothing_available,
                static_tip: v.static_tip,
            });
        }
    }
    panel.set_transform_active(state.transform.is_some());
    panel.set_transform_available(state.can_transform);
    if let Some(t) = state.transform {
        let [x, y, r, b] = t.source;
        panel.set_transform_view(TransformView {
            token: format!("{}:{}", t.session, t.sequence).into(),
            source: format!("{} × {} px · ({}, {})", r - x, b - y, x, y).into(),
            dx: t.settings.dx,
            dy: t.settings.dy,
            sx: i32::from(t.settings.scale_x),
            sy: i32::from(t.settings.scale_y),
            angle: i32::from(t.settings.angle),
            linked: t.settings.linked,
            flip_x: t.settings.flip_x,
            flip_y: t.settings.flip_y,
            mode: match t.settings.mode {
                sutu_native_protocol::TransformMode::Free => 0,
                sutu_native_protocol::TransformMode::Distort => 1,
                sutu_native_protocol::TransformMode::Perspective => 2,
                sutu_native_protocol::TransformMode::Skew => 3,
                sutu_native_protocol::TransformMode::Warp => 4,
            },
            selected_region: state.has_pixel_selection,
            bounds_pending: t.bounds_pending,
            exact_layer_bounds: t.exact_layer_bounds,
            move_only: t.move_only,
            dragging: t.dragging,
            rejected: t.drag_rejected,
        });
    }
    panel.set_revision(state.doc_revision.to_string().into());
    panel.set_drawing(state.drawing);
    panel.set_rectangle_tool(state.tool == sutu_native_protocol::CanvasTool::RectangleSelect);
    panel.set_lasso_tool(state.tool == sutu_native_protocol::CanvasTool::LassoSelect);
    panel.set_move_tool(state.tool == sutu_native_protocol::CanvasTool::Move);
    panel.set_gradient_tool(state.tool == sutu_native_protocol::CanvasTool::Gradient);
    panel.set_gradient_has_round(state.gradient.as_ref().is_some_and(|g| g.round_available));
    panel.set_eraser_tool(
        state.tool == sutu_native_protocol::CanvasTool::Eraser && !state.temporary_eyedropper,
    );
    panel.set_eyedropper_tool(
        state.tool == sutu_native_protocol::CanvasTool::Eyedropper || state.temporary_eyedropper,
    );
    panel.set_pick_index(
        sutu_native_protocol::EYEDROPPER_SAMPLE_SIZES
            .iter()
            .position(|v| *v == state.eyedropper_sample_size)
            .unwrap_or(0) as i32,
    );
    panel.set_has_pixel_selection(state.has_pixel_selection);
    panel.set_feather_pending(state.selection_feather_pending);
    panel.set_feather_error(
        state
            .selection_feather_error
            .map_or("", |err| {
                if err == sutu_native_protocol::PanelError::Budget {
                    "Feather exceeds mask/work budget"
                } else {
                    "Feather did not apply"
                }
            })
            .into(),
    );
    panel.set_can_delete_selection(state.can_delete_selection);
    panel.set_selection_token(
        format!(
            "{}:{}:{}:{}:{}:{}:{}",
            state.panel_lease,
            state.document,
            state.doc_revision,
            state.config_revision,
            state.pixel_selection_revision,
            state.layer_view_revision,
            state.active_layer
        )
        .into(),
    );
    panel.set_undo_count(state.undo as i32);
    panel.set_redo_count(state.redo as i32);
    let token = format!(
        "{}:{}:{}:{}",
        state.panel_lease, state.document, state.doc_revision, state.layer_view_revision
    );
    if panel.get_layer_state_token().as_str() != token {
        let rows = state
            .layer_rows
            .iter()
            .rev()
            .map(|v| LayerRow {
                id: v.id.to_string().into(),
                name: v.display_name.clone().into(),
                name_abbreviated: v.display_name.ends_with('…') || v.display_name.contains('�'),
                opacity: i32::from(v.opacity),
                visible: v.visible,
                locked: v.locked,
                selected: v.id == state.active_layer,
            })
            .collect::<Vec<_>>();
        let active = state
            .layer_rows
            .iter()
            .position(|v| v.id == state.active_layer);
        panel.set_layer_count(state.layer_count as i32);
        panel.set_layer_page_start(state.layer_page_start as i32);
        panel.set_active_layer_id(state.active_layer.to_string().into());
        panel.set_active_layer_index(active.map_or(-1, |i| (i + state.layer_page_start) as i32));
        panel.set_active_layer_opacity(active.map_or(100, |i| {
            (i32::from(state.layer_rows[i].opacity) * 100 + 127) / 255
        }));
        panel.set_active_layer_blend(active.map_or(0, |i| state.layer_rows[i].blend.ui_index()));
        // Retire old gestures before replacing the row model.
        panel.set_layer_state_token(token.into());
        panel.set_layer_rows(ModelRc::new(VecModel::from(rows)));
    }
}

fn tap(window: &slint::Window, x: f32, y: f32) {
    let position = LogicalPosition::new(x, y);
    let button = PointerEventButton::Left;
    for event in [
        WindowEvent::PointerMoved { position },
        WindowEvent::PointerPressed { position, button },
        WindowEvent::PointerReleased { position, button },
    ] {
        window.dispatch_event(event);
    }
}

fn enter_value(window: &slint::Window, x: f32, y: f32, value: &str) {
    tap(window, x, y);
    slint::platform::update_timers_and_animations();
    for text in value
        .chars()
        .map(|c| slint::SharedString::from(c.to_string()))
        .chain(std::iter::once(slint::platform::Key::Return.into()))
    {
        window.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
        window.dispatch_event(WindowEvent::KeyReleased { text });
    }
    slint::platform::update_timers_and_animations();
}
fn drag_value(window: &slint::Window, x: f32, y: f32, end_x: f32) {
    let from = LogicalPosition::new(x, y);
    let to = LogicalPosition::new(end_x, y);
    let button = PointerEventButton::Left;
    for event in [
        WindowEvent::PointerMoved { position: from },
        WindowEvent::PointerPressed {
            position: from,
            button,
        },
        WindowEvent::PointerMoved { position: to },
        WindowEvent::PointerReleased {
            position: to,
            button,
        },
    ] {
        window.dispatch_event(event);
    }
    slint::platform::update_timers_and_animations();
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mode = std::env::args().nth(1).ok_or("start through host")?;
    #[cfg(feature = "native-window")]
    if mode == "--startup-dialog" {
        return startup_dialog::live();
    }
    if mode == "--startup-dialog-probe" {
        slint::platform::set_platform(Box::new(Offscreen))?;
        let choice = std::env::args()
            .nth(2)
            .ok_or("expected new/open/cancel startup probe")?;
        return startup_dialog::probe(&choice);
    }
    #[cfg(feature = "native-window")]
    if mode == "--legacy-picker" {
        return legacy_picker::live();
    }
    if mode == "--legacy-picker-probe" {
        slint::platform::set_platform(Box::new(Offscreen))?;
        return legacy_picker::probe(
            &std::env::args()
                .nth(2)
                .ok_or("missing legacy picker probe choice")?,
        );
    }
    #[cfg(feature = "native-window")]
    if mode == "--brush-tip-picker" {
        return brush_tip_picker::live();
    }
    if mode == "--brush-tip-picker-probe" {
        slint::platform::set_platform(Box::new(Offscreen))?;
        return brush_tip_picker::probe(
            &std::env::args().nth(2).ok_or("missing tip picker choice")?,
        );
    }
    #[cfg(feature = "native-window")]
    if mode == "--live" {
        return stream::run_live(
            std::env::args().any(|arg| arg == "--dev-mode"),
            std::env::args().any(|arg| arg == "--static-tip-controls"),
        );
    }
    if mode == "--stream-probe" || mode == "--stream-layer-probe" {
        slint::platform::set_platform(Box::new(Offscreen))?;
        return stream::run_stream_probe(mode == "--stream-layer-probe");
    }
    if mode == "--library-probe" {
        slint::platform::set_platform(Box::new(Offscreen))?;
        return gallery_probe::run();
    }
    if !matches!(
        mode.as_str(),
        "--probe-first" | "--probe-second" | "--probe-layers"
    ) {
        return Err("only offscreen probes currently supported".into());
    }
    slint::platform::set_platform(Box::new(Offscreen))?;
    let initial = read_frame::<HostState>(&mut io::stdin().lock())?.ok_or("missing host state")?;
    let state = Rc::new(RefCell::new(initial));
    let request = Rc::new(Cell::new(1u64));
    let error = Rc::new(RefCell::new(None::<String>));
    let panel = Panel::new()?;
    panel.set_build_label(
        option_env!("SUTU_NATIVE_PANEL_GENERATION")
            .unwrap_or("A")
            .into(),
    );
    show_state(&panel, &state.borrow());
    let weak = panel.as_weak();
    let local = state.clone();
    let err = error.clone();
    let send = Rc::new(move |action: PanelAction| {
        let result = (|| -> Result<(), Box<dyn std::error::Error>> {
            let old = local.borrow().clone();
            let id = request.get();
            request.set(id.checked_add(1).ok_or("request overflow")?);
            write_frame(
                &mut io::stdout().lock(),
                &PanelRequest {
                    panel_lease: old.panel_lease,
                    request_id: id,
                    document: old.document,
                    action,
                },
            )?;
            let reply =
                read_frame::<PanelReply>(&mut io::stdin().lock())?.ok_or("host disconnected")?;
            match reply {
                PanelReply::Accepted { state } => {
                    show_state(&weak.upgrade().ok_or("panel gone")?, &state);
                    *local.borrow_mut() = state;
                }
                PanelReply::Rejected { error, .. } => {
                    return Err(format!("host rejected: {error:?}").into())
                }
            }
            Ok(())
        })();
        if let Err(failure) = result {
            *err.borrow_mut() = Some(failure.to_string());
        }
    });
    let action_state = state.clone();
    let button_send = send.clone();
    panel.on_command(move |command| {
        let old = action_state.borrow().clone();
        let action = match command.as_str() {
            "brush" | "eraser" | "pick" => PanelAction::SetTool {
                expected_config_revision: old.config_revision,
                tool: if command == "eraser" {
                    sutu_native_protocol::CanvasTool::Eraser
                } else if command == "pick" {
                    sutu_native_protocol::CanvasTool::Eyedropper
                } else {
                    sutu_native_protocol::CanvasTool::Brush
                },
            },
            "plus" => PanelAction::SetBrushSize {
                expected_config_revision: old.config_revision,
                diameter: old.brush_size.saturating_add(8),
            },
            "undo" => PanelAction::Undo {
                expected_doc_revision: old.doc_revision,
            },
            "redo" => PanelAction::Redo {
                expected_doc_revision: old.doc_revision,
            },
            _ => return,
        };
        button_send(action);
    });
    let layer_send = send.clone();
    let layer_state = state.clone();
    panel.on_layer_action(move |kind, id, value| {
        let action = {
            let state = layer_state.borrow();
            stream::layer_action(&state, kind.as_str(), id.as_str(), value)
        };
        if let Some(action) = action {
            layer_send(action);
        }
    });
    let rename_send = send.clone();
    let rename_state = state.clone();
    panel.on_layer_rename(move |id, name| {
        let action = {
            let current = rename_state.borrow();
            stream::layer_rename(&current, id.as_str(), name.as_str())
        };
        if let Some(action) = action {
            rename_send(action);
        }
    });
    let round_send = send.clone();
    let round_state = state.clone();
    panel.on_round_edit(move |kind, value| {
        let action = stream::round_action(&round_state.borrow(), kind.as_str(), value);
        if let Some(action) = action {
            round_send(action);
        }
    });
    let brush_state = state.clone();
    panel.on_brush_committed(move |value| {
        let expected_config_revision = brush_state.borrow().config_revision;
        if let Ok(diameter) = u16::try_from(value) {
            send(PanelAction::SetBrushSize {
                expected_config_revision,
                diameter,
            });
        }
    });
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show()?;
    if mode == "--probe-layers" {
        let w = panel.window();
        tap(w, 220., 196.); // Layers tab
        if !panel.get_layers_tab() {
            return Err("Layers tab failed".into());
        }
        // The shared button identity changes while pressed: release is canceled.
        let p = LogicalPosition::new(265., 230.);
        w.dispatch_event(WindowEvent::PointerMoved { position: p });
        w.dispatch_event(WindowEvent::PointerPressed {
            position: p,
            button: PointerEventButton::Left,
        });
        panel.set_layer_state_token("fenced".into());
        slint::platform::update_timers_and_animations();
        w.dispatch_event(WindowEvent::PointerReleased {
            position: p,
            button: PointerEventButton::Left,
        });
        if panel.get_layer_count() != 1 {
            return Err("held button activated new identity".into());
        }
        show_state(&panel, &state.borrow());
        tap(w, 265., 230.); // Add top layer
        if panel.get_layer_count() != 2 {
            return Err("layer add GUI failed".into());
        }
        let p = LogicalPosition::new(111., 562.);
        w.dispatch_event(WindowEvent::PointerMoved { position: p });
        w.dispatch_event(WindowEvent::PointerPressed {
            position: p,
            button: PointerEventButton::Left,
        });
        w.dispatch_event(WindowEvent::PointerMoved {
            position: LogicalPosition::new(70., 562.),
        });
        panel.set_layer_state_token("opacity-fenced".into());
        slint::platform::update_timers_and_animations();
        w.dispatch_event(WindowEvent::PointerReleased {
            position: p,
            button: PointerEventButton::Left,
        });
        if panel.get_active_layer_opacity() != 100 {
            return Err("retired opacity drag committed".into());
        }
        show_state(&panel, &state.borrow());
        drag_value(w, 150., 562., 22.); // relative -50% to opacity midpoint
        if !(45..=55).contains(&panel.get_active_layer_opacity()) {
            return Err("actual layer opacity slider failed".into());
        }
        // The menu's captured document/layer identity must survive neither
        // a replaced token nor an active-layer switch while the menu is open.
        tap(w, 150., 508.);
        let p = LogicalPosition::new(150., 276.);
        w.dispatch_event(WindowEvent::PointerMoved { position: p });
        w.dispatch_event(WindowEvent::PointerPressed {
            position: p,
            button: PointerEventButton::Left,
        });
        panel.set_layer_state_token("blend-fenced".into());
        slint::platform::update_timers_and_animations();
        w.dispatch_event(WindowEvent::PointerReleased {
            position: p,
            button: PointerEventButton::Left,
        });
        if panel.get_active_layer_blend() != 0 {
            return Err("retired Select changed layer blend".into());
        }
        show_state(&panel, &state.borrow());
        tap(w, 150., 508.);
        tap(w, 150., 276.); // Screen
        if panel.get_active_layer_blend() != 2 {
            return Err(format!(
                "actual layer Blend Select failed: {}",
                panel.get_active_layer_blend()
            )
            .into());
        }
        tap(w, 217., 264.); // visibility
        tap(w, 260., 264.); // lock
                            // Ctrl/Cmd/Shift layer row semantics are deliberately not yet enabled.
                            // A modifier gesture must never fall through to plain selection.
        w.dispatch_event(WindowEvent::KeyPressed {
            text: slint::platform::Key::Control.into(),
        });
        tap(w, 90., 294.);
        w.dispatch_event(WindowEvent::KeyReleased {
            text: slint::platform::Key::Control.into(),
        });
        if panel.get_active_layer_id() == "1" {
            return Err("modified row click incorrectly selected another layer".into());
        }
        tap(w, 90., 294.); // select bottom
        if panel.get_active_layer_id() != "1" {
            return Err("actual layer selection failed".into());
        }
        // Drag the bottom layer to the top with the shared reorder grip.
        let from = LogicalPosition::new(31., 294.);
        let to = LogicalPosition::new(31., 264.);
        let button = PointerEventButton::Left;
        for event in [
            WindowEvent::PointerMoved { position: from },
            WindowEvent::PointerPressed {
                position: from,
                button,
            },
            WindowEvent::PointerMoved { position: to },
            WindowEvent::PointerReleased {
                position: to,
                button,
            },
        ] {
            w.dispatch_event(event);
        }
        tap(w, 240., 594.); // delete selected
        if panel.get_layer_count() != 1
            || panel.get_active_layer_id() == "1"
            || panel.get_revision() != "7"
        {
            return Err("layer drag/delete GUI failed".into());
        }
        tap(w, 138., 230.); // inline rename on remaining active layer
        for text in [
            slint::SharedString::from("墨"),
            slint::SharedString::from("线"),
            slint::platform::Key::Return.into(),
        ] {
            w.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
            w.dispatch_event(WindowEvent::KeyReleased { text });
        }
        if panel.get_revision() != "8" {
            return Err("layer rename failed".into());
        }
        eprintln!("PASS actual Slint LayerPanel: add, opacity, blend, visibility, lock, selection, drag reorder/delete, Unicode rename, held identity cancellation");
    } else if mode == "--probe-first" {
        if !panel.get_drawing() || panel.get_brush_size() != 16 {
            return Err("initial in-flight state not restored".into());
        }
        tap(panel.window(), 225., 57.);
        if panel.get_brush_size() != 24 || !panel.get_drawing() {
            return Err("brush command or active stroke state failed".into());
        }
        enter_value(panel.window(), 111., 227., "100");
        if panel.get_brush_size() != 100 || !panel.get_drawing() {
            return Err("shared brush slider did not commit through host".into());
        }
    } else {
        if panel.get_drawing() || panel.get_undo_count() != 1 || panel.get_revision() != "1" {
            return Err("replacement did not restore committed host state".into());
        }
        tap(panel.window(), 75., 139.);
        if panel.get_revision() != "2" || panel.get_redo_count() != 1 {
            return Err("undo failed".into());
        }
        tap(panel.window(), 225., 139.);
        if panel.get_revision() != "3" || panel.get_undo_count() != 1 {
            return Err("redo failed".into());
        }
    }
    if let Some(failure) = error.borrow().as_ref() {
        return Err(failure.clone().into());
    }
    panel.hide()?;
    Ok(())
}
