//! Bounded, immutable-root free-transform session. Its draft never
//! publishes a document change; Apply submits exactly one existing edit.
use super::*;
use sutu_native_engine::{
    transform::{self, Bounds, TransformEdit},
    PixelRect, PreviewDomain, PreviewKey, RasterEdit, TILE_EDGE,
};
use sutu_native_protocol::{TransformSettings, TransformState};

pub(super) struct TransformSession {
    id: u64,
    sequence: u64,
    document: u64,
    revision: u64,
    layer: LayerId,
    lease: u64,
    source: PixelRect,
    settings: TransformSettings,
    edit: Arc<TransformEdit>,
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
fn make_edit(source: PixelRect, settings: TransformSettings) -> Result<TransformEdit, EngineError> {
    if !(-15000..=15000).contains(&settings.dx)
        || !(-15000..=15000).contains(&settings.dy)
        || !(1..=400).contains(&settings.scale_x)
        || !(1..=400).contains(&settings.scale_y)
        || !(-180..=180).contains(&settings.angle)
    {
        return Err(EngineError::InvalidStroke);
    }
    let [x, y] = source.min().map(f64::from);
    let [r, b] = source.max().map(f64::from);
    let base = Bounds {
        x,
        y,
        width: r - x,
        height: b - y,
    };
    let pivot = transform::center(base.quad());
    let w = base.width * f64::from(settings.scale_x) / 100.;
    let h = base.height * f64::from(settings.scale_y) / 100.;
    let scaled = Bounds {
        x: pivot[0] - w / 2.,
        y: pivot[1] - h / 2.,
        width: w,
        height: h,
    }
    .quad();
    let reflected = scaled.map(|mut p| {
        if settings.flip_x {
            p[0] = 2. * pivot[0] - p[0];
        }
        if settings.flip_y {
            p[1] = 2. * pivot[1] - p[1];
        }
        p
    });
    let rotated = transform::rotate(reflected, pivot, f64::from(settings.angle).to_radians());
    TransformEdit::new(
        source,
        transform::translate(rotated, [f64::from(settings.dx), f64::from(settings.dy)]),
    )
    .map(TransformEdit::with_cell_centers)
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Handle {
    Move,
    Scale(i8, i8),
    Rotate,
}
struct TransformGesture {
    handle: Handle,
    start: [f64; 2],
    original: TransformSettings,
    original_edit: Arc<TransformEdit>,
}
fn source_metrics(source: PixelRect) -> ([f64; 2], [f64; 2]) {
    let a = source.min().map(f64::from);
    let b = source.max().map(f64::from);
    (
        std::array::from_fn(|i| (a[i] + b[i]) / 2.),
        std::array::from_fn(|i| b[i] - a[i]),
    )
}
fn axes(angle: i16) -> ([f64; 2], [f64; 2]) {
    let a = f64::from(angle).to_radians();
    ([a.cos(), a.sin()], [-a.sin(), a.cos()])
}
fn point_for(source: PixelRect, settings: TransformSettings, x: f64, y: f64) -> [f64; 2] {
    let (c, d) = source_metrics(source);
    let (u, v) = axes(settings.angle);
    std::array::from_fn(|i| {
        c[i] + f64::from(if i == 0 { settings.dx } else { settings.dy })
            + u[i] * x * d[0] * f64::from(settings.scale_x) / 200.
            + v[i] * y * d[1] * f64::from(settings.scale_y) / 200.
    })
}
const SCALE_HANDLES: [(i8, i8); 8] = [
    (-1, -1),
    (0, -1),
    (1, -1),
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
];
fn rotate_handle(source: PixelRect, settings: TransformSettings, unit: f64) -> [f64; 2] {
    let top = point_for(source, settings, 0., -1.);
    let (_, v) = axes(settings.angle);
    std::array::from_fn(|i| top[i] - v[i] * 24. * unit)
}
fn hit(
    source: PixelRect,
    settings: TransformSettings,
    point: [f64; 2],
    unit: f64,
    edit: &TransformEdit,
) -> Option<Handle> {
    let near = |p: [f64; 2]| (p[0] - point[0]).hypot(p[1] - point[1]) <= 8. * unit;
    if near(rotate_handle(source, settings, unit)) {
        return Some(Handle::Rotate);
    }
    for (x, y) in SCALE_HANDLES {
        if near(point_for(source, settings, f64::from(x), f64::from(y))) {
            return Some(Handle::Scale(x, y));
        }
    }
    let p = edit.inverse().project(point)?;
    let lo = source.min().map(f64::from);
    let hi = source.max().map(f64::from);
    ((0..2).all(|i| p[i] >= lo[i] && p[i] <= hi[i])).then_some(Handle::Move)
}
fn drag_settings(
    source: PixelRect,
    g: &TransformGesture,
    point: [f64; 2],
    shift: bool,
) -> TransformSettings {
    let mut s = g.original;
    let [dx, dy] = std::array::from_fn(|i| point[i] - g.start[i]);
    let (c, d) = source_metrics(source);
    let offset = |v: f64| v.round().clamp(-15000., 15000.) as i32;
    match g.handle {
        Handle::Move => {
            s.dx = offset(f64::from(s.dx) + dx);
            s.dy = offset(f64::from(s.dy) + dy);
        }
        Handle::Rotate => {
            let p = point_for(source, s, 0., 0.);
            let first = (g.start[1] - p[1]).atan2(g.start[0] - p[0]);
            let now = (point[1] - p[1]).atan2(point[0] - p[0]);
            s.angle = ((f64::from(s.angle) + (now - first).to_degrees() + 180.).rem_euclid(360.)
                - 180.)
                .round() as i16;
        }
        Handle::Scale(x, y) => {
            let (u, v) = axes(s.angle);
            let old_x = f64::from(s.scale_x);
            let old_y = f64::from(s.scale_y);
            let mut sx = old_x + f64::from(x) * (dx * u[0] + dy * u[1]) * 100. / d[0];
            let mut sy = old_y + f64::from(y) * (dx * v[0] + dy * v[1]) * 100. / d[1];
            if transform::aspect_locked(s.linked, shift) {
                let rx = sx / old_x;
                let ry = sy / old_y;
                let ratio = if x == 0 {
                    ry
                } else if y == 0 || (rx - 1.).abs() >= (ry - 1.).abs() {
                    rx
                } else {
                    ry
                };
                let ratio = ratio.clamp(
                    (1. / old_x).max(1. / old_y),
                    (400. / old_x).min(400. / old_y),
                );
                sx = old_x * ratio;
                sy = old_y * ratio;
            }
            let original_anchor = point_for(source, s, -f64::from(x), -f64::from(y));
            s.scale_x = sx.round().clamp(1., 400.) as u16;
            s.scale_y = sy.round().clamp(1., 400.) as u16;
            // Move the center so the opposite handle remains anchored, even
            // when rotated. Zero axis means the opposite edge's midpoint.
            let center_new: [f64; 2] = std::array::from_fn(|i| {
                original_anchor[i]
                    + u[i] * f64::from(x) * d[0] * f64::from(s.scale_x) / 200.
                    + v[i] * f64::from(y) * d[1] * f64::from(s.scale_y) / 200.
            });
            s.dx = offset(center_new[0] - c[0]);
            s.dy = offset(center_new[1] - c[1]);
        }
    }
    s
}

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
        let result = self.update_transform(s.id, s.sequence, settings);
        if let Some(s) = self.transform.as_mut() {
            s.drag_rejected = result.is_err();
            if finished {
                s.drag = None;
            }
        }
    }
    pub(super) fn cancel_transform_drag(&mut self) -> Result<(), IngressError> {
        if let Some(s) = self.transform.as_mut() {
            if let Some(g) = s.drag.take() {
                if s.settings != g.original {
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
                }
                s.drag_rejected = false;
            }
        }
        Ok(())
    }
    pub(super) fn transform_drag_active(&self) -> bool {
        self.transform.as_ref().is_some_and(|s| s.drag.is_some())
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn transform_session_id(&self) -> Option<u64> {
        self.transform
            .as_ref()
            .filter(|s| !s.bounds_pending)
            .map(|s| s.id)
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn transform_guide(&self) -> Option<Arc<[[f32; 4]]>> {
        let s = self.transform.as_ref()?;
        if s.bounds_pending {
            return None;
        }
        let q = s.edit.destination();
        let mut lines = Vec::with_capacity(41);
        let mut line = |a: [f64; 2], b: [f64; 2]| {
            lines.push([a[0] as f32, a[1] as f32, b[0] as f32, b[1] as f32])
        };
        for i in 0..4 {
            line(q[i], q[(i + 1) % 4]);
        }
        let unit = self.canvas_units_per_logical_pixel;
        let r = 4. * unit;
        let rotation = rotate_handle(s.source, s.settings, unit);
        line(point_for(s.source, s.settings, 0., -1.), rotation);
        for p in SCALE_HANDLES
            .map(|(x, y)| point_for(s.source, s.settings, f64::from(x), f64::from(y)))
            .into_iter()
            .chain([rotation])
        {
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
        if self.transform.is_none() {
            return Ok(false);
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
                Ok(true)
            }
            Err(error) => {
                self.cancel_transform()?;
                Err(error)
            }
        }
    }
    pub(super) fn begin_transform(&mut self, expected: u64, layer: u64) -> Result<(), PanelError> {
        let root = self.snapshot();
        if root.revision() != expected || root.layer_id().get() != layer {
            return Err(PanelError::RevisionConflict);
        }
        if self.transform.is_some()
            || self.curves.is_some()
            || self.ingress.held()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(PanelError::Busy);
        }
        if !root.target_editable() || self.panel_lease == 0 {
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
            id,
            sequence: 0,
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            lease: self.panel_lease,
            source,
            settings,
            edit,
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
        if old.bounds_pending {
            return Err(PanelError::Busy);
        }
        if old.settings == settings {
            return Ok(());
        }
        let next = sequence.checked_add(1).ok_or(PanelError::Budget)?;
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let edit = Arc::new(make_edit(old.source, settings).map_err(layer_error)?);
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
        let old = self.validate_transform(id, sequence)?;
        if apply && old.bounds_pending {
            return Err(PanelError::Busy);
        }
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        if apply && !old.edit.identity() {
            let (revision, layer, edit) = (old.revision, old.layer, old.edit.clone());
            self.admit_discrete(revision, layer, RasterEdit::Transform(edit))
                .map_err(host_panel_error)?;
        }
        self.transform = None;
        self.config_revision = config;
        Ok(())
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
