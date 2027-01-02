//! Shared command/state adapter for streamed live panels and the offscreen peer.
#[cfg(feature = "native-window")]
use super::ElementGallery;
use super::{show_state, Panel};
use slint::ComponentHandle;
#[cfg(any(feature = "native-window", test))]
use std::collections::VecDeque;
#[cfg(feature = "native-window")]
use std::{cell::RefCell, rc::Rc};
use std::{
    io::{self, BufReader},
    sync::{
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
};
use sutu_native_protocol::{
    read_frame, write_frame, HostState, PanelAction, PanelBlendMode, PanelLayerEdit, PanelReply,
    PanelRequest, PanelUpdate, RoundBrushEdit, LAYER_PAGE_SIZE,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[path = "stream/curves.rs"]
mod curves;
#[cfg(test)]
#[path = "stream/curves_tests.rs"]
mod curves_tests;
#[path = "stream/gradient.rs"]
mod gradient;
#[cfg(test)]
#[path = "stream/gradient_tests.rs"]
mod gradient_tests;
#[derive(Default)]
struct Client {
    state: Option<HostState>,
    accepting: bool,
    pending: Option<u64>,
    next_id: u64,
    curve_draft: curves::Draft,
    gradient_draft: gradient::Draft,
    curve_tx: Option<SyncSender<PanelRequest>>,
}
impl Client {
    fn display(&self, panel: &Panel) {
        if let Some(state) = &self.state {
            show_state(panel, state);
        }
        panel.set_command_pending(!self.accepting || self.pending.is_some());
        self.curve_draft.show(panel);
        self.gradient_draft.show(panel);
    }
    fn apply(&mut self, panel: &Panel, update: PanelUpdate) -> Result<()> {
        match update {
            PanelUpdate::State {
                state,
                accepting_commands,
            } => {
                if self.state.as_ref().is_some_and(|old| {
                    old.document != state.document
                        || old.panel_lease > state.panel_lease
                        || old.doc_revision > state.doc_revision
                        || old.config_revision > state.config_revision
                        || old.layer_view_revision > state.layer_view_revision
                }) {
                    return Err("panel state regressed or session changed unexpectedly".into());
                }
                self.state = Some(state);
                self.accepting = accepting_commands;
            }
            PanelUpdate::Reply { request_id, reply } => {
                if self.pending != Some(request_id) {
                    return Err("unexpected reply identity".into());
                }
                self.pending = None;
                self.curve_draft
                    .ack(request_id, matches!(&reply, PanelReply::Accepted { .. }));
                let (state, status) = match reply {
                    PanelReply::Accepted { state } => (state, String::new()),
                    PanelReply::Rejected { state, error } => {
                        (state, format!("Command rejected: {error:?}"))
                    }
                };
                if self
                    .state
                    .as_ref()
                    .is_none_or(|old| old.document != state.document)
                {
                    return Err("reply document changed unexpectedly".into());
                }
                // The owner may renew the same peer's admission lease at a
                // modal boundary. A delayed old reply may settle its request
                // ID but must never replace newer identity or UI state.
                if self.state.as_ref().is_some_and(|old| {
                    old.panel_lease <= state.panel_lease
                        && old.doc_revision <= state.doc_revision
                        && old.config_revision <= state.config_revision
                        && old.layer_view_revision <= state.layer_view_revision
                }) {
                    if self
                        .state
                        .as_ref()
                        .is_some_and(|old| old.panel_lease < state.panel_lease)
                    {
                        // Only a State update authorizes a new lease to edit.
                        self.accepting = false;
                    }
                    self.state = Some(state);
                }
                panel.set_status_text(status.into());
            }
        }
        self.curve_draft
            .sync(self.state.as_ref().and_then(|s| s.curves));
        self.gradient_draft
            .sync(self.state.as_ref(), self.pending.is_some());
        self.flush_curve(panel);
        self.display(panel);
        Ok(())
    }
    fn submit(&mut self, panel: &Panel, tx: &SyncSender<PanelRequest>, action: PanelAction) {
        let Some(state) = self.state.as_ref() else {
            return;
        };
        if !self.accepting || self.pending.is_some() {
            return;
        }
        let Some(id) = self.next_id.checked_add(1) else {
            panel.set_status_text("Request ID exhausted".into());
            return;
        };
        let request = PanelRequest {
            document: state.document,
            panel_lease: state.panel_lease,
            request_id: id,
            action,
        };
        if let Err(error) = tx.try_send(request) {
            panel.set_status_text(format!("Panel transport: {error:?}").into());
            return;
        }
        self.next_id = id;
        self.pending = Some(id);
        self.display(panel);
    }
}
fn setup(panel: &Panel, model: Arc<Mutex<Client>>, tx: SyncSender<PanelRequest>) {
    curves::wire(panel, model.clone(), tx.clone());
    gradient::wire(panel, model.clone(), tx.clone());
    panel.set_command_pending(true);
    panel.set_build_label(
        option_env!("SUTU_NATIVE_PANEL_GENERATION")
            .unwrap_or("A")
            .into(),
    );
    let weak = panel.as_weak();
    let button_model = model.clone();
    let button_tx = tx.clone();
    panel.on_command(move |command| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = button_model.lock() else {
            return;
        };
        let Some(state) = m.state.as_ref() else {
            return;
        };
        let action = match command.as_str() {
            "brush" | "eraser" | "pick" => PanelAction::SetTool {
                expected_config_revision: state.config_revision,
                tool: if command == "eraser" {
                    sutu_native_protocol::CanvasTool::Eraser
                } else if command == "pick" {
                    sutu_native_protocol::CanvasTool::Eyedropper
                } else {
                    sutu_native_protocol::CanvasTool::Brush
                },
            },
            "request-tip" if panel.get_static_tip_controls() => PanelAction::RequestBrushTip {
                expected_config_revision: state.config_revision,
            },
            "reset-tip" if panel.get_static_tip_controls() => PanelAction::ResetBrushTip {
                expected_config_revision: state.config_revision,
            },
            "gradient" => PanelAction::SetTool {
                expected_config_revision: state.config_revision,
                tool: sutu_native_protocol::CanvasTool::Gradient,
            },
            "curves" => PanelAction::BeginCurves {
                expected_doc_revision: state.doc_revision,
                layer: state.active_layer,
            },
            "lasso" => PanelAction::SetTool {
                expected_config_revision: state.config_revision,
                tool: if state.tool == sutu_native_protocol::CanvasTool::LassoSelect {
                    sutu_native_protocol::CanvasTool::Brush
                } else {
                    sutu_native_protocol::CanvasTool::LassoSelect
                },
            },
            "rectangle" => PanelAction::SetTool {
                expected_config_revision: state.config_revision,
                tool: if state.tool == sutu_native_protocol::CanvasTool::RectangleSelect {
                    sutu_native_protocol::CanvasTool::Brush
                } else {
                    sutu_native_protocol::CanvasTool::RectangleSelect
                },
            },
            "deselect" => PanelAction::Deselect {
                expected_doc_revision: state.doc_revision,
                expected_selection_revision: state.pixel_selection_revision,
            },
            "delete-selection" => PanelAction::DeleteSelection {
                expected_doc_revision: state.doc_revision,
                expected_selection_revision: state.pixel_selection_revision,
                layer: state.active_layer,
            },
            "plus" => PanelAction::SetBrushSize {
                expected_config_revision: state.config_revision,
                diameter: state.brush_size.saturating_add(8),
            },
            "undo" => PanelAction::Undo {
                expected_doc_revision: state.doc_revision,
            },
            "redo" => PanelAction::Redo {
                expected_doc_revision: state.doc_revision,
            },
            _ => return,
        };
        m.submit(&panel, &button_tx, action);
    });
    let weak = panel.as_weak();
    let layer_model = model.clone();
    let layer_tx = tx.clone();
    panel.on_layer_action(move |kind, id, value| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = layer_model.lock() else {
            return;
        };
        if kind == "modifier-unavailable" {
            panel.set_status_text("Layer multi-selection is not available yet".into());
            return;
        }
        let Some(state) = m.state.as_ref() else {
            return;
        };
        if let Some(action) = layer_action(state, kind.as_str(), id.as_str(), value) {
            m.submit(&panel, &layer_tx, action);
        }
    });
    let weak = panel.as_weak();
    let round_model = model.clone();
    let round_tx = tx.clone();
    panel.on_round_edit(move |kind, value| {
        let Some(panel) = weak.upgrade() else { return };
        let Ok(mut m) = round_model.lock() else {
            return;
        };
        let Some(state) = m.state.as_ref() else {
            return;
        };
        if let Some(action) = round_action(state, kind.as_str(), value) {
            m.submit(&panel, &round_tx, action);
        }
    });
    let weak = panel.as_weak();
    panel.on_brush_committed(move |size| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = model.lock() else {
            return;
        };
        let Some(state) = m.state.as_ref() else {
            return;
        };
        let Ok(diameter) = u16::try_from(size) else {
            return;
        };
        let action = PanelAction::SetBrushSize {
            expected_config_revision: state.config_revision,
            diameter,
        };
        m.submit(&panel, &tx, action);
    });
}
pub(crate) fn round_action(state: &HostState, kind: &str, value: i32) -> Option<PanelAction> {
    if state.tool == sutu_native_protocol::CanvasTool::Eyedropper || state.temporary_eyedropper {
        if kind != "pick-size" {
            return None;
        }
        let sample_size =
            *sutu_native_protocol::EYEDROPPER_SAMPLE_SIZES.get(usize::try_from(value).ok()?)?;
        return Some(PanelAction::SetEyedropperSize {
            expected_config_revision: state.config_revision,
            sample_size,
        });
    }
    let current = state.round_brush?;
    let edit = match kind {
        "spacing" if (1..=1000).contains(&value) => RoundBrushEdit::Spacing {
            percent: value as u16,
        },
        "flow" if (0..=100).contains(&value) => RoundBrushEdit::Flow {
            percent: value as u8,
        },
        "opacity" if (0..=100).contains(&value) => RoundBrushEdit::Opacity {
            percent: value as u8,
        },
        "hardness" if !current.static_tip && (0..=100).contains(&value) => {
            RoundBrushEdit::Hardness {
                percent: value as u8,
            }
        }
        "rgb" if (0..=0xffffff).contains(&value) => RoundBrushEdit::Color {
            rgb: [(value >> 16) as u8, (value >> 8) as u8, value as u8],
        },
        "red" | "green" | "blue" if (0..=255).contains(&value) => {
            let mut rgb = current.rgb;
            rgb[match kind {
                "red" => 0,
                "green" => 1,
                _ => 2,
            }] = value as u8;
            RoundBrushEdit::Color { rgb }
        }
        "pressure-size" if (0..=1).contains(&value) => RoundBrushEdit::PressureSize {
            enabled: value == 1,
        },
        "pressure-flow" if (0..=1).contains(&value) => RoundBrushEdit::PressureFlow {
            enabled: value == 1,
        },
        "pressure-opacity" if (0..=1).contains(&value) => RoundBrushEdit::PressureOpacity {
            enabled: value == 1,
        },
        "transparent-erase" if (0..=1).contains(&value) => RoundBrushEdit::TransparentErase {
            enabled: value == 1,
        },
        "buildup" if (0..=1).contains(&value) => RoundBrushEdit::Buildup {
            enabled: value == 1,
        },
        "basic-smoothing" if current.smoothing_available && (0..=1).contains(&value) => {
            RoundBrushEdit::BasicSmoothing {
                enabled: value == 1,
            }
        }
        _ => return None,
    };
    Some(PanelAction::EditRoundBrush {
        expected_config_revision: state.config_revision,
        edit,
    })
}
pub(crate) fn layer_action(
    state: &HostState,
    kind: &str,
    id: &str,
    value: i32,
) -> Option<PanelAction> {
    let doc = state.doc_revision;
    let view = state.layer_view_revision;
    match kind {
        "page-up" if state.layer_page_start + LAYER_PAGE_SIZE < state.layer_count => {
            Some(PanelAction::LayerPage {
                expected_doc_revision: doc,
                expected_layer_view_revision: view,
                start: state.layer_page_start + LAYER_PAGE_SIZE,
            })
        }
        "page-down" if state.layer_page_start > 0 => Some(PanelAction::LayerPage {
            expected_doc_revision: doc,
            expected_layer_view_revision: view,
            start: state.layer_page_start.saturating_sub(LAYER_PAGE_SIZE),
        }),
        "add" if !state.drawing => Some(PanelAction::LayerAdd {
            expected_doc_revision: doc,
            expected_layer_view_revision: view,
            name: format!("Layer {}", state.layer_count + 1),
        }),
        _ if !state.drawing => {
            let layer = id.parse::<u64>().ok()?;
            let position = state.layer_rows.iter().position(|v| v.id == layer)?;
            let row = &state.layer_rows[position];
            let index = position + state.layer_page_start;
            if kind == "select" {
                return Some(PanelAction::LayerSelect {
                    expected_doc_revision: doc,
                    expected_layer_view_revision: view,
                    layer,
                });
            }
            let edit = match kind {
                "visible" => PanelLayerEdit::Visible {
                    value: !row.visible,
                },
                "lock" => PanelLayerEdit::Locked { value: !row.locked },
                "opacity" if layer == state.active_layer && (0..=100).contains(&value) => {
                    PanelLayerEdit::Opacity {
                        value: ((value * 255 + 50) / 100) as u8,
                    }
                }
                "blend" if layer == state.active_layer => PanelLayerEdit::Blend {
                    value: PanelBlendMode::from_ui_index(value)?,
                },
                "move-up" if layer == state.active_layer && index + 1 < state.layer_count => {
                    PanelLayerEdit::MoveTo { index: index + 1 }
                }
                "move-down" if layer == state.active_layer && index > 0 => {
                    PanelLayerEdit::MoveTo { index: index - 1 }
                }
                "delete" if layer == state.active_layer && state.layer_count > 1 => {
                    PanelLayerEdit::Delete
                }
                _ => return None,
            };
            Some(PanelAction::LayerEdit {
                expected_doc_revision: doc,
                expected_layer_view_revision: view,
                layer,
                edit,
            })
        }
        _ => None,
    }
}
/// The UI event loop is also bounded: neighbouring state snapshots can be
/// replaced by the newest state, but never replace or drop a reply.
#[cfg(any(feature = "native-window", test))]
#[derive(Default)]
struct Inbox {
    queue: VecDeque<PanelUpdate>,
    scheduled: bool,
}
#[cfg(any(feature = "native-window", test))]
impl Inbox {
    fn push(&mut self, update: PanelUpdate) -> std::result::Result<bool, &'static str> {
        if matches!(update, PanelUpdate::State { .. })
            && matches!(self.queue.back(), Some(PanelUpdate::State { .. }))
        {
            self.queue.pop_back();
        }
        if self.queue.len() >= 16 {
            return Err("Panel UI update queue exhausted");
        }
        self.queue.push_back(update);
        let schedule = !self.scheduled;
        self.scheduled = true;
        Ok(schedule)
    }
    fn take(&mut self) -> VecDeque<PanelUpdate> {
        self.scheduled = false;
        std::mem::take(&mut self.queue)
    }
}
#[cfg(feature = "native-window")]
pub fn run_live(dev_mode: bool, static_tip_controls: bool) -> Result<()> {
    let panel = Panel::new()?;
    panel.set_dev_mode(dev_mode);
    panel.set_static_tip_controls(static_tip_controls);
    let gallery = Rc::new(RefCell::new(None::<ElementGallery>));
    let stored = gallery.clone();
    let weak = panel.as_weak();
    panel.on_open_library(move || {
        let mut gallery = stored.borrow_mut();
        if gallery.is_none() {
            match ElementGallery::new() {
                Ok(g) => {
                    curves::wire_gallery(&g);
                    gradient::wire_gallery(&g);
                    *gallery = Some(g);
                }
                Err(error) => {
                    if let Some(panel) = weak.upgrade() {
                        panel.set_status_text(error.to_string().into());
                    }
                }
            }
        }
        if let Some(g) = gallery.as_ref() {
            if let Err(error) = g.show() {
                if let Some(panel) = weak.upgrade() {
                    panel.set_status_text(error.to_string().into());
                }
            }
        }
    });
    let (tx, rx) = mpsc::sync_channel::<PanelRequest>(1);
    let model = Arc::new(Mutex::new(Client::default()));
    setup(&panel, model.clone(), tx);
    let read_model = model;
    let weak = panel.as_weak();
    let inbox = Arc::new(Mutex::new(Inbox::default()));
    std::thread::Builder::new()
        .name("sutu-panel-reader".into())
        .spawn(move || {
            let mut input = BufReader::new(io::stdin().lock());
            loop {
                match read_frame::<PanelUpdate>(&mut input) {
                    Ok(Some(update)) => {
                        let schedule = match inbox
                            .lock()
                            .map_err(|_| "panel inbox poisoned")
                            .and_then(|mut q| q.push(update))
                        {
                            Ok(schedule) => schedule,
                            Err(error) => {
                                eprintln!("panel: {error}");
                                let _ = slint::quit_event_loop();
                                break;
                            }
                        };
                        if !schedule {
                            continue;
                        }
                        let weak = weak.clone();
                        let model = read_model.clone();
                        let inbox = inbox.clone();
                        if slint::invoke_from_event_loop(move || {
                            if let Some(panel) = weak.upgrade() {
                                let updates = match inbox.lock() {
                                    Ok(mut q) => q.take(),
                                    Err(_) => {
                                        let _ = slint::quit_event_loop();
                                        return;
                                    }
                                };
                                for update in updates {
                                    let result = model
                                        .lock()
                                        .map_err(|_| "panel model poisoned".into())
                                        .and_then(|mut m| m.apply(&panel, update));
                                    if let Err(error) = result {
                                        panel.set_status_text(error.to_string().into());
                                        panel.set_command_pending(true);
                                        let _ = slint::quit_event_loop();
                                        break;
                                    }
                                }
                            }
                        })
                        .is_err()
                        {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = slint::quit_event_loop();
                        break;
                    }
                    Err(error) => {
                        eprintln!("panel read: {error}");
                        let _ = slint::quit_event_loop();
                        break;
                    }
                }
            }
        })?;
    std::thread::Builder::new()
        .name("sutu-panel-writer".into())
        .spawn(move || {
            let mut output = io::stdout().lock();
            while let Ok(request) = rx.recv() {
                if let Err(error) = write_frame(&mut output, &request) {
                    eprintln!("panel write: {error}");
                    let _ = slint::quit_event_loop();
                    break;
                }
            }
        })?;
    panel.window().on_close_requested(move || {
        if let Some(g) = gallery.borrow().as_ref() {
            let _ = g.hide();
        }
        let _ = slint::quit_event_loop();
        slint::CloseRequestResponse::HideWindow
    });
    panel.show()?;
    slint::run_event_loop()?;
    Ok(())
}

// Real Slint control interactions, after the existing size probe. Each next
// gesture waits for the previous command's authoritative state and reply.
fn round_probe_step(panel: &Panel, step: i32) -> bool {
    let v = panel.get_round_brush();
    let w = panel.window();
    let step = if v.static_tip && step >= 4 {
        step + 1
    } else {
        step
    };
    match step {
        2 => {
            w.set_size(slint::PhysicalSize::new(300, 1020));
            super::enter_value(w, 200., 725., "80");
        }
        3 if v.flow == 80 => super::enter_value(w, 200., 757., "60"),
        4 if v.opacity == 60 => super::enter_value(w, 200., 789., "70"),
        5 if v.static_tip => {
            // This field is disabled, so the attempted edit must not
            // send a request or mutate the value before the spacing gesture.
            super::enter_value(w, 200., 789., "70");
            super::enter_value(w, 200., 821., "40");
        }
        5 if v.hardness == 70 => super::enter_value(w, 200., 821., "40"),
        6 if v.spacing == 40 => super::tap(w, 80., 856.),
        7 if v.pressure_size => super::tap(w, 105., 725.),
        8 if v.pressure_flow => super::tap(w, 105., 757.),
        9 if !v.pressure_opacity => super::tap(w, 215., 856.),
        10 if v.buildup && [v.red, v.green, v.blue] == [0, 0, 0] => {
            // Actual shared HSV swatch picker: red hue, S=1, V=180/255.
            // One RGB command replaces the former Red slider edit.
            super::tap(w, 266., 694.);
            super::drag_value(w, 150., 523.1765, 245.);
            let text: slint::SharedString = slint::platform::Key::Escape.into();
            w.dispatch_event(slint::platform::WindowEvent::KeyPressed { text: text.clone() });
            w.dispatch_event(slint::platform::WindowEvent::KeyReleased { text });
        }
        11 if v.red == 180 => super::enter_value(w, 200., 924., "60"),
        12 if v.green == 60 => super::enter_value(w, 200., 956., "30"),
        13 if v.blue == 30 && v.smoothing_available => super::tap(w, 200., 989.),
        14 if v.smoothing_basic && !v.transparent_erase => super::tap(w, 210., 693.),
        15 if v.transparent_erase => super::tap(w, 210., 693.),
        16 if !v.transparent_erase => (),
        _ => return false,
    }
    true
}
pub fn run_stream_probe(layer_probe: bool) -> Result<()> {
    let panel = Panel::new()?;
    let tip_probe = std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_ABR").is_some();
    let tip_cancel = tip_probe && std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_CANCEL").is_some();
    let mut tip_origin = None;
    panel.set_static_tip_controls(tip_probe);
    let mut tip_stage = if tip_probe { 0 } else { 2 };
    panel.window().set_size(slint::PhysicalSize::new(
        300,
        if layer_probe { 678 } else { 264 },
    ));
    panel.show()?;
    let model = Arc::new(Mutex::new(Client::default()));
    let (tx, rx) = mpsc::sync_channel(1);
    setup(&panel, model.clone(), tx);
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = io::stdout().lock();
    let mut stage = 0;
    let base_stage = if layer_probe { 3 } else { 0 };
    let final_revision = if layer_probe { 5 } else { 2 };
    let mut saw_final = false;
    while let Some(update) = read_frame::<PanelUpdate>(&mut input)? {
        model
            .lock()
            .map_err(|_| "panel model poisoned")?
            .apply(&panel, update)?;
        let (ready, identity) = {
            let m = model.lock().map_err(|_| "panel model poisoned")?;
            (
                m.accepting && m.pending.is_none(),
                m.state
                    .as_ref()
                    .map(|s| (s.panel_lease, s.doc_revision, s.config_revision)),
            )
        };
        if tip_stage < 2 {
            if ready && panel.get_has_round() {
                if tip_stage == 0 && !panel.get_round_brush().static_tip {
                    tip_origin = identity;
                    super::tap(panel.window(), 55., 222.);
                    tip_stage = 1;
                } else if tip_stage == 1 && tip_cancel {
                    if let (
                        Some((before_lease, doc, config)),
                        Some((lease, after_doc, after_config)),
                    ) = (tip_origin, identity)
                    {
                        // Owner renews admission both entering and leaving the modal.
                        // An old accepted request reply is not cancellation proof.
                        if lease.saturating_sub(before_lease) >= 2 {
                            if (doc, config) != (after_doc, after_config)
                                || panel.get_round_brush().static_tip
                            {
                                return Err(
                                    "cancelled brush picker changed authoritative state".into()
                                );
                            }
                            tip_stage = 2;
                            eprintln!("PASS actual Slint Brush ABR cancellation; renewed lease, unchanged document/config/Round");
                        }
                    }
                } else if tip_stage == 1 && panel.get_round_brush().static_tip {
                    super::tap(panel.window(), 151., 222.);
                    tip_stage = 2;
                    eprintln!("PASS actual Slint Brush ABR request and selected static tip; Round reset requested");
                }
            }
            if tip_stage < 2 || !tip_cancel {
                while let Ok(request) = rx.try_recv() {
                    write_frame(&mut output, &request)?;
                }
                continue;
            }
        }
        if ready && layer_probe && stage == 0 && panel.get_layer_count() == 1 {
            super::tap(panel.window(), 265., 286.);
            stage = 1;
        } else if ready && layer_probe && stage == 1 && panel.get_layer_count() == 2 {
            super::drag_value(panel.window(), 150., 618., 22.);
            stage = 2;
        } else if ready
            && layer_probe
            && stage == 2
            && (45..=55).contains(&panel.get_active_layer_opacity())
        {
            super::tap(panel.window(), 150., 564.);
            for key in [slint::platform::Key::End, slint::platform::Key::Return] {
                let text: slint::SharedString = key.into();
                panel
                    .window()
                    .dispatch_event(slint::platform::WindowEvent::KeyPressed {
                        text: text.clone(),
                    });
                panel
                    .window()
                    .dispatch_event(slint::platform::WindowEvent::KeyReleased { text });
            }
            stage = 3;
        } else if ready
            && stage == base_stage
            && matches!(panel.get_brush_size(), 16 | 20)
            && (!layer_probe
                || ((45..=55).contains(&panel.get_active_layer_opacity())
                    && panel.get_active_layer_blend() == 26))
        {
            super::tap(panel.window(), 225., 57.);
            stage = base_stage + 1;
        } else if ready && stage == base_stage + 1 && matches!(panel.get_brush_size(), 24 | 28) {
            super::enter_value(panel.window(), 111., 185., "100");
            stage = base_stage + 2;
        } else if ready && stage >= base_stage + 2 && panel.get_brush_size() == 100 {
            if panel.get_has_round() {
                if layer_probe
                    && stage == base_stage + 17
                    && panel.get_revision() == "4"
                    && !panel.get_round_brush().transparent_erase
                {
                    super::tap(panel.window(), 210., 693.);
                    stage += 1;
                } else if round_probe_step(&panel, stage - base_stage) {
                    stage += 1;
                }
            } else if stage == base_stage + 2 {
                stage = base_stage + 3;
            }
        }
        if panel.get_revision() == final_revision.to_string().as_str()
            && panel.get_undo_count() == final_revision
            && panel.get_brush_size() == 100
        {
            saw_final = true;
        }
        while let Ok(request) = rx.try_recv() {
            write_frame(&mut output, &request)?;
        }
    }
    let last_stage = base_stage
        + if panel.get_has_round() {
            if panel.get_round_brush().static_tip {
                16
            } else {
                17 + i32::from(layer_probe)
            }
        } else {
            3
        };
    if stage != last_stage || !saw_final {
        return Err(
            format!("live panel stream incomplete: stage={stage} final={saw_final}").into(),
        );
    }
    if panel.get_has_round() {
        eprintln!("PASS Class A actual Slint slider, pressure, HSV swatch and RGB controls including basic smoothing and transparent erase toggle; static_tip={}",panel.get_round_brush().static_tip);
    }
    panel.hide()?;
    eprintln!("PASS live Slint peer: async state/reply, actual controls, layer_probe={layer_probe}, final rev{final_revision} undo{final_revision}, no visible window");
    Ok(())
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;
