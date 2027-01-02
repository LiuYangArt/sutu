//! Global pen response settings: a panel-only edit, never a document curve.
use super::*;
use sutu_native_protocol::PressureCurveState;
impl<T: TileData> HostSession<T> {
    pub(super) fn pressure_state(&self) -> Option<PressureCurveState> {
        Some(PressureCurveState {
            session: self.pressure_session?,
            points: self.brush.pressure_points()?.to_vec(),
        })
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn cancel_pressure(&mut self) -> Result<bool, PanelError> {
        let Some(session) = self.pressure_session else {
            return Ok(false);
        };
        self.finish_pressure(session, self.config_revision, None)?;
        Ok(true)
    }
    pub(super) fn begin_pressure(&mut self, expected: u64) -> Result<(), PanelError> {
        if self.config_revision != expected {
            return Err(PanelError::RevisionConflict);
        }
        if self.ingress.held() || self.engine.queue_len() != 0 || self.in_flight.is_some() {
            return Err(PanelError::Busy);
        }
        if !matches!(self.tool, CanvasTool::Brush | CanvasTool::Eraser)
            || self.pick_modifier()
            || self.panel_lease == 0
            || self.brush.pressure_points().is_none()
        {
            return Err(PanelError::Rejected);
        }
        let next = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.pressure_session = Some(next);
        self.config_revision = next;
        Ok(())
    }
    pub(super) fn finish_pressure(
        &mut self,
        session: u64,
        expected: u64,
        points: Option<Vec<[u8; 2]>>,
    ) -> Result<(), PanelError> {
        if self.pressure_session != Some(session) || self.config_revision != expected {
            return Err(PanelError::RevisionConflict);
        }
        let next = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        if let Some(points) = points {
            self.brush
                .set_pressure_points(points)
                .map_err(layer_error)?;
        }
        self.pressure_session = None;
        self.config_revision = next;
        Ok(())
    }
}
