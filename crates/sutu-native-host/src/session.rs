use crate::{
    Brush, CaptureTool, HostState, Ingress, IngressError, PanelAction, PanelError, PanelReply,
    PanelRequest, Route, Viewport,
};
use std::{collections::BTreeMap, sync::Arc};
use sutu_input::types::{InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::{
    rasterize_cpu, Candidate, Complete, CpuTile, Engine, EngineError, Job, LayerBlend, LayerEdit,
    LayerId, PixelRect, PixelSelection, RequestId, Snapshot, Source, Ticket, TileData,
};
use sutu_native_protocol::{
    CanvasTool, PanelBlendMode, PanelLayer, PanelLayerEdit, LAYER_DISPLAY_NAME_BYTES,
    LAYER_PAGE_SIZE,
};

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
    brush: Brush,
    tool: CanvasTool,
    pan_modifier: bool,
    pan_delta: [f64; 2],
    config_revision: u64,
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
            brush,
            tool: CanvasTool::Brush,
            pan_modifier: false,
            pan_delta: [0.; 2],
            config_revision: 0,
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
        self.panel_lease = self
            .panel_lease
            .checked_add(1)
            .ok_or(HostError::InvalidLease)?;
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
            brush_size: self.brush.diameter(),
            tool: self.tool,
            pixel_selection_revision: snapshot.pixel_selection().revision,
            has_pixel_selection: snapshot.pixel_selection().shape != PixelSelection::Unrestricted,
            can_delete_selection: matches!(
                snapshot.pixel_selection().shape,
                PixelSelection::Rect(_)
            ) && self.layer_editable,
            round_brush: self
                .brush
                .round_state(self.ingress.backend() == InputSourceV3::PointerEvent),
            undo,
            redo,
            drawing: self.ingress.held() || self.engine.queue_len() != 0,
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
            self.brush.smoothing_geometry_changed(scale)?;
            self.canvas_units_per_logical_pixel = scale;
        }
        Ok(())
    }
    pub fn snapshot(&self) -> Snapshot<T> {
        self.engine.snapshot()
    }

    pub fn selection_overlay(&self) -> Option<PixelRect> {
        match self
            .ingress
            .selection_draft()
            .unwrap_or(self.snapshot().pixel_selection().shape)
        {
            PixelSelection::Rect(rect) => Some(rect),
            _ => None,
        }
    }
    pub fn selection_drag_active(&self) -> bool {
        self.ingress.selection_draft().is_some()
    }
    /// Called by the owner only when a preview slot is available. No raster work
    /// occurs here. The prefix uses the same frozen brush as the final stroke.
    pub fn preview_key(&self) -> Option<sutu_native_engine::PreviewKey> {
        if self.engine.has_pending_discrete() {
            return None;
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
        let stroke = self.ingress.prefix();
        self.engine
            .preview_paint(key, stroke)
            .map(Some)
            .map_err(HostError::Engine)
    }
    pub fn admits_preview(&self, key: sutu_native_engine::PreviewKey) -> bool {
        self.preview_key() == Some(key) && !self.engine.requires_recovery()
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
        self.pan_modifier = false;
        self.pan_delta = [0.; 2];
        self.ingress.fence().map_err(HostError::Input)
    }

    /// Only admission and document sequencing happen on the owner. This never waits
    /// for an executor, and the OS message callback does not enter this method.
    pub fn admit_input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<RequestId>, HostError> {
        self.admit_input_scoped(generation, event, viewport, true)
    }

    pub(crate) fn admit_input_scoped(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
        allow_new_contact: bool,
    ) -> Result<Option<RequestId>, HostError> {
        if self.engine.requires_recovery() {
            return Err(HostError::Engine(EngineError::DeviceLost));
        }
        let snap = self.engine.snapshot();
        let rectangle = self.tool == CanvasTool::RectangleSelect;
        let tool = if self.pan_modifier {
            CaptureTool::Pan
        } else if rectangle {
            CaptureTool::Rectangle
        } else {
            CaptureTool::Paint(&self.brush)
        };
        let editable = if self.pan_modifier || rectangle {
            self.engine.queue_len() == 0
        } else {
            self.layer_editable && !self.engine.has_pending_discrete()
        };
        let route = self
            .ingress
            .route(
                generation,
                event,
                viewport,
                snap.size(),
                tool,
                editable && allow_new_contact,
            )
            .map_err(HostError::Input)?;
        let stroke = match route {
            Route::Finished(stroke) => stroke,
            Route::PanMoved(delta) => {
                for (i, d) in delta.into_iter().enumerate() {
                    self.pan_delta[i] += d;
                }
                return Ok(None);
            }
            Route::SelectionFinished(shape) => {
                self.set_pixel_selection(snap.revision(), shape)?;
                return Ok(None);
            }
            _ => return Ok(None),
        };
        let id = self.next_edit;
        self.next_edit = id
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        self.engine
            .submit(id, snap.revision(), Source::Human, stroke.stroke)
            .map_err(HostError::Engine)?;
        Ok(Some(id))
    }

    /// Commit a pixel selection only while capture is idle; the document
    /// owns selection history independently from the active layer.
    pub fn set_pixel_selection(
        &mut self,
        expected_revision: u64,
        shape: PixelSelection,
    ) -> Result<bool, HostError> {
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(HostError::Engine(EngineError::Busy));
        }
        self.engine
            .set_pixel_selection(expected_revision, shape)
            .map_err(HostError::Engine)
    }
    /// Delete only an explicitly selected rectangle. Unrestricted and empty
    /// are not permission to clear the whole layer: the separate legacy layer
    /// deletion command is intentionally not part of this primitive.
    pub fn admit_delete_selection(
        &mut self,
        expected_revision: u64,
        expected_layer: LayerId,
        expected_selection_revision: u64,
    ) -> Result<Option<RequestId>, HostError> {
        let root = self.engine.snapshot();
        if root.revision() != expected_revision
            || root.layer_id() != expected_layer
            || root.pixel_selection().revision != expected_selection_revision
        {
            return Err(HostError::Engine(EngineError::RevisionConflict));
        }
        match root.pixel_selection().shape {
            PixelSelection::Rect(rect) => self
                .admit_clear_rect(expected_revision, expected_layer, rect)
                .map(Some),
            _ => Ok(None),
        }
    }

    /// Complete-only rectangle deletion from the owner. A held stroke or
    /// unsettled transaction cannot be redirected to a different target.
    pub fn admit_clear_rect(
        &mut self,
        expected_revision: u64,
        expected_layer: LayerId,
        rect: PixelRect,
    ) -> Result<RequestId, HostError> {
        let root = self.engine.snapshot();
        if root.revision() != expected_revision || root.layer_id() != expected_layer {
            return Err(HostError::Engine(EngineError::RevisionConflict));
        }
        if self.ingress.active() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(HostError::Engine(EngineError::Busy));
        }
        let id = self.next_edit;
        let next = id
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        self.engine
            .submit(id, expected_revision, Source::Human, rect)
            .map_err(HostError::Engine)?;
        self.next_edit = next;
        Ok(id)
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
        Ok(self.engine.complete(ticket, result))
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
                    blend: match v.blend {
                        LayerBlend::Normal => PanelBlendMode::Normal,
                        LayerBlend::Multiply => PanelBlendMode::Multiply,
                        LayerBlend::Screen => PanelBlendMode::Screen,
                        LayerBlend::Overlay => PanelBlendMode::Overlay,
                        LayerBlend::Darken => PanelBlendMode::Darken,
                        LayerBlend::Lighten => PanelBlendMode::Lighten,
                        LayerBlend::Difference => PanelBlendMode::Difference,
                        LayerBlend::Exclusion => PanelBlendMode::Exclusion,
                        LayerBlend::HardLight => PanelBlendMode::HardLight,
                        LayerBlend::SoftLight => PanelBlendMode::SoftLight,
                    },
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

    fn apply(&mut self, action: PanelAction) -> Result<(), PanelError> {
        let is_undo = matches!(action, PanelAction::Undo { .. });
        match action {
            PanelAction::Inspect => Ok(()),
            PanelAction::SetTool {
                expected_config_revision,
                tool,
            } => {
                if expected_config_revision != self.config_revision {
                    return Err(PanelError::RevisionConflict);
                }
                if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
                    return Err(PanelError::Busy);
                }
                if tool != self.tool {
                    self.config_revision = self
                        .config_revision
                        .checked_add(1)
                        .ok_or(PanelError::Budget)?;
                    self.tool = tool;
                }
                Ok(())
            }
            PanelAction::Deselect {
                expected_doc_revision,
                expected_selection_revision,
            } => {
                if self.snapshot().pixel_selection().revision != expected_selection_revision {
                    return Err(PanelError::RevisionConflict);
                }
                self.set_pixel_selection(expected_doc_revision, PixelSelection::Unrestricted)
                    .map_err(host_panel_error)?;
                Ok(())
            }
            PanelAction::DeleteSelection {
                expected_doc_revision,
                expected_selection_revision,
                layer,
            } => {
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                self.admit_delete_selection(
                    expected_doc_revision,
                    layer,
                    expected_selection_revision,
                )
                .map_err(host_panel_error)?;
                Ok(())
            }
            PanelAction::SetBrushSize {
                expected_config_revision,
                diameter,
            } => {
                if expected_config_revision != self.config_revision {
                    return Err(PanelError::RevisionConflict);
                }
                if !(1..=512).contains(&diameter) {
                    return Err(PanelError::Rejected);
                }
                if self.brush.diameter() != diameter {
                    let rev = self
                        .config_revision
                        .checked_add(1)
                        .ok_or(PanelError::Budget)?;
                    self.brush.set_diameter(diameter).map_err(layer_error)?;
                    self.config_revision = rev;
                }
                Ok(())
            }
            PanelAction::EditRoundBrush {
                expected_config_revision,
                edit,
            } => {
                if expected_config_revision != self.config_revision {
                    return Err(PanelError::RevisionConflict);
                }
                // The ingress owns the frozen recipe of any held contact.
                // Editing the next recipe never mutates that stroke or history.
                let mut next = self.brush.clone();
                if next
                    .edit_round(
                        edit,
                        self.ingress.backend() == InputSourceV3::PointerEvent,
                        self.canvas_units_per_logical_pixel,
                    )
                    .map_err(layer_error)?
                {
                    let rev = self
                        .config_revision
                        .checked_add(1)
                        .ok_or(PanelError::Budget)?;
                    self.brush = next;
                    self.config_revision = rev;
                }
                Ok(())
            }
            PanelAction::Undo {
                expected_doc_revision,
            }
            | PanelAction::Redo {
                expected_doc_revision,
            } => {
                if expected_doc_revision != self.engine.snapshot().revision() {
                    return Err(PanelError::RevisionConflict);
                }
                if self.ingress.held() || self.engine.queue_len() != 0 {
                    return Err(PanelError::Busy);
                }
                let active_before = (self.engine.snapshot().layer_id(), self.active_page());
                let result = if is_undo {
                    self.engine.undo()
                } else {
                    self.engine.redo()
                };
                result.map_err(|_| PanelError::Rejected)?;
                let page = self.active_page();
                if active_before != (self.engine.snapshot().layer_id(), page) {
                    self.layer_page_start = page;
                }
                self.refresh_layer_page();
                Ok(())
            }
            PanelAction::LayerPage {
                expected_doc_revision,
                expected_layer_view_revision,
                start,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    false,
                )?;
                if start >= self.engine.snapshot().layer_count() || start % LAYER_PAGE_SIZE != 0 {
                    return Err(PanelError::Rejected);
                }
                if start != self.layer_page_start {
                    self.layer_view_revision = self.bump_layer_view()?;
                    self.layer_page_start = start;
                    self.refresh_layer_page();
                }
                Ok(())
            }
            PanelAction::LayerAdd {
                expected_doc_revision,
                expected_layer_view_revision,
                name,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let next = self.bump_layer_view()?;
                self.engine.add_raster_layer(name).map_err(layer_error)?;
                self.layer_view_revision = next;
                self.layer_page_start = self.active_page();
                self.refresh_layer_page();
                Ok(())
            }
            PanelAction::LayerSelect {
                expected_doc_revision,
                expected_layer_view_revision,
                layer,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                if self.engine.snapshot().layer_id() != layer
                    || self.layer_page_start != self.active_page()
                {
                    let next = self.bump_layer_view()?;
                    self.engine.select_layer(layer).map_err(layer_error)?;
                    self.layer_view_revision = next;
                    let page = self.active_page();
                    if page != self.layer_page_start {
                        self.layer_page_start = page;
                        self.refresh_layer_page();
                    } else {
                        self.layer_editable = self.engine.snapshot().target_editable();
                    }
                }
                Ok(())
            }
            PanelAction::LayerEdit {
                expected_doc_revision,
                expected_layer_view_revision,
                layer,
                edit,
            } => {
                self.check_layer_request(
                    expected_doc_revision,
                    expected_layer_view_revision,
                    true,
                )?;
                let layer = LayerId::from_raw(layer).map_err(layer_error)?;
                let next = self.bump_layer_view()?;
                let active_before = (self.engine.snapshot().layer_id(), self.active_page());
                let edit = match edit {
                    PanelLayerEdit::Rename { name } => LayerEdit::Rename(name),
                    PanelLayerEdit::Opacity { value } => LayerEdit::Opacity(value),
                    PanelLayerEdit::Blend { value } => LayerEdit::Blend(match value {
                        PanelBlendMode::Normal => LayerBlend::Normal,
                        PanelBlendMode::Multiply => LayerBlend::Multiply,
                        PanelBlendMode::Screen => LayerBlend::Screen,
                        PanelBlendMode::Overlay => LayerBlend::Overlay,
                        PanelBlendMode::Darken => LayerBlend::Darken,
                        PanelBlendMode::Lighten => LayerBlend::Lighten,
                        PanelBlendMode::Difference => LayerBlend::Difference,
                        PanelBlendMode::Exclusion => LayerBlend::Exclusion,
                        PanelBlendMode::HardLight => LayerBlend::HardLight,
                        PanelBlendMode::SoftLight => LayerBlend::SoftLight,
                    }),
                    PanelLayerEdit::Visible { value } => LayerEdit::Visible(value),
                    PanelLayerEdit::Locked { value } => LayerEdit::Locked(value),
                    PanelLayerEdit::MoveTo { index } => LayerEdit::MoveTo(index),
                    PanelLayerEdit::Delete => LayerEdit::Delete,
                };
                if self
                    .engine
                    .edit_layer(expected_doc_revision, layer, edit)
                    .map_err(layer_error)?
                {
                    self.layer_view_revision = next;
                    let page = self.active_page();
                    if active_before != (self.engine.snapshot().layer_id(), page) {
                        self.layer_page_start = page;
                    }
                    self.refresh_layer_page();
                }
                Ok(())
            }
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
