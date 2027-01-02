//! Native Move is a translation-only entry into the shared immutable
//! transform owner. Whole layers anchor on Up; selections remain floating
//! from the original root until Apply, tool switch, or Free Transform handoff.
use super::*;

impl<T: TileData> HostSession<T> {
    pub(in crate::session) fn moving_transform(&self) -> bool {
        self.transform
            .as_ref()
            .is_some_and(|s| s.purpose != Purpose::Free)
    }
    pub(crate) fn idle_floating_move(&self) -> bool {
        self.transform.as_ref().is_some_and(|s| {
            s.purpose == Purpose::MoveFloating && !s.bounds_pending && s.drag.is_none()
        }) && !self.move_tool.pending()
            && !self.ingress.held()
    }
    pub(crate) fn released_layer_move(&self) -> bool {
        self.transform
            .as_ref()
            .is_some_and(|s| s.purpose == Purpose::MoveLayer && s.bounds_pending)
            && self.move_tool.gesture.is_some_and(|g| g.released)
    }
    pub(crate) fn canvas_move_owned(&self) -> bool {
        self.move_tool.pending() || self.moving_transform()
    }
    pub(in crate::session) fn renew_canvas_move_lease(&mut self) -> bool {
        if !self.canvas_move_owned() {
            return false;
        }
        if let Some(s) = self.transform.as_mut() {
            s.lease = self.panel_lease;
        }
        true
    }
    pub(in crate::session) fn accepts_move_down(&self) -> bool {
        !self.move_tool.pending()
            && self.transform.as_ref().is_none_or(|s| {
                s.purpose == Purpose::MoveFloating && !s.bounds_pending && s.drag.is_none()
            })
    }
    pub(in crate::session) fn advance_move_capture(
        &mut self,
        p: [f64; 2],
        finished: bool,
    ) -> Option<RequestId> {
        let mut g = self.move_tool.gesture.take()?;
        g.latest = p;
        g.released = finished;
        if !g.begun {
            // A legacy pending Down without an admitted Move never starts
            // a gesture just because its terminal sample is farther away.
            if finished {
                return None;
            }
            // Legacy Move does not create a session before 2 document pixels.
            let delta = [p[0] - g.anchor[0], p[1] - g.anchor[1]];
            if delta[0].hypot(delta[1]) < 2. {
                if !finished {
                    self.move_tool.gesture = Some(g);
                }
                return None;
            }
            if g.fresh {
                let root = self.snapshot();
                let purpose = if root.pixel_selection().shape == PixelSelection::Unrestricted {
                    Purpose::MoveLayer
                } else {
                    Purpose::MoveFloating
                };
                if let Err(error) =
                    self.begin_transform_session(root.revision(), root.layer_id().get(), purpose)
                {
                    self.move_tool.warning = Some(error);
                    return None;
                }
            }
            g.begun = true;
        }
        if self.transform.as_ref()?.bounds_pending {
            // Bound query may complete after Up. Do not commit provisional
            // allocated bounds or accept another contact meanwhile.
            self.move_tool.gesture = Some(g);
            return None;
        }
        if self.transform.as_ref()?.drag.is_none() {
            self.begin_transform_drag(Handle::Move, g.anchor);
        }
        let (id, sequence, settings) = {
            let s = self.transform.as_ref()?;
            let orig = s.drag.as_ref()?.original;
            // Math.round in the old Move uses negative half towards +infinity.
            let offset = |base: i32, delta: f64| {
                (f64::from(base) + (delta + 0.5).floor()).clamp(-15000., 15000.) as i32
            };
            let mut settings = orig;
            settings.dx = offset(orig.dx, p[0] - g.anchor[0]);
            settings.dy = offset(orig.dy, p[1] - g.anchor[1]);
            (s.id, s.sequence, settings)
        };
        let result = self.update_transform_draft(id, sequence, settings, Vec::new());
        self.move_tool.warning = result.err();
        if let Some(s) = self.transform.as_mut() {
            s.drag_rejected = result.is_err();
        }
        if !finished {
            self.move_tool.gesture = Some(g);
            return None;
        }
        let s = self.transform.as_mut()?;
        s.drag = None;
        if s.purpose == Purpose::MoveLayer && result.is_err() {
            let error = self.move_tool.warning;
            let _ = self.cancel_transform();
            self.move_tool.warning = error;
            return None;
        }
        if s.purpose == Purpose::MoveFloating && !s.edit.identity() {
            return None;
        }
        let (id, sequence) = (s.id, s.sequence);
        // Up of a whole-layer move (or a returned identity) closes the draft.
        match self.finish_transform_inner(id, sequence, true) {
            Ok(request) => request,
            Err(error) => {
                let _ = self.cancel_transform();
                self.move_tool.warning = Some(error);
                None
            }
        }
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(super) fn resume_move_after_bounds(&mut self) {
        if let Some(g) = self.move_tool.gesture {
            self.advance_move_capture(g.latest, g.released);
        }
    }
    pub(in crate::session) fn anchor_floating_then(
        &mut self,
        follow_up: Option<crate::session::move_tool::MoveFollowUp>,
    ) -> Result<(), PanelError> {
        use crate::session::move_tool::{MoveFollowUp, PendingMoveFollowUp};
        if !self.idle_floating_move() || self.move_follow_up.is_some() {
            return Err(PanelError::Busy);
        }
        // Undo publishes the move and reverses that specific edit (one redo
        // entry), not an older selection/raster history entry.
        if matches!(follow_up, Some(MoveFollowUp::Undo)) {
            self.snapshot()
                .revision()
                .checked_add(2)
                .ok_or(PanelError::Budget)?;
        }
        let old = self.transform.as_ref().unwrap();
        let request = self.finish_transform_inner(old.id, old.sequence, true)?;
        if let Some(action) = follow_up {
            if let Some(request) = request {
                self.move_follow_up = Some(PendingMoveFollowUp { request, action });
            } else if let MoveFollowUp::SelectLayer(layer) = action {
                self.select_layer_owner(layer)?;
            }
        }
        Ok(())
    }
    pub(in crate::session) fn anchor_floating_selection(
        &mut self,
        expected_doc: u64,
        expected_selection: u64,
        result: TransformSelection,
    ) -> Result<(), PanelError> {
        if !self.idle_floating_move() {
            return Err(PanelError::Busy);
        }
        let root = self.snapshot();
        if root.revision() != expected_doc || root.pixel_selection().revision != expected_selection
        {
            return Err(PanelError::RevisionConflict);
        }
        let old = self.transform.as_ref().unwrap();
        self.finish_transform_selection(old.id, old.sequence, true, result)
            .map(|_| ())
    }
    pub(super) fn handoff_floating_move(
        &mut self,
        expected: u64,
        layer: u64,
    ) -> Result<(), PanelError> {
        let old = self
            .transform
            .as_ref()
            .ok_or(PanelError::RevisionConflict)?;
        if !self.idle_floating_move() {
            return Err(PanelError::Busy);
        }
        if old.revision != expected || old.layer.get() != layer {
            return Err(PanelError::RevisionConflict);
        }
        self.validate_transform(old.id, old.sequence)?;
        let next = old.sequence.checked_add(1).ok_or(PanelError::Budget)?;
        let config = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let s = self.transform.as_mut().unwrap();
        s.purpose = Purpose::Free;
        s.sequence = next;
        self.config_revision = config;
        Ok(())
    }
    pub(in crate::session) fn switch_from_floating_move(
        &mut self,
        expected: u64,
        tool: CanvasTool,
    ) -> Result<(), PanelError> {
        if self.config_revision != expected {
            return Err(PanelError::RevisionConflict);
        }
        if !self.idle_floating_move() {
            return Err(PanelError::Busy);
        }
        if tool == self.tool {
            return Ok(());
        }
        // Validate the next profile before admitting the anchor. A rejected
        // switch must not accidentally commit the original document.
        let mut brush = self.brush.clone();
        brush
            .select(tool, self.canvas_units_per_logical_pixel)
            .map_err(layer_error)?;
        let after = self
            .config_revision
            .checked_add(2)
            .ok_or(PanelError::Budget)?;
        let s = self.transform.as_ref().unwrap();
        self.finish_transform_inner(s.id, s.sequence, true)?;
        self.brush = brush;
        self.tool = tool;
        self.config_revision = after;
        self.pick_modifier = false;
        self.pick.clear();
        Ok(())
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(super) fn move_guide(&self, s: &TransformSession) -> Option<Arc<[[f32; 4]]>> {
        let [dx, dy] = [s.settings.dx as f32, s.settings.dy as f32];
        if let PixelSelection::Mask(mask) = self.snapshot().pixel_selection().shape {
            return mask.outline().map(|lines| {
                lines
                    .iter()
                    .map(|l| [l[0] + dx, l[1] + dy, l[2] + dx, l[3] + dy])
                    .collect::<Vec<_>>()
                    .into()
            });
        }
        let q = s.edit.destination();
        Some(
            (0..4)
                .map(|i| {
                    [
                        q[i][0] as f32,
                        q[i][1] as f32,
                        q[(i + 1) % 4][0] as f32,
                        q[(i + 1) % 4][1] as f32,
                    ]
                })
                .collect::<Vec<_>>()
                .into(),
        )
    }
}

#[cfg(all(test, windows, feature = "gpu-runtime"))]
mod pending_tests {
    use super::*;
    use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend};
    fn host() -> HostSession {
        let size = sutu_native_engine::CanvasSize::new(520, 260).unwrap();
        let mut image = vec![0u8; 520 * 260 * 4];
        let i = (20 * 520 + 10) * 4;
        image[i..i + 4].copy_from_slice(&[125, 60, 210, 255]);
        let root = Snapshot::from_rgba8(7, size, &image, 8).unwrap();
        let mut h = HostSession::new(
            Engine::from_recovered_root(root, sutu_native_engine::Limits::default()).unwrap(),
            Backend::WinTab,
        );
        h.enable_exact_transform_bounds();
        h.local_command(crate::CanvasCommand::Move).unwrap();
        h
    }
    fn event(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
        NativeTabletEventV3 {
            seq,
            stroke_id: stroke,
            pointer_id: 1,
            device_id: "move-bounds-test".into(),
            source: Backend::WinTab,
            phase,
            x_px: x,
            y_px: y,
            pressure_0_1: if phase == Phase::Up { 0. } else { 1. },
            raw_pressure: None,
            raw_pressure_max: None,
            tilt_x_deg: 0.,
            tilt_y_deg: 0.,
            rotation_deg: 0.,
            host_time_us: seq * 1000,
            device_time_us: None,
            driver_time_us: None,
            debug_coords: None,
        }
    }
    fn input(h: &mut HostSession, seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) {
        assert!(h
            .admit_input(
                h.generation(),
                event(seq, stroke, phase, x, y),
                Viewport {
                    revision: 1,
                    physical_origin_x: 0.,
                    physical_origin_y: 0.,
                    physical_per_document_pixel: 1.
                }
            )
            .unwrap()
            .is_none());
    }
    #[test]
    fn up_before_exact_bounds_survives_fence_and_panel_replacement_but_explicit_cancel_retires() {
        use Phase::*;
        let mut h = host();
        input(&mut h, 1, 1, Down, 100., 100.);
        input(&mut h, 2, 1, Move, 108., 95.);
        let id = h.pending_transform_bounds().unwrap();
        input(&mut h, 3, 1, Up, 109., 94.);
        assert!(h.released_layer_move());
        assert!(h.dispatch_next().unwrap().is_none());
        h.fence().unwrap();
        h.attach_panel().unwrap();
        assert!(h.released_layer_move());
        // Another suppressed Down may be active when the bounds arrive; its
        // late Up is not a second move and cannot seed a paint stroke.
        input(&mut h, 4, 2, Down, 150., 150.);
        let exact = PixelRect::new([10, 20], [11, 21]).unwrap();
        assert!(h.complete_transform_bounds(id, Ok(Some(exact))).unwrap());
        assert!(h.state().transform.is_none());
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(1)
        );
        assert_eq!(h.snapshot().pixel(19, 14), Ok([125, 60, 210, 255]));
        input(&mut h, 5, 2, Up, 180., 180.);
        assert!(h.dispatch_next().unwrap().is_none());
        let mut h = host();
        input(&mut h, 1, 1, Down, 100., 100.);
        input(&mut h, 2, 1, Move, 108., 95.);
        let id = h.pending_transform_bounds().unwrap();
        h.fence().unwrap();
        assert!(!h.complete_transform_bounds(id, Ok(Some(exact))).unwrap());
        assert!(h.dispatch_next().unwrap().is_none());
        assert_eq!(h.snapshot().revision(), 0);
        input(&mut h, 1, 2, Down, 100., 100.);
        input(&mut h, 2, 2, Move, 108., 95.);
        input(&mut h, 3, 2, Up, 109., 94.);
        let id = h.pending_transform_bounds().unwrap();
        assert!(h.cancel_transform().unwrap());
        assert!(!h.complete_transform_bounds(id, Ok(Some(exact))).unwrap());
        assert_eq!(h.snapshot().revision(), 0);
    }
}
