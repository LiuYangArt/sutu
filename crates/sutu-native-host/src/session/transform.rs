//! Bounded, immutable-root free-transform session. Its draft never
//! publishes a document change; Apply submits exactly one existing edit.
use super::*;
use sutu_native_engine::{
    transform::{self, TransformEdit, TransformSelection},
    PixelRect, PreviewDomain, PreviewKey, RasterEdit, TILE_EDGE,
};
use sutu_native_protocol::{TransformMode, TransformSettings, TransformState};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum Purpose {
    #[default]
    Free,
    MoveLayer,
    MoveFloating,
}
pub(super) struct TransformSession {
    purpose: Purpose,
    id: u64,
    sequence: u64,
    document: u64,
    revision: u64,
    layer: LayerId,
    lease: u64,
    source: PixelRect,
    settings: TransformSettings,
    edit: Arc<TransformEdit>,
    soft: Vec<transform::warp::SoftDeformation>,
    drag: Option<TransformGesture>,
    drag_rejected: bool,
    bounds_pending: bool,
    exact_layer_bounds: bool,
    shift: bool,
}
impl TransformSession {
    pub(super) fn state(&self) -> TransformState {
        let [x, y] = self.source.min();
        let [r, b] = self.source.max();
        TransformState {
            session: self.id,
            sequence: self.sequence,
            source: [x, y, r, b],
            settings: self.settings,
            dragging: self.drag.is_some(),
            drag_rejected: self.drag_rejected,
            bounds_pending: self.bounds_pending,
            exact_layer_bounds: self.exact_layer_bounds,
            move_only: self.purpose != Purpose::Free,
        }
    }
    fn key(&self, generation: u64) -> PreviewKey {
        PreviewKey {
            domain: PreviewDomain::Transform,
            document: self.document,
            revision: self.revision,
            layer: self.layer,
            generation,
            pending: None,
            active: true,
            stroke: self.id,
            stroke_start: self.id,
            sequence: self.sequence,
        }
    }
}
#[path = "transform_geometry.rs"]
mod geometry;
use geometry::*;
#[path = "transform_move.rs"]
mod move_impl;

impl<T: TileData> HostSession<T> {
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn transform_active(&self) -> bool {
        self.transform.is_some()
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn set_transform_shift(&mut self, held: bool) {
        if let Some(s) = self.transform.as_mut() {
            s.shift = held;
        }
    }
    pub(super) fn transform_hit(&self, p: [f64; 2]) -> Option<Handle> {
        let s = self.transform.as_ref()?;
        if s.bounds_pending {
            return None;
        }
        hit(
            s.source,
            s.settings,
            p,
            self.canvas_units_per_logical_pixel,
            &s.edit,
        )
    }
    pub(super) fn begin_transform_drag(&mut self, handle: Handle, p: [f64; 2]) {
        if let Some(s) = self.transform.as_mut() {
            s.drag = Some(TransformGesture {
                handle,
                start: p,
                original: s.settings,
                original_edit: s.edit.clone(),
                original_soft: s.soft.clone(),
            });
            s.drag_rejected = false;
        }
    }
    pub(super) fn advance_transform_drag(&mut self, p: [f64; 2], finished: bool) {
        let Some(s) = self.transform.as_ref() else {
            return;
        };
        let Some(g) = s.drag.as_ref() else { return };
        let settings = drag_settings(s.source, g, p, s.shift);
        let soft = drag_soft(s.source, g, p);
        let result = self.update_transform_draft(s.id, s.sequence, settings, soft);
        if let Some(s) = self.transform.as_mut() {
            s.drag_rejected = result.is_err();
            if finished {
                s.drag = None;
            }
        }
    }
    pub(super) fn cancel_transform_drag(&mut self) -> Result<(), IngressError> {
        // Up is accepted, its frozen document coordinates do not change
        // when a subsequent viewport/focus fence arrives before cold bounds.
        if self.released_layer_move() {
            return Ok(());
        }
        let fresh = self.move_tool.gesture.take().is_some_and(|g| g.fresh);
        if fresh && self.moving_transform() {
            self.cancel_transform()
                .map_err(|_| IngressError::ResetRequired)?;
            return Ok(());
        }
        if let Some(s) = self.transform.as_mut() {
            if let Some(g) = s.drag.take() {
                if s.settings != g.original || s.soft != g.original_soft {
                    s.sequence = s
                        .sequence
                        .checked_add(1)
                        .ok_or(IngressError::ResetRequired)?;
                    self.config_revision = self
                        .config_revision
                        .checked_add(1)
                        .ok_or(IngressError::ResetRequired)?;
                    s.settings = g.original;
                    s.edit = g.original_edit;
                    s.soft = g.original_soft;
                }
                s.drag_rejected = false;
            }
        }
        Ok(())
    }
    pub(super) fn transform_drag_active(&self) -> bool {
        self.move_tool.pending() || self.transform.as_ref().is_some_and(|s| s.drag.is_some())
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn transform_session_id(&self) -> Option<(u64, TransformMode, bool)> {
        self.transform
            .as_ref()
            .filter(|s| !s.bounds_pending)
            .map(|s| (s.id, s.settings.mode, s.purpose != Purpose::Free))
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn transform_guide(&self) -> Option<Arc<[[f32; 4]]>> {
        let s = self.transform.as_ref()?;
        if s.bounds_pending || s.purpose == Purpose::MoveLayer {
            return None;
        }
        if s.purpose == Purpose::MoveFloating {
            return self.move_guide(s);
        }
        let q = s.edit.destination();
        let mut lines = Vec::with_capacity(41);
        let mut line = |a: [f64; 2], b: [f64; 2]| {
            lines.push([a[0] as f32, a[1] as f32, b[0] as f32, b[1] as f32])
        };
        if s.settings.mode == TransformMode::Warp {
            let surface = warp_surface_with_soft(s.source, s.settings, &s.soft);
            let forward = s.edit.inverse().inverse()?;
            let lo = s.source.min().map(f64::from);
            let hi = s.source.max().map(f64::from);
            let eval = |u: f64, v: f64| {
                if s.edit.warp().is_some() {
                    surface.evaluate(u, v)
                } else {
                    // Undeformed perspective maps the grid with the actual homography.
                    forward
                        .project([lo[0] + (hi[0] - lo[0]) * u, lo[1] + (hi[1] - lo[1]) * v])
                        .unwrap_or_else(|| surface.evaluate(u, v))
                }
            };
            for grid in 0..4 {
                let u = grid as f64 / 3.;
                for step in 0..24 {
                    let a = step as f64 / 24.;
                    let b = (step + 1) as f64 / 24.;
                    line(eval(u, a), eval(u, b));
                    line(eval(a, u), eval(b, u));
                }
            }
            for (i, corner) in q.into_iter().enumerate() {
                for handle in surface.handles[i] {
                    line(corner, handle);
                }
            }
        } else if let Some(warp) = s.edit.warp() {
            let boundary = warp.boundary();
            for i in 0..boundary.len() {
                line(boundary[i], boundary[(i + 1) % boundary.len()]);
            }
        } else {
            for i in 0..4 {
                line(q[i], q[(i + 1) % 4]);
            }
        }
        let unit = self.canvas_units_per_logical_pixel;
        let r = 4. * unit;
        if s.settings.mode == TransformMode::Free {
            line(
                point_for(s.source, s.settings, 0., -1.),
                rotate_handle(s.source, s.settings, unit),
            );
        }
        for (_, p) in handles(s.source, s.settings, unit, &s.edit) {
            let corners = [
                [p[0] - r, p[1] - r],
                [p[0] + r, p[1] - r],
                [p[0] + r, p[1] + r],
                [p[0] - r, p[1] + r],
            ];
            for i in 0..4 {
                line(corners[i], corners[(i + 1) % 4]);
            }
        }
        Some(lines.into())
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn apply_current_transform(&mut self) -> Result<bool, PanelError> {
        let Some(s) = self.transform.as_ref() else {
            return Ok(false);
        };
        self.finish_transform(s.id, s.sequence, true)?;
        Ok(true)
    }
    pub fn cancel_transform(&mut self) -> Result<bool, PanelError> {
        let cancelled_move = self.move_tool.pending();
        self.move_tool.clear();
        if self.transform.is_none() {
            return Ok(cancelled_move);
        }
        self.config_revision = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.transform = None;
        Ok(true)
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn enable_exact_transform_bounds(&mut self) {
        self.exact_transform_bounds = true;
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn pending_transform_bounds(&self) -> Option<u64> {
        self.transform
            .as_ref()
            .filter(|s| s.bounds_pending)
            .map(|s| s.id)
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn complete_transform_bounds(
        &mut self,
        id: u64,
        result: Result<Option<PixelRect>, EngineError>,
    ) -> Result<bool, PanelError> {
        if self.pending_transform_bounds() != Some(id) {
            return Ok(false);
        }
        let old = self.validate_transform(id, 0)?;
        let provisional = old.source;
        let prepared = (|| {
            let source = result.map_err(layer_error)?.ok_or(PanelError::Rejected)?;
            if (0..2).any(|i| {
                source.min()[i] < provisional.min()[i] || source.max()[i] > provisional.max()[i]
            }) {
                return Err(PanelError::Rejected);
            }
            self.engine
                .validate_transform_source(source)
                .map_err(layer_error)?;
            let edit =
                Arc::new(make_edit(source, TransformSettings::default()).map_err(layer_error)?);
            Ok((source, edit))
        })();
        match prepared {
            Ok((source, edit)) => {
                let config = self
                    .config_revision
                    .checked_add(1)
                    .ok_or(PanelError::Budget)?;
                let s = self.transform.as_mut().unwrap();
                s.source = source;
                s.edit = edit;
                s.bounds_pending = false;
                s.exact_layer_bounds = true;
                s.sequence = 1;
                self.config_revision = config;
                if self.moving_transform() {
                    self.resume_move_after_bounds();
                }
                Ok(true)
            }
            Err(error) => {
                let moving = self.moving_transform();
                self.cancel_transform()?;
                if moving {
                    self.move_tool.warning = Some(error);
                    Ok(true)
                } else {
                    Err(error)
                }
            }
        }
    }
    pub(super) fn begin_transform(&mut self, expected: u64, layer: u64) -> Result<(), PanelError> {
        if self.idle_floating_move() {
            return self.handoff_floating_move(expected, layer);
        }
        self.begin_transform_session(expected, layer, Purpose::Free)
    }
    fn begin_transform_session(
        &mut self,
        expected: u64,
        layer: u64,
        purpose: Purpose,
    ) -> Result<(), PanelError> {
        let root = self.snapshot();
        if root.revision() != expected || root.layer_id().get() != layer {
            return Err(PanelError::RevisionConflict);
        }
        if self.transform.is_some()
            || self.curves.is_some()
            || (purpose == Purpose::Free && self.ingress.held())
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(PanelError::Busy);
        }
        if !root.target_editable() || (purpose == Purpose::Free && self.panel_lease == 0) {
            return Err(PanelError::Rejected);
        }
        let bounds_pending = self.exact_transform_bounds
            && matches!(root.pixel_selection().shape, PixelSelection::Unrestricted);
        let source = match root.pixel_selection().shape {
            PixelSelection::Rect(rect) => rect,
            PixelSelection::Mask(mask) => mask.bounds(),
            PixelSelection::Unrestricted => {
                // Allocated-tile bounds are an honest conservative extent, not exact
                // alpha bounds. No synchronous GPU readback at tool entry.
                let mut tiles = root.tiles();
                let (first, _) = tiles.next().ok_or(PanelError::Rejected)?;
                let mut lo = [first.0, first.1];
                let mut hi = lo;
                for (c, _) in tiles {
                    lo[0] = lo[0].min(c.0);
                    lo[1] = lo[1].min(c.1);
                    hi[0] = hi[0].max(c.0);
                    hi[1] = hi[1].max(c.1);
                }
                let source = PixelRect::new(
                    lo.map(|v| v * TILE_EDGE),
                    [(hi[0] + 1) * TILE_EDGE, (hi[1] + 1) * TILE_EDGE],
                )
                .map_err(layer_error)?;
                let max = [
                    source.max()[0].min(root.size().width()),
                    source.max()[1].min(root.size().height()),
                ];
                PixelRect::new(source.min(), max).map_err(layer_error)?
            }
            _ => return Err(PanelError::Rejected),
        };
        // A dense source exceeding the existing production transform budget
        // is rejected before entering a modal that could never apply.
        if !bounds_pending {
            self.engine
                .validate_transform_source(source)
                .map_err(layer_error)?;
        }
        let settings = TransformSettings::default();
        let edit = Arc::new(make_edit(source, settings).map_err(layer_error)?);
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let id = self
            .transform_serial
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.config_revision = config;
        self.transform_serial = id;
        self.pick.clear();
        self.pick_modifier = false;
        self.cursor_screen = None;
        self.transform = Some(TransformSession {
            purpose,
            id,
            sequence: 0,
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            lease: self.panel_lease,
            source,
            settings,
            edit,
            soft: Vec::new(),
            drag: None,
            drag_rejected: false,
            bounds_pending,
            exact_layer_bounds: false,
            shift: false,
        });
        Ok(())
    }
    fn validate_transform(&self, id: u64, seq: u64) -> Result<&TransformSession, PanelError> {
        let s = self
            .transform
            .as_ref()
            .ok_or(PanelError::RevisionConflict)?;
        let root = self.snapshot();
        if s.id != id
            || s.sequence != seq
            || s.document != root.document()
            || s.revision != root.revision()
            || s.layer != root.layer_id()
            || s.lease != self.panel_lease
        {
            return Err(PanelError::RevisionConflict);
        }
        Ok(s)
    }
    pub(super) fn transform_preview_key(&self) -> Option<PreviewKey> {
        let s = self.transform.as_ref()?;
        if s.edit.identity() {
            None
        } else {
            Some(s.key(self.ingress.generation()))
        }
    }
    pub(super) fn transform_preview(
        &self,
        key: PreviewKey,
    ) -> Result<sutu_native_engine::PreviewWork<T>, HostError> {
        let s = self
            .transform
            .as_ref()
            .ok_or(HostError::Engine(EngineError::RevisionConflict))?;
        self.engine
            .preview_transform(key, s.edit.clone())
            .map_err(HostError::Engine)
    }
    pub(super) fn update_transform(
        &mut self,
        id: u64,
        sequence: u64,
        settings: TransformSettings,
    ) -> Result<(), PanelError> {
        let old = self.validate_transform(id, sequence)?;
        if old.purpose != Purpose::Free {
            return Err(PanelError::Rejected);
        }
        let soft = old.soft.clone();
        self.update_transform_draft(id, sequence, settings, soft)
    }
    fn update_transform_draft(
        &mut self,
        id: u64,
        sequence: u64,
        settings: TransformSettings,
        soft: Vec<transform::warp::SoftDeformation>,
    ) -> Result<(), PanelError> {
        let old = self.validate_transform(id, sequence)?;
        if old.bounds_pending {
            return Err(PanelError::Busy);
        }
        if old.settings == settings && old.soft == soft {
            return Ok(());
        }
        let next = sequence.checked_add(1).ok_or(PanelError::Budget)?;
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let edit = Arc::new(make_edit_with_soft(old.source, settings, &soft).map_err(layer_error)?);
        let key = PreviewKey {
            sequence: next,
            ..old.key(self.ingress.generation())
        };
        self.engine
            .preview_transform(key, edit.clone())
            .map_err(layer_error)?;
        let s = self.transform.as_mut().unwrap();
        s.sequence = next;
        s.settings = settings;
        s.soft = soft;
        s.edit = edit;
        s.drag_rejected = false;
        self.config_revision = config;
        Ok(())
    }
    pub(super) fn finish_transform(
        &mut self,
        id: u64,
        sequence: u64,
        apply: bool,
    ) -> Result<(), PanelError> {
        self.finish_transform_inner(id, sequence, apply).map(|_| ())
    }
    fn finish_transform_inner(
        &mut self,
        id: u64,
        sequence: u64,
        apply: bool,
    ) -> Result<Option<RequestId>, PanelError> {
        self.finish_transform_selection(id, sequence, apply, TransformSelection::Follow)
    }
    fn finish_transform_selection(
        &mut self,
        id: u64,
        sequence: u64,
        apply: bool,
        selection_result: TransformSelection,
    ) -> Result<Option<RequestId>, PanelError> {
        let old = self.validate_transform(id, sequence)?;
        if apply
            && (old.bounds_pending || (old.purpose != Purpose::Free && self.move_tool.pending()))
        {
            return Err(PanelError::Busy);
        }
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let request =
            if apply && (!old.edit.identity() || selection_result != TransformSelection::Follow) {
                let (revision, layer) = (old.revision, old.layer);
                let edit = if selection_result == TransformSelection::Follow {
                    old.edit.clone()
                } else {
                    Arc::new((*old.edit).clone().with_selection_result(selection_result))
                };
                Some(
                    self.admit_discrete(revision, layer, RasterEdit::Transform(edit))
                        .map_err(host_panel_error)?,
                )
            } else {
                None
            };
        self.transform = None;
        self.move_tool.clear();
        self.config_revision = config;
        Ok(request)
    }
}

#[cfg(test)]
mod reflection_tests {
    use super::*;
    #[test]
    fn document_axis_flips_match_legacy_reflection_of_rotated_quad() {
        let source = PixelRect::new([17, 29], [154, 112]).unwrap();
        let original = TransformSettings {
            dx: 17,
            dy: 9,
            scale_x: 130,
            scale_y: 74,
            angle: 37,
            linked: false,
            ..Default::default()
        };
        let q = make_edit(source, original).unwrap().destination();
        let pivot = transform::center(q);
        for horizontal in [true, false] {
            let mut settings = original;
            if horizontal {
                settings.flip_horizontal();
            } else {
                settings.flip_vertical();
            }
            let reflected = make_edit(source, settings).unwrap().destination();
            let axis = usize::from(!horizontal);
            for (mut a, b) in q.into_iter().zip(reflected) {
                a[axis] = 2. * pivot[axis] - a[axis];
                for i in 0..2 {
                    assert!((a[i] - b[i]).abs() < 1e-8);
                }
            }
            if horizontal {
                settings.flip_horizontal();
            } else {
                settings.flip_vertical();
            }
            assert_eq!(settings, original);
        }
    }
}

#[cfg(all(test, windows, feature = "gpu-runtime"))]
mod bounds_tests {
    use super::*;
    #[test]
    fn pending_bounds_cannot_edit_and_late_results_cannot_reopen_cancelled_modal() {
        let size = sutu_native_engine::CanvasSize::new(520, 520).unwrap();
        let mut image = vec![0u8; 520 * 520 * 4];
        image[(70 * 520 + 60) * 4 + 3] = 255;
        let root = Snapshot::from_rgba8(4, size, &image, 16).unwrap();
        let mut h = HostSession::new(
            Engine::from_recovered_root(root, sutu_native_engine::Limits::default()).unwrap(),
            sutu_input::types::InputSourceV3::WinTab,
        );
        h.attach_panel().unwrap();
        h.enable_exact_transform_bounds();
        h.begin_transform(0, 1).unwrap();
        let id = h.pending_transform_bounds().unwrap();
        assert!(h.state().transform.unwrap().bounds_pending);
        assert_eq!(
            h.update_transform(
                id,
                0,
                TransformSettings {
                    dx: 10,
                    ..Default::default()
                }
            ),
            Err(PanelError::Busy)
        );
        assert_eq!(h.finish_transform(id, 0, true), Err(PanelError::Busy));
        assert!(h.transform_hit([60., 70.]).is_none());
        assert!(h.cancel_transform().unwrap());
        let exact = PixelRect::new([60, 70], [61, 71]).unwrap();
        assert!(!h.complete_transform_bounds(id, Ok(Some(exact))).unwrap());
        h.begin_transform(0, 1).unwrap();
        let next = h.pending_transform_bounds().unwrap();
        assert_ne!(id, next);
        assert!(!h.complete_transform_bounds(id, Ok(Some(exact))).unwrap());
        assert!(h.complete_transform_bounds(next, Ok(Some(exact))).unwrap());
        let state = h.state().transform.unwrap();
        assert_eq!(state.source, [60, 70, 61, 71]);
        assert_eq!(state.sequence, 1);
        assert!(state.exact_layer_bounds && !state.bounds_pending);
        assert_eq!(h.snapshot().revision(), 0);
        h.cancel_transform().unwrap();
        h.begin_transform(0, 1).unwrap();
        let id = h.pending_transform_bounds().unwrap();
        assert_eq!(
            h.complete_transform_bounds(id, Ok(None)),
            Err(PanelError::Rejected)
        );
        assert!(h.state().transform.is_none());
    }
}
