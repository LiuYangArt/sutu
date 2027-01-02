use crate::{
    Brush, HostState, Ingress, IngressError, PanelAction, PanelError, PanelReply, PanelRequest,
    Viewport,
};
use std::{collections::BTreeMap, sync::Arc};
use sutu_input::types::{InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::{
    rasterize_cpu, Candidate, Complete, CpuTile, Engine, EngineError, Job, LayerId, PixelSelection,
    RequestId, Snapshot, Ticket, TileData,
};
use sutu_native_protocol::{CanvasTool, PanelLayer, LAYER_DISPLAY_NAME_BYTES, LAYER_PAGE_SIZE};

#[path = "session/actions.rs"]
mod actions;
#[path = "session/curves.rs"]
mod curves;
#[path = "session/gradient_tool.rs"]
mod gradient_tool;
#[path = "session/input.rs"]
mod input;
#[path = "session/move_tool.rs"]
mod move_tool;
#[path = "session/pressure_curve.rs"]
mod pressure_curve;
#[path = "session/selection.rs"]
mod selection;
#[path = "session/selection_feather.rs"]
mod selection_feather;
#[path = "session/tools.rs"]
mod tools;
#[path = "session/transform.rs"]
mod transform;
#[cfg(feature = "gpu-brush-assets")]
pub use tools::BrushTipTicket;
pub use tools::PickIntent;

const PANEL_REQUEST_LIMIT: usize = 1024;

fn bounded_layer_label(name: &str) -> String {
    let mut label = String::new();
    for ch in name.chars() {
        let ch = if ch.is_control() { '�' } else { ch };
        if label.len() + ch.len_utf8() > LAYER_DISPLAY_NAME_BYTES - 3 {
            label.push('…');
            break;
        }
        label.push(ch);
    }
    label
}
fn host_panel_error(error: HostError) -> PanelError {
    match error {
        HostError::Engine(e) => layer_error(e),
        _ => PanelError::Rejected,
    }
}
fn layer_error(error: EngineError) -> PanelError {
    match error {
        EngineError::Busy => PanelError::Busy,
        EngineError::RevisionConflict => PanelError::RevisionConflict,
        EngineError::BudgetExceeded | EngineError::IdentityExhausted => PanelError::Budget,
        _ => PanelError::Rejected,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostError {
    Input(IngressError),
    Engine(EngineError),
    InvalidLease,
}

/// The host is the only owner of mutable engine and tool state. A panel
/// replacement changes its lease, not the document identity or history.
pub struct HostSession<T: TileData = CpuTile> {
    engine: Engine<T>,
    ingress: Ingress,
    brush: crate::paint_profiles::PaintProfiles,
    tool: CanvasTool,
    curves: Option<curves::CurvesSession>,
    pressure_session: Option<u64>,
    transform: Option<transform::TransformSession>,
    transform_serial: u64,
    move_tool: move_tool::MoveTool,
    move_follow_up: Option<move_tool::PendingMoveFollowUp>,
    exact_transform_bounds: bool,
    gradient: gradient_tool::GradientTool,
    selection_modes: selection::SelectionModes,
    feather: selection_feather::SelectionFeather,
    curves_serial: u64,
    pick: tools::PickInbox,
    cursor_screen: Option<[f32; 2]>,
    pan_modifier: bool,
    pick_modifier: bool,
    pan_delta: [f64; 2],
    config_revision: u64,
    #[cfg(feature = "gpu-brush-assets")]
    requested_tip: Option<BrushTipTicket>,
    canvas_units_per_logical_pixel: f64,
    panel_lease: u64,
    replies: BTreeMap<u64, (PanelRequest, PanelReply)>,
    last_panel_request: u64,
    next_edit: u64,
    in_flight: Option<Ticket>,
    layer_view_revision: u64,
    layer_page_start: usize,
    layer_rows: Arc<Vec<PanelLayer>>,
    layer_editable: bool,
}

impl<T: TileData> HostSession<T> {
    pub fn new(engine: Engine<T>, source: InputSourceV3) -> Self {
        Self::with_brush(
            engine,
            source,
            Brush::Reference {
                diameter: 16,
                color: [40, 80, 160, 255],
            },
        )
    }
    pub fn new_round(
        engine: Engine<T>,
        source: InputSourceV3,
        recipe: sutu_native_engine::brush::BrushRecipe,
    ) -> Self {
        // The existing smoothing session only smooths PointerEvent. Native
        // tablet streams never inherit an enabled pointer smoothing preset.
        let recipe = if source == InputSourceV3::PointerEvent {
            recipe
        } else {
            recipe
                .with_basic_smoothing(None)
                .expect("disabling smoothing is valid")
        };
        Self::with_brush(engine, source, Brush::Round(recipe))
    }
    fn with_brush(engine: Engine<T>, source: InputSourceV3, brush: Brush) -> Self {
        let canvas_units_per_logical_pixel = match &brush {
            Brush::Round(recipe) => recipe.basic_smoothing_scale().unwrap_or(1.),
            _ => 1.,
        };
        let mut session = Self {
            engine,
            ingress: Ingress::new(source, 4096),
            brush: crate::paint_profiles::PaintProfiles::new(brush),
            tool: CanvasTool::Brush,
            curves: None,
            pressure_session: None,
            transform: None,
            transform_serial: 0,
            move_tool: Default::default(),
            move_follow_up: None,
            exact_transform_bounds: false,
            gradient: Default::default(),
            selection_modes: Default::default(),
            feather: Default::default(),
            curves_serial: 0,
            pick: tools::PickInbox::default(),
            cursor_screen: None,
            pan_modifier: false,
            pick_modifier: false,
            pan_delta: [0.; 2],
            config_revision: 0,
            #[cfg(feature = "gpu-brush-assets")]
            requested_tip: None,
            canvas_units_per_logical_pixel,
            panel_lease: 0,
            replies: BTreeMap::new(),
            last_panel_request: 0,
            next_edit: 1,
            in_flight: None,
            layer_view_revision: 0,
            layer_page_start: 0,
            layer_rows: Arc::new(Vec::new()),
            layer_editable: true,
        };
        session.layer_page_start = session.active_page();
        session.refresh_layer_page();
        session
    }

    pub fn attach_panel(&mut self) -> Result<HostState, HostError> {
        self.cancel_selection_feather()
            .map_err(|_| HostError::Engine(EngineError::IdentityExhausted))?;
        self.panel_lease = self
            .panel_lease
            .checked_add(1)
            .ok_or(HostError::InvalidLease)?;
        #[cfg(feature = "gpu-brush-assets")]
        {
            self.requested_tip = None;
        }
        self.curves = None;
        self.pressure_session = None;
        if !self.renew_canvas_move_lease() {
            self.transform = None;
            self.move_tool.clear();
        }
        self.replies.clear();
        self.last_panel_request = 0;
        Ok(self.state())
    }

    pub fn state(&self) -> HostState {
        let snapshot = self.engine.snapshot();
        let (undo, redo) = self.engine.history_depth();
        HostState {
            panel_lease: self.panel_lease,
            document: snapshot.document(),
            doc_revision: snapshot.revision(),
            config_revision: self.config_revision,
            brush_size: self.brush.active().diameter(),
            max_brush_size: self.brush.active().max_diameter(),
            eyedropper_sample_size: self.pick.sample_size,
            temporary_eyedropper: self.temporary_eyedropper(),
            tool: self.tool,
            curves: self.curves.as_ref().map(|s| s.state()),
            pressure_curve: self.pressure_state(),
            transform: self.transform.as_ref().map(|s| {
                let mut state = s.state();
                state.dragging |= self.move_tool.held();
                state
            }),
            gradient: self.gradient_state(),
            pixel_selection_revision: snapshot.pixel_selection().revision,
            has_pixel_selection: snapshot.pixel_selection().shape != PixelSelection::Unrestricted,
            selection_feather_pending: self.feather.running(),
            selection_feather_error: self.feather.error,
            can_transform: self.layer_editable
                && matches!(
                    snapshot.pixel_selection().shape,
                    PixelSelection::Rect(_)
                        | PixelSelection::Mask(_)
                        | PixelSelection::Unrestricted
                ),
            can_delete_selection: matches!(
                snapshot.pixel_selection().shape,
                PixelSelection::Rect(_) | PixelSelection::Mask(_)
            ) && self.layer_editable,
            round_brush: self.panel_round_brush(),
            undo,
            redo,
            drawing: self.feather.running()
                || self.curves.is_some()
                || self.pressure_session.is_some()
                || self.transform.is_some()
                || self.ingress.held()
                || self.engine.queue_len() != 0,
            layer_view_revision: self.layer_view_revision,
            layer_count: snapshot.layer_count(),
            layer_page_start: self.layer_page_start,
            layer_rows: self.layer_rows.clone(),
            active_layer: snapshot.layer_id().get(),
            layer_editable: self.layer_editable,
        }
    }

    pub fn set_smoothing_geometry(&mut self, logical_zoom: f32) -> Result<(), EngineError> {
        if !logical_zoom.is_finite() || logical_zoom <= 0. {
            return Err(EngineError::InvalidStroke);
        }
        let scale = 1. / f64::from(logical_zoom);
        if scale != self.canvas_units_per_logical_pixel {
            self.brush.active_mut().smoothing_geometry_changed(scale)?;
            self.canvas_units_per_logical_pixel = scale;
        }
        Ok(())
    }
    pub fn snapshot(&self) -> Snapshot<T> {
        self.engine.snapshot()
    }

    /// Called by the owner only when a preview slot is available. No raster work
    /// occurs here. The prefix uses the same frozen brush as the final stroke.
    pub fn preview_key(&self) -> Option<sutu_native_engine::PreviewKey> {
        if self.engine.has_pending_discrete() {
            return None;
        }
        if self.curves.is_some() {
            return self.curves_preview_key();
        }
        if self.transform.is_some() {
            return self.transform_preview_key();
        }
        if self.ingress.gradient_draft().is_some() {
            return self.gradient_preview_key();
        }
        let pending = self.engine.pending_preview_key();
        let active = self.ingress.prefix_identity();
        if pending.is_none() && active.is_none() {
            return None;
        }
        let (generation, stroke, stroke_start, sequence) =
            active.unwrap_or((self.ingress.generation(), 0, 0, 0));
        let root = self.snapshot();
        Some(sutu_native_engine::PreviewKey {
            domain: sutu_native_engine::PreviewDomain::Paint,
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            generation,
            pending,
            active: active.is_some(),
            stroke,
            stroke_start,
            sequence,
        })
    }
    pub fn preview_work(&self) -> Result<Option<sutu_native_engine::PreviewWork<T>>, HostError> {
        let Some(key) = self.preview_key() else {
            return Ok(None);
        };
        if let Some(curves) = self.curves.as_ref() {
            return self
                .engine
                .preview_curves(key, curves.luts.clone())
                .map(Some)
                .map_err(HostError::Engine);
        }
        if key.domain == sutu_native_engine::PreviewDomain::Transform {
            return self.transform_preview(key).map(Some);
        }
        if key.domain == sutu_native_engine::PreviewDomain::Gradient {
            return self.gradient_preview(key).map(Some);
        }
        let stroke = self.ingress.prefix();
        self.engine
            .preview_paint(key, stroke)
            .map(Some)
            .map_err(HostError::Engine)
    }
    pub fn admits_preview(&self, key: sutu_native_engine::PreviewKey) -> bool {
        self.preview_key() == Some(key) && !self.engine.requires_recovery()
    }

    pub fn cursor_screen(&self) -> Option<[f32; 2]> {
        self.cursor_screen
    }
    pub fn clear_cursor(&mut self) {
        self.cursor_screen = None;
    }
    pub fn generation(&self) -> u64 {
        self.ingress.generation()
    }

    pub fn set_pan_modifier(&mut self, held: bool) {
        // The modifier selects only the next Down, never changes a held owner.
        self.pan_modifier = held;
    }
    pub fn pan_modifier(&self) -> bool {
        self.pan_modifier
    }
    pub fn take_pan_delta(&mut self) -> [f64; 2] {
        std::mem::take(&mut self.pan_delta)
    }
    pub fn pan_active(&self) -> bool {
        self.ingress.pan_active()
    }
    pub fn capture_held(&self) -> bool {
        self.ingress.held()
    }
    pub fn fence(&mut self) -> Result<u64, HostError> {
        self.cancel_transform_drag().map_err(HostError::Input)?;
        self.selection_modes = Default::default();
        self.move_tool.control = false;
        self.pan_modifier = false;
        self.gradient.snap = false;
        self.pick_modifier = false;
        self.pan_delta = [0.; 2];
        self.pick.clear();
        self.cursor_screen = None;
        self.ingress.fence().map_err(HostError::Input)
    }

    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn edit_in_flight(&self) -> bool {
        self.in_flight.is_some()
    }

    /// At most one in-flight job, without blocking the owner or the input pump.
    pub fn dispatch_next(&mut self) -> Result<Option<Job<T>>, HostError> {
        if self.in_flight.is_some() {
            return Ok(None);
        }
        let job = self.engine.next_job().map_err(HostError::Engine)?;
        self.in_flight = job.as_ref().map(Job::ticket);
        Ok(job)
    }

    /// The owner receives a device-loss/disconnect event even without a job ticket.
    pub fn device_lost(&mut self) -> Result<(), HostError> {
        self.curves = None;
        self.pressure_session = None;
        self.transform = None;
        self.move_tool.clear();
        self.move_follow_up = None;
        self.selection_modes = Default::default();
        self.feather.abandon();
        self.in_flight = None;
        self.engine.device_lost().map_err(HostError::Engine)?;
        self.ingress.fence().map_err(HostError::Input)?;
        Ok(())
    }
    pub fn complete_job(
        &mut self,
        ticket: Ticket,
        result: Result<Candidate<T>, EngineError>,
    ) -> Result<Complete, HostError> {
        if self.in_flight != Some(ticket) {
            return Ok(Complete::Stale);
        }
        self.in_flight = None;
        if matches!(result, Err(EngineError::DeviceLost)) {
            self.device_lost()?;
            return Ok(Complete::Failed(EngineError::DeviceLost));
        }
        let complete = self.engine.complete(ticket, result);
        self.complete_move_follow_up(ticket, complete);
        Ok(complete)
    }

    fn reject(&self, error: PanelError) -> PanelReply {
        PanelReply::Rejected {
            error,
            state: self.state(),
        }
    }

    fn active_page(&self) -> usize {
        let root = self.engine.snapshot();
        let index = root
            .layer_info()
            .position(|layer| layer.id == root.layer_id())
            .expect("active layer belongs to the document");
        index / LAYER_PAGE_SIZE * LAYER_PAGE_SIZE
    }

    fn refresh_layer_page(&mut self) {
        let root = self.engine.snapshot();
        self.layer_editable = root.target_editable();
        let last = (root.layer_count() - 1) / LAYER_PAGE_SIZE * LAYER_PAGE_SIZE;
        self.layer_page_start = self.layer_page_start.min(last);
        self.layer_rows = Arc::new(
            root.layer_info()
                .skip(self.layer_page_start)
                .take(LAYER_PAGE_SIZE)
                .map(|v| PanelLayer {
                    id: v.id.get(),
                    display_name: bounded_layer_label(&v.name),
                    opacity: v.opacity,
                    blend: crate::panel::panel_blend(v.blend),
                    visible: v.visible,
                    locked: v.locked,
                })
                .collect(),
        );
    }
    fn check_layer_request(&self, doc: u64, view: u64, mutation: bool) -> Result<(), PanelError> {
        if doc != self.engine.snapshot().revision() || view != self.layer_view_revision {
            return Err(PanelError::RevisionConflict);
        }
        if mutation
            && (self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some())
        {
            return Err(PanelError::Busy);
        }
        Ok(())
    }
    fn bump_layer_view(&self) -> Result<u64, PanelError> {
        self.layer_view_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)
    }
    pub fn local_command(&mut self, command: crate::CanvasCommand) -> Result<(), PanelError> {
        if let Some(action) = command.action(&self.state()) {
            self.apply(action)
        } else {
            Ok(())
        }
    }

    pub fn panel(&mut self, request: PanelRequest) -> PanelReply {
        self.panel_gated(request, true)
    }
    pub fn panel_gated(&mut self, request: PanelRequest, accepting: bool) -> PanelReply {
        if self.panel_lease == 0 || request.panel_lease != self.panel_lease {
            return self.reject(PanelError::StalePanel);
        }
        if request.document != self.engine.snapshot().document() {
            return self.reject(PanelError::WrongDocument);
        }
        if let Some((previous, reply)) = self.replies.get(&request.request_id) {
            return if *previous == request {
                reply.clone()
            } else {
                self.reject(PanelError::RequestIdReused)
            };
        }
        // A long-lived panel can exceed the bounded replay window. Older
        // retired IDs can never execute again, even after their cache eviction.
        if request.request_id <= self.last_panel_request {
            return self.reject(PanelError::RequestIdReused);
        }
        self.last_panel_request = request.request_id;
        if self.replies.len() >= PANEL_REQUEST_LIMIT {
            self.replies.pop_first();
        }
        let result = if accepting {
            self.apply(request.action.clone())
        } else {
            Err(PanelError::Busy)
        };
        let reply = match result {
            Ok(()) => PanelReply::Accepted {
                state: self.state(),
            },
            Err(error) => self.reject(error),
        };
        self.replies
            .insert(request.request_id, (request, reply.clone()));
        reply
    }
}

impl HostSession<CpuTile> {
    /// Synchronous CPU reference convenience for tests and explicit fallback only.
    pub fn input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<Complete>, HostError> {
        if self.admit_input(generation, event, viewport)?.is_none() {
            return Ok(None);
        }
        let job = self
            .dispatch_next()?
            .ok_or(HostError::Engine(EngineError::Busy))?;
        let ticket = job.ticket();
        self.complete_job(ticket, rasterize_cpu(&job)).map(Some)
    }
}
