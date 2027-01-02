//! Owner-local tool settings and the latest cursor sample intent. No GPU or UI
//! dependency; stale results cannot mutate the next paint recipe.
use super::*;
use sutu_native_protocol::RoundBrushEdit;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PickIntent {
    pub document: u64,
    pub tool: CanvasTool,
    pub revision: u64,
    pub config: u64,
    pub layer_view_revision: u64,
    pub viewport: u64,
    pub generation: u64,
    pub stroke: u64,
    pub seq: u64,
    pub point: Option<[u32; 2]>,
    pub sample_size: u16,
}
pub(super) struct PickInbox {
    pub sample_size: u16,
    latest: Option<PickIntent>,
    queued: bool,
}
impl Default for PickInbox {
    fn default() -> Self {
        Self {
            sample_size: 1,
            latest: None,
            queued: false,
        }
    }
}
impl PickInbox {
    pub(super) fn clear(&mut self) {
        self.latest = None;
        self.queued = false;
    }
    fn note(&mut self, intent: PickIntent) {
        // Consecutive same-pixel moves and Up do not cause another sample.
        if self.latest.is_some_and(|mut old| {
            old.seq = intent.seq;
            old == intent
        }) {
            return;
        }
        self.latest = Some(intent);
        self.queued = true;
    }
}

/// Owner-local authorization for one read-only picker result. No path or
/// decoded mask crosses the panel protocol.
#[cfg(feature = "gpu-brush-assets")]
#[derive(Debug, Eq, PartialEq)]
pub struct BrushTipTicket {
    document: u64,
    revision: u64,
    config: u64,
    generation: u64,
    lease: u64,
}

impl<T: TileData> HostSession<T> {
    pub(super) fn panel_round_brush(&self) -> Option<sutu_native_protocol::RoundBrushState> {
        if self.tool == CanvasTool::Gradient {
            return None;
        }
        (if self.temporary_eyedropper() {
            self.brush.foreground()
        } else {
            self.brush.active()
        })
        .round_state(self.ingress.backend() == InputSourceV3::PointerEvent)
    }
    fn config_next(&self, expected: u64) -> Result<u64, PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        self.config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)
    }
    fn check_tool_idle(&self) -> Result<(), PanelError> {
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(PanelError::Busy);
        }
        Ok(())
    }
    pub(super) fn set_tool(&mut self, expected: u64, tool: CanvasTool) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        self.check_tool_idle()?;
        if tool != self.tool || self.pick_modifier() {
            let rev = self.config_next(expected)?;
            self.brush
                .select(tool, self.canvas_units_per_logical_pixel)
                .map_err(layer_error)?;
            self.config_revision = rev;
            self.tool = tool;
            self.move_tool.clear();
            self.pick_modifier = false;
            self.pick.clear();
        }
        Ok(())
    }
    pub(super) fn set_pick_size(&mut self, expected: u64, size: u16) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if (self.tool != CanvasTool::Eyedropper && !self.temporary_eyedropper())
            || !sutu_native_protocol::EYEDROPPER_SAMPLE_SIZES.contains(&size)
        {
            return Err(PanelError::Rejected);
        }
        self.check_tool_idle()?;
        if self.pick.sample_size != size {
            self.config_revision = self.config_next(expected)?;
            self.pick.sample_size = size;
            self.pick.clear();
        }
        Ok(())
    }
    pub(super) fn set_brush_size(
        &mut self,
        expected: u64,
        diameter: u16,
    ) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if self.tool == CanvasTool::Eyedropper || self.temporary_eyedropper() {
            return Err(PanelError::Rejected);
        }
        if !(1..=self.brush.active().max_diameter()).contains(&diameter) {
            return Err(PanelError::Rejected);
        }
        if self.brush.active().diameter() != diameter {
            let rev = self.config_next(expected)?;
            self.brush
                .active_mut()
                .set_diameter(diameter)
                .map_err(layer_error)?;
            self.config_revision = rev;
        }
        Ok(())
    }
    pub(super) fn edit_round_brush(
        &mut self,
        expected: u64,
        edit: RoundBrushEdit,
    ) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if self.tool == CanvasTool::Eyedropper || self.temporary_eyedropper() {
            return Err(PanelError::Rejected);
        }
        // The ingress has frozen any held paint recipe.
        self.brush.validate_edit(&edit).map_err(layer_error)?;
        let mut next = self.brush.active().clone();
        if next
            .edit_round(
                edit,
                self.ingress.backend() == InputSourceV3::PointerEvent,
                self.canvas_units_per_logical_pixel,
            )
            .map_err(layer_error)?
        {
            let rev = self.config_next(expected)?;
            *self.brush.active_mut() = next;
            self.config_revision = rev;
        }
        Ok(())
    }
    pub(super) fn request_brush_tip(&mut self, expected_config: u64) -> Result<(), PanelError> {
        #[cfg(all(windows, feature = "gpu-brush-assets", feature = "gpu-psd-copy"))]
        {
            if self.requested_tip.is_some() {
                return Err(PanelError::Busy);
            }
            self.requested_tip = Some(self.begin_brush_tip_change(expected_config)?);
            Ok(())
        }
        #[cfg(not(all(windows, feature = "gpu-brush-assets", feature = "gpu-psd-copy")))]
        {
            let _ = expected_config;
            Err(PanelError::Rejected)
        }
    }
    pub(super) fn reset_brush_tip(&mut self, expected_config: u64) -> Result<(), PanelError> {
        #[cfg(feature = "gpu-brush-assets")]
        {
            let ticket = self.begin_brush_tip_change(expected_config)?;
            self.apply_brush_tip_change(ticket, None)
        }
        #[cfg(not(feature = "gpu-brush-assets"))]
        {
            let _ = expected_config;
            Err(PanelError::Rejected)
        }
    }

    #[cfg(feature = "gpu-brush-assets")]
    pub fn take_requested_brush_tip(&mut self) -> Option<BrushTipTicket> {
        self.requested_tip.take()
    }

    #[cfg(feature = "gpu-brush-assets")]
    pub fn begin_brush_tip_change(
        &self,
        expected_config: u64,
    ) -> Result<BrushTipTicket, PanelError> {
        if expected_config != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if self.tool != CanvasTool::Brush
            || self.temporary_eyedropper()
            || self.pan_modifier()
            || !matches!(self.brush.active(), Brush::Round(_))
        {
            return Err(PanelError::Rejected);
        }
        self.check_tool_idle()?;
        let root = self.engine.snapshot();
        Ok(BrushTipTicket {
            document: root.document(),
            revision: root.revision(),
            config: self.config_revision,
            generation: self.ingress.generation(),
            lease: self.panel_lease,
        })
    }

    /// Only the locally gated native modal may retire its expected focus fence.
    #[cfg(all(windows, feature = "gpu-brush-assets", feature = "gpu-psd-copy"))]
    pub(crate) fn renew_modal_tip_ticket(
        &self,
        mut old: BrushTipTicket,
    ) -> Result<BrushTipTicket, PanelError> {
        let fresh = self.begin_brush_tip_change(old.config)?;
        old.generation = fresh.generation;
        if old != fresh {
            return Err(PanelError::RevisionConflict);
        }
        Ok(fresh)
    }

    #[cfg(feature = "gpu-brush-assets")]
    pub fn apply_brush_tip_change(
        &mut self,
        ticket: BrushTipTicket,
        tip: Option<sutu_native_engine::brush::StaticTip>,
    ) -> Result<(), PanelError> {
        if ticket != self.begin_brush_tip_change(ticket.config)? {
            return Err(PanelError::RevisionConflict);
        }
        let Brush::Round(recipe) = self.brush.active() else {
            return Err(PanelError::Rejected);
        };
        if recipe.static_tip() == tip.as_ref() {
            return Ok(());
        }
        let next_revision = self.config_next(ticket.config)?;
        *self.brush.active_mut() = Brush::Round(recipe.clone().with_static_tip(tip));
        self.config_revision = next_revision;
        self.pick.clear();
        Ok(())
    }

    pub fn supports_temporary_pick(&self) -> bool {
        self.transform.is_none()
            && self.pressure_session.is_none()
            && matches!(self.tool, CanvasTool::Brush | CanvasTool::Eraser)
            && matches!(self.brush.active(), Brush::Round(_))
    }
    pub fn pick_modifier(&self) -> bool {
        self.pick_modifier && self.supports_temporary_pick()
    }
    pub fn temporary_eyedropper(&self) -> bool {
        self.supports_temporary_pick()
            && (self.ingress.pick_active() || (self.pick_modifier() && !self.ingress.held()))
    }
    pub fn set_pick_modifier(&mut self, held: bool) {
        self.pick_modifier = held && self.supports_temporary_pick();
    }
    // A WinTab-only idle modifier fence retires ambiguous old raw packets.
    // Preserve only a known terminal sample, not an in-progress contact.
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn terminal_pick(&self) -> Option<(PickIntent, bool)> {
        if self.ingress.held() {
            return None;
        }
        self.pick
            .latest
            .filter(|i| {
                matches!(i.tool, CanvasTool::Brush | CanvasTool::Eraser) && self.current_pick(*i)
            })
            .map(|i| (i, self.pick.queued))
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn resume_terminal_pick(&mut self, old: PickIntent, queued: bool) -> PickIntent {
        let new = PickIntent {
            generation: self.ingress.generation(),
            ..old
        };
        self.pick.latest = Some(new);
        self.pick.queued = queued;
        new
    }
    pub(super) fn record_pick(
        &mut self,
        generation: u64,
        viewport: u64,
        ids: (u64, u64),
        point: Option<[u32; 2]>,
    ) {
        let root = self.engine.snapshot();
        self.pick.note(PickIntent {
            document: root.document(),
            tool: self.tool,
            revision: root.revision(),
            config: self.config_revision,
            layer_view_revision: self.layer_view_revision,
            viewport,
            generation,
            stroke: ids.0,
            seq: ids.1,
            point,
            sample_size: if self.tool == CanvasTool::Move {
                1
            } else {
                self.pick.sample_size
            },
        });
    }
    pub fn current_pick(&self, intent: PickIntent) -> bool {
        let root = self.engine.snapshot();
        self.tool == intent.tool
            && (self.tool == CanvasTool::Eyedropper
                || self.supports_temporary_pick()
                || (self.tool == CanvasTool::Move
                    && self.transform.is_none()
                    && self.layer_view_revision == intent.layer_view_revision))
            && self.ingress.generation() == intent.generation
            && self.config_revision == intent.config
            && root.document() == intent.document
            && root.revision() == intent.revision
            && self.pick.latest == Some(intent)
    }
    pub fn queued_pick(&self) -> Option<PickIntent> {
        self.pick.latest.filter(|_| self.pick.queued)
    }
    pub fn handled_pick(&mut self, intent: PickIntent) {
        if self.pick.latest == Some(intent) {
            self.pick.queued = false;
        }
    }
    pub(super) fn layer_pick_pending(&self) -> bool {
        self.pick
            .latest
            .is_some_and(|intent| intent.tool == CanvasTool::Move && self.current_pick(intent))
    }
    pub fn retire_layer_pick(&mut self, intent: PickIntent) {
        if intent.tool == CanvasTool::Move && self.pick.latest == Some(intent) {
            self.pick.clear();
        }
    }
    pub(super) fn select_layer_owner(&mut self, layer: LayerId) -> Result<bool, PanelError> {
        if self.engine.snapshot().layer_id() == layer && self.layer_page_start == self.active_page()
        {
            return Ok(false);
        }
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
        Ok(true)
    }
    pub fn commit_layer_pick(
        &mut self,
        intent: PickIntent,
        layer: Option<LayerId>,
    ) -> Result<bool, PanelError> {
        if intent.tool != CanvasTool::Move
            || !self.current_pick(intent)
            || self.pick.queued
            || intent.point.is_none()
        {
            return Ok(false);
        }
        self.pick.clear();
        let Some(layer) = layer else {
            return Ok(false);
        };
        if self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Ok(false);
        }
        if !self
            .snapshot()
            .layer_info()
            .any(|info| info.id == layer && info.visible && info.opacity != 0)
        {
            return Ok(false);
        }
        self.select_layer_owner(layer)
    }
    pub fn commit_pick(&mut self, intent: PickIntent, rgb: [u8; 3]) -> Result<bool, PanelError> {
        if intent.tool == CanvasTool::Move
            || !self.current_pick(intent)
            || intent.point.is_none()
            || self.pick.queued
        {
            return Ok(false);
        }
        let before = self.config_revision;
        let mut next = self.brush.foreground().clone();
        if next
            .edit_round(
                RoundBrushEdit::Color { rgb },
                self.ingress.backend() == InputSourceV3::PointerEvent,
                self.canvas_units_per_logical_pixel,
            )
            .map_err(layer_error)?
        {
            let rev = self.config_next(intent.config)?;
            *self.brush.foreground_mut() = next;
            self.config_revision = rev;
        }
        // Subsequent same-pixel Move/Up remains deduplicated despite our own
        // foreground update changing the config revision.
        self.pick.latest = Some(PickIntent {
            config: self.config_revision,
            ..intent
        });
        Ok(self.config_revision != before)
    }
}
