//! Shared GPU display scheduler for the actual window owner. It never waits
//! for a preview or frame and coalesces requests to the newest eligible prefix.
use crate::{CanvasGeometry, HostSession, LivePreviewGate};
use std::sync::Arc;
use sutu_native_engine::{EngineError, PixelRect, PreviewDomain, PreviewKey};
use sutu_native_gpu::{
    FrameContent, FrameOutcome, FrameRequest, GpuFrameCompletion, GpuPreviewCompletion, GpuTile,
    GpuWorker, PreviewFrame, RenderView,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Scene {
    document: u64,
    revision: u64,
    geometry: u64,
    context: Option<PreviewKey>,
    overlay: Option<PixelRect>,
    lasso_draft: Option<(u64, u64, u64)>,
    retain_selection: bool,
    transform_session: Option<(u64, sutu_native_protocol::TransformMode, bool)>,
    awaiting_edit: bool,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SubmittedFrame {
    pub document: u64,
    pub revision: u64,
    pub geometry: u64,
    pub preview: Option<PreviewKey>,
    pub selection_overlay: Option<PixelRect>,
    pub transform_guide: bool,
    pub draws: usize,
}
/// A transform outline belongs to the same accepted preview sequence, so
/// the renderer never draws a newer handle box over unrelated older pixels.
#[derive(Clone)]
struct DisplayPreview {
    frame: Arc<PreviewFrame>,
    transform_guide: Option<Arc<[[f32; 4]]>>,
}
impl DisplayPreview {
    fn key(&self) -> PreviewKey {
        self.frame.key()
    }
}
#[derive(Default)]
pub(crate) struct LiveDisplay {
    scene: Option<Scene>,
    gate: LivePreviewGate,
    requested: Option<PreviewKey>,
    preview_pending: bool,
    ready: Option<DisplayPreview>,
    last_preview: Option<DisplayPreview>,
    pending_transform_guide: Option<(PreviewKey, Arc<[[f32; 4]]>)>,
    base_dirty: bool,
    frame_pending: Option<(u64, SubmittedFrame, Option<u64>)>,
    last_timed_preview: Option<PreviewKey>,
    pub(crate) submitted: Option<SubmittedFrame>,
    pub(crate) warning: Option<String>,
}
impl LiveDisplay {
    fn scene(host: &HostSession<GpuTile>, geometry: CanvasGeometry) -> Scene {
        let root = host.snapshot();
        let key = host.preview_key();
        Scene {
            document: root.document(),
            revision: root.revision(),
            geometry: geometry.revision(),
            overlay: host.selection_overlay(),
            lasso_draft: host.lasso_draft_identity(),
            retain_selection: host.retains_selection(),
            transform_session: host.transform_session_id(),
            awaiting_edit: key.is_none() && host.edit_in_flight(),
            context: key.map(|key| PreviewKey { sequence: 0, ..key }),
        }
    }
    /// Retire queued frames before any old-context preview can be considered.
    pub(crate) fn align(
        &mut self,
        host: &HostSession<GpuTile>,
        geometry: CanvasGeometry,
        worker: &GpuWorker,
    ) -> Result<(), EngineError> {
        let scene = Self::scene(host, geometry);
        if self.scene != Some(scene) {
            worker.reserve_frame_epoch()?;
            self.scene = Some(scene);
            self.gate.reset();
            self.requested = None;
            self.ready = None;
            self.last_preview = None;
            // A discrete preview Apply may have queued the authoritative edit
            // before it is published. Never enqueue the old root behind it.
            // awaiting_edit changes even for no-change/failure, permitting a
            // committed-root redraw afterward without requiring a revision bump.
            self.base_dirty = scene.context.is_none() && !scene.awaiting_edit;
        }
        Ok(())
    }
    pub(crate) fn preview_done(
        &mut self,
        host: &HostSession<GpuTile>,
        result: GpuPreviewCompletion,
    ) -> Result<(), EngineError> {
        self.preview_pending = false;
        let guide = self
            .pending_transform_guide
            .take()
            .and_then(|(key, guide)| (key == result.key).then_some(guide));
        if matches!(result.result, Err(EngineError::DeviceLost)) {
            return Err(EngineError::DeviceLost);
        }
        if !self.gate.accept(host.preview_key(), result.key) {
            return Ok(());
        }
        match result.result {
            Ok(frame) => {
                if frame.key() != result.key {
                    return Err(EngineError::InvalidCandidate);
                }
                self.warning = None;
                let presentation = DisplayPreview {
                    frame,
                    transform_guide: guide,
                };
                self.last_preview = Some(presentation.clone());
                self.ready = Some(presentation);
                self.base_dirty = false;
            }
            Err(EngineError::DeviceLost) => return Err(EngineError::DeviceLost),
            Err(error) => {
                // The accepted display prefix is still valid for this active
                // context. Never replace it with the bare committed root on a
                // transient resource failure; that visibly flashes the stroke.
                self.defer_preview(error);
            }
        }
        Ok(())
    }
    fn defer_preview(&mut self, error: EngineError) {
        let warning = format!("Preview deferred: {error:?}");
        if self.warning.as_deref() != Some(&warning) {
            eprintln!("Native preview deferred: {error:?}; retaining valid display prefix");
        }
        self.warning = Some(warning);
        self.base_dirty = false;
    }
    pub(crate) fn frame_done(
        &mut self,
        completion: GpuFrameCompletion,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let Some((epoch, mut frame, sample_us)) = self.frame_pending.take() else {
            return Err("unexpected display completion".into());
        };
        if epoch != completion.epoch {
            return Err("wrong display epoch".into());
        }
        match completion.result? {
            FrameOutcome::Submitted { draws, .. } => {
                frame.draws = draws;
                if frame.preview != self.last_timed_preview {
                    if let (Some(key), Some(sample_us)) = (frame.preview, sample_us) {
                        crate::input_diagnostics::preview_submitted(key.sequence, sample_us);
                    }
                    self.last_timed_preview = frame.preview;
                }
                self.submitted = Some(frame);
            }
            FrameOutcome::Stale
            | FrameOutcome::Suspended
            | FrameOutcome::Occluded
            | FrameOutcome::Timeout
            | FrameOutcome::Reconfigure => {}
            FrameOutcome::SurfaceLost => {
                return Err("native surface lost; recreation required".into())
            }
        }
        Ok(())
    }
    /// On resize/expose, redraw the latest eligible content without a pixel
    /// readback. Timeout/occlusion is retried when the window asks for redraw.
    pub(crate) fn redraw(&mut self, host: &HostSession<GpuTile>) {
        if let Some(frame) = self.last_preview.as_ref().filter(|frame| {
            host.preview_key().is_some_and(|current| {
                frame.key().same_context(current) && frame.key().sequence <= current.sequence
            })
        }) {
            self.ready = Some(frame.clone());
            self.base_dirty = false;
        } else if host.preview_key().is_none() {
            self.base_dirty = true
        } else {
            self.requested = None
        }
    }
    pub(crate) fn refresh(
        &mut self,
        host: &HostSession<GpuTile>,
        geometry: CanvasGeometry,
        worker: &GpuWorker,
    ) -> Result<(), Box<dyn std::error::Error>> {
        self.align(host, geometry, worker)?;
        self.send_ready(host, geometry, worker)?;
        if let Some(key) = host.preview_key() {
            // LiveCanvas dispatches the real edit before refreshing display.
            // The one finished paint stroke would otherwise be rasterized a
            // second time behind that very edit in the same GPU FIFO. Keep
            // the last submitted frame until the committed root is ready.
            // Active next strokes and multi-stroke pending previews still use
            // the existing path; they may contain content beyond this edit.
            // The dispatched edit is the engine queue head. If there is only
            // one pending paint and no active contact, it is that exact edit.
            let finishing = key.domain == PreviewDomain::Paint
                && !key.active
                && key.pending.is_some_and(|p| p.count == 1)
                && host.edit_in_flight();
            if !finishing
                && !self.preview_pending
                && self.ready.is_none()
                && self.requested != Some(key)
            {
                match host.preview_work() {
                    Ok(Some(work)) => {
                        let guide = if key.domain == PreviewDomain::Transform {
                            host.transform_guide().map(|g| (key, g))
                        } else {
                            None
                        };
                        worker.dispatch_preview(work)?;
                        self.pending_transform_guide = guide;
                        self.requested = Some(key);
                        self.preview_pending = true;
                    }
                    Ok(None) => {}
                    Err(crate::HostError::Engine(
                        EngineError::Busy | EngineError::BudgetExceeded,
                    )) => {
                        self.requested = Some(key);
                        self.defer_preview(EngineError::BudgetExceeded);
                    }
                    Err(error) => return Err(format!("{error:?}").into()),
                }
            }
        }
        self.send_ready(host, geometry, worker)
    }

    pub(crate) fn idle(&self) -> bool {
        !self.preview_pending
            && self.frame_pending.is_none()
            && self.ready.is_none()
            && !self.base_dirty
    }
    fn send_ready(
        &mut self,
        host: &HostSession<GpuTile>,
        geometry: CanvasGeometry,
        worker: &GpuWorker,
    ) -> Result<(), Box<dyn std::error::Error>> {
        if self.frame_pending.is_some() {
            return Ok(());
        }
        let root = host.snapshot();
        let (content, preview, transform_guide) = if let Some(presentation) = self.ready.take() {
            let key = presentation.key();
            (
                FrameContent::Preview {
                    frame: presentation.frame,
                    expected: key,
                },
                Some(key),
                presentation.transform_guide,
            )
        } else if self.base_dirty {
            self.base_dirty = false;
            if self.scene.is_some_and(|s| s.awaiting_edit) {
                return Ok(());
            }
            (
                FrameContent::Committed(root.clone()),
                None,
                host.transform_guide(),
            )
        } else {
            return Ok(());
        };
        let sample_us = match &content {
            FrameContent::Preview { frame, .. } => frame.sample_us(),
            FrameContent::Committed(_) => None,
        };
        let epoch = worker.reserve_frame_epoch()?;
        let (extent, document_origin, zoom) = geometry.render_parameters();
        let has_transform_guide = transform_guide.is_some();
        worker.dispatch_frame(FrameRequest {
            epoch,
            view: RenderView {
                geometry_revision: geometry.revision(),
                extent,
                document_origin,
                zoom,
            },
            content,
            selection_overlay: host.selection_overlay(),
            retain_selection: host.retains_selection(),
            lasso_draft: transform_guide.or_else(|| {
                host.lasso_draft()
                    .map(|points| {
                        points
                            .windows(2)
                            .map(|pair| {
                                [
                                    pair[0][0] as f32,
                                    pair[0][1] as f32,
                                    pair[1][0] as f32,
                                    pair[1][1] as f32,
                                ]
                            })
                            .collect::<Vec<_>>()
                            .into()
                    })
                    .or_else(|| host.gradient_guide())
            }),
            cursor_ring: None,
        })?;
        self.frame_pending = Some((
            epoch,
            SubmittedFrame {
                document: root.document(),
                revision: root.revision(),
                geometry: geometry.revision(),
                preview,
                selection_overlay: host.selection_overlay(),
                transform_guide: has_transform_guide,
                draws: 0,
            },
            sample_us,
        ));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Viewport;
    use std::time::{Duration, Instant};
    use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
    use sutu_native_engine::{CanvasSize, Engine, Limits};

    fn event(seq: u64, phase: Phase) -> NativeTabletEventV3 {
        NativeTabletEventV3 {
            seq,
            stroke_id: 1,
            pointer_id: 1,
            device_id: "fixture".into(),
            source: Backend::WinTab,
            phase,
            x_px: 20. + seq as f32 * 10.,
            y_px: 30.,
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
    #[test]
    #[ignore = "actual GPU worker and the live display scheduler"]
    fn finishing_one_paint_edit_does_not_queue_a_duplicate_preview_behind_it() {
        use sutu_native_engine::brush::{BrushRecipe, PressureLut, RoundBrushSettings};
        let gpu = GpuWorker::start().unwrap();
        let mut session = HostSession::new_round(
            Engine::<GpuTile>::new_with_tiles(
                7,
                CanvasSize::new(520, 260).unwrap(),
                Limits::default(),
            ),
            Backend::WinTab,
            BrushRecipe::round_v1(
                RoundBrushSettings {
                    size_px: 1024.,
                    ..Default::default()
                },
                PressureLut::linear(),
            )
            .unwrap(),
        );
        let geometry = CanvasGeometry::new(
            1,
            crate::CanvasPlacement {
                screen_origin: [0., 0.],
                physical_extent: [520, 260],
                document_origin: [0., 0.],
                logical_zoom: 1.,
                dpi_scale: 1.,
            },
        )
        .unwrap();
        let view = geometry.input_viewport();
        for i in 1..=20 {
            let phase = if i == 1 {
                Phase::Down
            } else if i == 20 {
                Phase::Up
            } else {
                Phase::Move
            };
            session.admit_input(0, event(i, phase), view).unwrap();
        }
        let job = session.dispatch_next().unwrap().unwrap();
        gpu.dispatch(job).unwrap();
        let key = session.preview_key().unwrap();
        assert!(!key.active && key.pending.unwrap().count == 1);
        let mut display = LiveDisplay::default();
        display.refresh(&session, geometry, &gpu).unwrap();
        assert!(
            !display.preview_pending,
            "finished-only preview would execute after the edit and duplicate the raster work"
        );
        // A new held contact while the first edit is still in flight is NOT
        // redundant. Its preview must include the pending edit and new prefix.
        let mut next = event(21, Phase::Down);
        next.stroke_id = 2;
        session.admit_input(0, next, view).unwrap();
        assert!(session.preview_key().unwrap().active);
        display.refresh(&session, geometry, &gpu).unwrap();
        assert!(display.preview_pending);
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(done) = gpu.poll().unwrap() {
                assert_eq!(
                    session.complete_job(done.ticket, done.result).unwrap(),
                    sutu_native_engine::Complete::Published(1)
                );
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(session.state().undo, 1);
        assert!(session.snapshot().tile_count() > 0);
        display.align(&session, geometry, &gpu).unwrap();
        loop {
            if let Some(done) = gpu.poll_preview().unwrap() {
                display.preview_done(&session, done).unwrap();
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        // The old-root active preview must be retired, and the next refresh
        // must be allowed to request a rebased prefix on the new revision.
        assert!(display.ready.is_none());
        display.refresh(&session, geometry, &gpu).unwrap();
        assert!(display.preview_pending);
        loop {
            if let Some(done) = gpu.poll_preview().unwrap() {
                assert_eq!(done.key.revision, 1);
                assert!(done.result.is_ok());
                display.preview_done(&session, done).unwrap();
                break;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(display.ready.is_some());
        println!("PASS edit publication without duplicate finished-only preview; active next stroke rebases without losing its prefix");
    }

    #[test]
    #[ignore = "actual GPU preview; injected transient failure tests the owner scheduler"]
    fn preview_budget_failure_retains_previous_visible_prefix() {
        let gpu = GpuWorker::start().unwrap();
        let mut session = HostSession::new(
            Engine::<GpuTile>::new_with_tiles(
                7,
                CanvasSize::new(520, 260).unwrap(),
                Limits::default(),
            ),
            Backend::WinTab,
        );
        let view = Viewport {
            revision: 1,
            physical_origin_x: 0.,
            physical_origin_y: 0.,
            physical_per_document_pixel: 1.,
        };
        let geometry = CanvasGeometry::new(
            1,
            crate::CanvasPlacement {
                screen_origin: [0., 0.],
                physical_extent: [520, 260],
                document_origin: [0., 0.],
                logical_zoom: 1.,
                dpi_scale: 1.,
            },
        )
        .unwrap();
        session.admit_input(0, event(1, Phase::Down), view).unwrap();
        session.admit_input(0, event(2, Phase::Move), view).unwrap();
        let mut display = LiveDisplay::default();
        fn real_preview(
            gpu: &GpuWorker,
            session: &HostSession<GpuTile>,
            display: &mut LiveDisplay,
        ) {
            gpu.dispatch_preview(session.preview_work().unwrap().unwrap())
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if let Some(done) = gpu.poll_preview().unwrap() {
                    assert!(done.result.is_ok());
                    display.preview_done(session, done).unwrap();
                    break;
                }
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        real_preview(&gpu, &session, &mut display);
        let visible = display.ready.take().unwrap();
        assert_eq!(visible.key().sequence, 2);
        session.admit_input(0, event(3, Phase::Move), view).unwrap();
        let key = session.preview_key().unwrap();
        display
            .preview_done(
                &session,
                GpuPreviewCompletion {
                    key,
                    result: Err(EngineError::BudgetExceeded),
                },
            )
            .unwrap();
        assert!(
            !display.base_dirty,
            "transient preview failure must not present the blank/committed root"
        );
        assert!(Arc::ptr_eq(
            &display.last_preview.as_ref().unwrap().frame,
            &visible.frame
        ));
        assert!(display.ready.is_none());
        // An expose while the next preview is deferred must redraw that same
        // valid prefix rather than returning to the unpainted canvas.
        display.redraw(&session);
        assert!(Arc::ptr_eq(
            &display.ready.as_ref().unwrap().frame,
            &visible.frame
        ));
        session.admit_input(0, event(4, Phase::Move), view).unwrap();
        real_preview(&gpu, &session, &mut display);
        assert_eq!(display.ready.as_ref().unwrap().key().sequence, 4);
        assert!(display.warning.is_none());
        assert_eq!(session.snapshot().revision(), 0);
        println!("PASS live preview retains visible prefix across budget defer/expose, then accepts new actual GPU prefix without document mutation");
        // A failed discrete edit must restore the committed root even if it
        // never advances its revision. No old-root frame while it is pending.
        session.fence().unwrap();
        session
            .admit_clear_rect(
                0,
                session.snapshot().layer_id(),
                PixelRect::new([1, 1], [10, 10]).unwrap(),
            )
            .unwrap();
        let job = session.dispatch_next().unwrap().unwrap();
        display.align(&session, geometry, &gpu).unwrap();
        assert!(!display.base_dirty && display.scene.unwrap().awaiting_edit);
        assert_eq!(
            session
                .complete_job(job.ticket(), Err(EngineError::BudgetExceeded))
                .unwrap(),
            sutu_native_engine::Complete::Failed(EngineError::BudgetExceeded)
        );
        display.align(&session, geometry, &gpu).unwrap();
        assert!(display.base_dirty && !display.scene.unwrap().awaiting_edit);
        assert_eq!(session.snapshot().revision(), 0);
        println!("PASS failed discrete edit restores committed root without a revision change");
    }
}
