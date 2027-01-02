//! Selection UI and discrete edits share the document owner, independent of paint profiles.
use super::*;
use sutu_native_engine::PixelRect;
impl<T: TileData> HostSession<T> {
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
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(HostError::Engine(EngineError::Busy));
        }
        self.engine
            .set_pixel_selection(expected_revision, shape)
            .map_err(HostError::Engine)
    }
    pub(super) fn select_all_or_invert(
        &mut self,
        expected_doc: u64,
        expected_selection: u64,
        invert: bool,
    ) -> Result<(), PanelError> {
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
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
        if self.ingress.active() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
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
