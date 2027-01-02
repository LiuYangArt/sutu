//! Owner-bounded adjustment session. Preview has no authority to publish.
use super::*;
use sutu_native_engine::{
    CurveEndpoints, CurvesLuts, NaturalCurve, PreviewDomain, PreviewKey, RasterEdit,
};
use sutu_native_protocol::{CurvePoints, CurvesState, MAX_CURVE_POINTS};

pub(super) struct CurvesSession {
    id: u64,
    sequence: u64,
    document: u64,
    revision: u64,
    layer: LayerId,
    lease: u64,
    preview: bool,
    pub(super) luts: Arc<CurvesLuts>,
}
impl CurvesSession {
    pub(super) fn state(&self) -> CurvesState {
        CurvesState {
            session: self.id,
            sequence: self.sequence,
            preview: self.preview,
        }
    }
}
impl<T: TileData> HostSession<T> {
    pub fn cancel_curves(&mut self) -> Result<bool, PanelError> {
        if self.curves.is_none() {
            return Ok(false);
        }
        self.config_revision = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.curves = None;
        Ok(true)
    }
    pub(super) fn curves_preview_key(&self) -> Option<PreviewKey> {
        let s = self.curves.as_ref()?;
        if !s.preview || s.luts.is_identity() {
            return None;
        }
        Some(PreviewKey {
            domain: PreviewDomain::Curves,
            document: s.document,
            revision: s.revision,
            layer: s.layer,
            generation: self.ingress.generation(),
            pending: None,
            active: true,
            stroke: s.id,
            stroke_start: s.id,
            sequence: s.sequence,
        })
    }
    pub(super) fn begin_curves(&mut self, expected: u64, layer: u64) -> Result<(), PanelError> {
        let root = self.snapshot();
        if root.revision() != expected || root.layer_id().get() != layer {
            return Err(PanelError::RevisionConflict);
        }
        if self.curves.is_some()
            || self.ingress.held()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(PanelError::Busy);
        }
        if !root.target_editable() || self.panel_lease == 0 {
            return Err(PanelError::Rejected);
        }
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.curves_serial = self
            .curves_serial
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.config_revision = config;
        self.pick.clear();
        self.cursor_screen = None;
        self.curves = Some(CurvesSession {
            id: self.curves_serial,
            sequence: 0,
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            lease: self.panel_lease,
            preview: true,
            luts: Arc::new(CurvesLuts::default()),
        });
        Ok(())
    }
    fn validate_curves(&self, id: u64, sequence: u64) -> Result<&CurvesSession, PanelError> {
        let s = self.curves.as_ref().ok_or(PanelError::RevisionConflict)?;
        let root = self.snapshot();
        if s.id != id
            || s.sequence != sequence
            || s.document != root.document()
            || s.revision != root.revision()
            || s.layer != root.layer_id()
            || s.lease != self.panel_lease
        {
            return Err(PanelError::RevisionConflict);
        }
        Ok(s)
    }
    pub(super) fn update_curves(
        &mut self,
        id: u64,
        sequence: u64,
        points: CurvePoints,
        preview: bool,
    ) -> Result<(), PanelError> {
        let old = self.validate_curves(id, sequence)?;
        let mut luts = CurvesLuts::default();
        for (channel, nodes) in points.iter().enumerate() {
            if !(2..=MAX_CURVE_POINTS).contains(&nodes.len())
                || nodes.windows(2).any(|v| v[0][0] >= v[1][0])
            {
                return Err(PanelError::Rejected);
            }
            luts.set(
                channel,
                NaturalCurve::new(nodes, CurveEndpoints::ControlPoints).lut(),
            );
        }
        // Same inputs need no new sequence; even disabled preview preflights
        // capacity for commit. Owner state is updated only after validation.
        if luts == *old.luts && preview == old.preview {
            return Ok(());
        }
        let next = sequence.checked_add(1).ok_or(PanelError::Budget)?;
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let key = PreviewKey {
            domain: PreviewDomain::Curves,
            document: old.document,
            revision: old.revision,
            layer: old.layer,
            generation: self.ingress.generation(),
            pending: None,
            active: true,
            stroke: id,
            stroke_start: id,
            sequence: next,
        };
        let luts = Arc::new(luts);
        self.engine
            .preview_curves(key, luts.clone())
            .map_err(layer_error)?;
        let s = self.curves.as_mut().unwrap();
        s.sequence = next;
        s.luts = luts;
        s.preview = preview;
        self.config_revision = config;
        Ok(())
    }
    pub(super) fn finish_curves(
        &mut self,
        id: u64,
        sequence: u64,
        apply: bool,
    ) -> Result<(), PanelError> {
        let old = self.validate_curves(id, sequence)?;
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        if apply && !old.luts.is_identity() {
            let (revision, layer, luts) = (old.revision, old.layer, old.luts.clone());
            self.admit_discrete(revision, layer, RasterEdit::Curves(luts))
                .map_err(host_panel_error)?;
        }
        self.curves = None;
        self.config_revision = config;
        Ok(())
    }
}
