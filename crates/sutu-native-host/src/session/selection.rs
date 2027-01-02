//! Selection UI and discrete edits share the document owner, independent of paint profiles.
use super::*;
use sutu_native_engine::{PixelRect, SelectionCombine};
#[derive(Default)]
pub(super) struct SelectionModes {
    next: SelectionCombine,
    captured: Option<SelectionCombine>,
}
impl SelectionModes {
    pub(super) fn begin(&mut self) {
        self.captured = Some(self.next);
    }
    pub(super) fn cancel(&mut self) {
        self.captured = None;
    }
    fn take(&mut self) -> SelectionCombine {
        self.captured.take().unwrap_or_default()
    }
}
impl<T: TileData> HostSession<T> {
    pub fn selection_tool_active(&self) -> bool {
        matches!(
            self.tool,
            CanvasTool::RectangleSelect | CanvasTool::LassoSelect
        )
    }
    /// The modifier selects the next admitted Down, never changes a held shape.
    pub fn set_selection_modifiers(&mut self, shift: bool, control: bool) {
        self.selection_modes.next = SelectionCombine::from_modifiers(shift, control);
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn retains_selection(&self) -> bool {
        self.selection_modes
            .captured
            .is_some_and(|mode| mode != SelectionCombine::Replace)
            && self.snapshot().pixel_selection().shape != PixelSelection::Unrestricted
    }
    pub(super) fn finish_selection_shape(
        &mut self,
        root: &Snapshot<T>,
        shape: PixelSelection,
    ) -> Result<(), HostError> {
        let mode = self.selection_modes.take();
        let next = root
            .pixel_selection()
            .shape
            .combined(&shape, mode, root.size())
            .map_err(HostError::Engine)?;
        self.set_pixel_selection(root.revision(), next)?;
        Ok(())
    }
    pub fn selection_overlay(&self) -> Option<PixelRect> {
        if self.transform.is_some() {
            return None;
        }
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
            || self.ingress.lasso_draft().is_some()
            || self.ingress.gradient_draft().is_some()
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn lasso_draft_identity(&self) -> Option<(u64, u64, u64)> {
        self.ingress.lasso_draft_identity()
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn lasso_draft(&self) -> Option<&[[f64; 2]]> {
        self.ingress.lasso_draft()
    }
    /// Commit a pixel selection only while capture is idle; the document
    /// owns selection history independently from the active layer.
    pub fn set_pixel_selection(
        &mut self,
        expected_revision: u64,
        shape: PixelSelection,
    ) -> Result<bool, HostError> {
        if self.feather.running()
            || self.ingress.held()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(HostError::Engine(EngineError::Busy));
        }
        let changed = self
            .engine
            .set_pixel_selection(expected_revision, shape)
            .map_err(HostError::Engine)?;
        if changed {
            self.feather.error = None;
        }
        Ok(changed)
    }
    pub(super) fn select_all_or_invert(
        &mut self,
        expected_doc: u64,
        expected_selection: u64,
        invert: bool,
    ) -> Result<(), PanelError> {
        if self.feather.running()
            || self.ingress.held()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(PanelError::Busy);
        }
        let root = self.snapshot();
        let current = root.pixel_selection();
        if root.revision() != expected_doc || current.revision != expected_selection {
            return Err(PanelError::RevisionConflict);
        }
        let shape = if invert {
            current.shape.inverted(root.size()).map_err(layer_error)?
        } else {
            PixelSelection::select_all(root.size())
        };
        self.set_pixel_selection(expected_doc, shape)
            .map_err(host_panel_error)?;
        Ok(())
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
            PixelSelection::Mask(mask) => self
                .admit_discrete(
                    expected_revision,
                    expected_layer,
                    sutu_native_engine::RasterEdit::ClearMask(mask),
                )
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
        self.admit_discrete(expected_revision, expected_layer, rect.into())
    }
    pub(super) fn admit_discrete(
        &mut self,
        expected_revision: u64,
        expected_layer: LayerId,
        edit: sutu_native_engine::RasterEdit,
    ) -> Result<RequestId, HostError> {
        let root = self.engine.snapshot();
        if root.revision() != expected_revision || root.layer_id() != expected_layer {
            return Err(HostError::Engine(EngineError::RevisionConflict));
        }
        if self.feather.running()
            || self.ingress.active()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(HostError::Engine(EngineError::Busy));
        }
        let id = self.next_edit;
        let next = id
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        self.engine
            .submit_local(id, expected_revision, edit)
            .map_err(HostError::Engine)?;
        self.next_edit = next;
        Ok(id)
    }
}
