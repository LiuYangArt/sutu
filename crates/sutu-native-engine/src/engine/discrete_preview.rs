//! Non-authoritative discrete tool preview recipes.
use super::*;
impl<T: TileData> Engine<T> {
    pub fn validate_gradient_fill(
        &self,
        fill: &crate::gradient::GradientFill,
    ) -> Result<bool, EngineError> {
        self.ensure_live()?;
        if !self.current.target_editable() {
            return Err(EngineError::LayerNotEditable);
        }
        Ok(!crate::gradient::plan_gradient(&self.current, fill, self.limits)?.is_empty())
    }
    pub fn preview_gradient(
        &self,
        key: crate::PreviewKey,
        fill: Arc<crate::gradient::GradientFill>,
    ) -> Result<crate::PreviewWork<T>, EngineError> {
        self.ensure_live()?;
        if key.domain != crate::PreviewDomain::Gradient
            || key.document != self.current.document()
            || key.revision != self.current.revision()
            || key.layer != self.current.layer_id()
            || key.pending.is_some()
            || !key.active
        {
            return Err(EngineError::RevisionConflict);
        }
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        if !self.current.target_editable() {
            return Err(EngineError::LayerNotEditable);
        }
        crate::gradient::plan_gradient(&self.current, &fill, self.limits)?;
        Ok(crate::PreviewWork {
            key,
            snapshot: self.snapshot(),
            content: crate::preview::PreviewContent::Gradient(fill),
            limits: self.limits,
        })
    }

    pub fn validate_transform_source(&self, source: crate::PixelRect) -> Result<(), EngineError> {
        self.ensure_live()?;
        source.validate(self.current.size())?;
        crate::transform::source_scratch_tiles(source, self.limits).map(|_| ())
    }

    pub fn preview_transform(
        &self,
        key: crate::PreviewKey,
        edit: Arc<crate::transform::TransformEdit>,
    ) -> Result<crate::PreviewWork<T>, EngineError> {
        self.ensure_live()?;
        if key.domain != crate::PreviewDomain::Transform
            || key.document != self.current.document()
            || key.revision != self.current.revision()
            || key.layer != self.current.layer_id()
            || key.pending.is_some()
            || !key.active
        {
            return Err(EngineError::RevisionConflict);
        }
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        if !self.current.target_editable() {
            return Err(EngineError::LayerNotEditable);
        }
        crate::transform::plan_transform(&self.current, &edit, self.limits)?;
        Ok(crate::PreviewWork {
            key,
            snapshot: self.snapshot(),
            content: crate::preview::PreviewContent::Transform(edit),
            limits: self.limits,
        })
    }
}
