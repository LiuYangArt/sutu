//! Owner-local tool settings and the latest cursor sample intent. No GPU or UI
//! dependency; stale results cannot mutate the next paint recipe.
use super::*;
use sutu_native_protocol::RoundBrushEdit;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PickIntent {
    pub document: u64,
    pub revision: u64,
    pub config: u64,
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

impl<T: TileData> HostSession<T> {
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
        if tool != self.tool {
            let rev = self.config_next(expected)?;
            self.brush
                .select(tool, self.canvas_units_per_logical_pixel)
                .map_err(layer_error)?;
            self.config_revision = rev;
            self.tool = tool;
            self.pick.clear();
        }
        Ok(())
    }
    pub(super) fn set_pick_size(&mut self, expected: u64, size: u16) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        if self.tool != CanvasTool::Eyedropper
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
            revision: root.revision(),
            config: self.config_revision,
            viewport,
            generation,
            stroke: ids.0,
            seq: ids.1,
            point,
            sample_size: self.pick.sample_size,
        });
    }
    pub fn current_pick(&self, intent: PickIntent) -> bool {
        let root = self.engine.snapshot();
        self.tool == CanvasTool::Eyedropper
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
    pub fn commit_pick(&mut self, intent: PickIntent, rgb: [u8; 3]) -> Result<bool, PanelError> {
        if !self.current_pick(intent) || intent.point.is_none() || self.pick.queued {
            return Ok(false);
        }
        let before = self.config_revision;
        self.edit_round_brush(intent.config, RoundBrushEdit::Color { rgb })?;
        // Subsequent same-pixel Move/Up remains deduplicated despite our own
        // foreground update changing the config revision.
        self.pick.latest = Some(PickIntent {
            config: self.config_revision,
            ..intent
        });
        Ok(self.config_revision != before)
    }
}
