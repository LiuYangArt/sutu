//! Shared GPU display scheduler for the actual window owner. It never waits
//! for a preview or frame and coalesces requests to the newest eligible prefix.
use crate::{CanvasGeometry, HostSession, LivePreviewGate};
use std::sync::Arc;
use sutu_native_engine::{EngineError, PixelRect, PreviewKey};
use sutu_native_gpu::{
    FrameContent, FrameOutcome, FrameRequest, GpuFrameCompletion, GpuPreviewCompletion, GpuTile,
    GpuWorker, PreviewFrame, RenderView, ScreenRing,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Scene {
    document: u64,
    revision: u64,
    geometry: u64,
    context: Option<PreviewKey>,
    overlay: Option<PixelRect>,
    lasso_draft: Option<(u64, u64, u64)>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SubmittedFrame {
    pub document: u64,
    pub revision: u64,
    pub geometry: u64,
    pub preview: Option<PreviewKey>,
    pub selection_overlay: Option<PixelRect>,
    pub draws: usize,
    pub cursor_overlay_active: bool,
    pub cursor_cache_hit: bool,
}
#[derive(Default)]
pub(crate) struct LiveDisplay {
    scene: Option<Scene>,
    gate: LivePreviewGate,
    requested: Option<PreviewKey>,
    preview_pending: bool,
    ready: Option<Arc<PreviewFrame>>,
    last_preview: Option<Arc<PreviewFrame>>,
    base_dirty: bool,
    cursor: Option<ScreenRing>,
    cursor_dirty: bool,
    frame_pending: Option<(u64, SubmittedFrame, Option<u64>)>,
    last_timed_preview: Option<PreviewKey>,
    pub(crate) submitted: Option<SubmittedFrame>,
    pub(crate) warning: Option<String>,
}
impl LiveDisplay {
    fn scene(host: &HostSession<GpuTile>, geometry: CanvasGeometry) -> Scene {
        let root = host.snapshot();
        Scene {
            document: root.document(),
            revision: root.revision(),
            geometry: geometry.revision(),
            overlay: host.selection_overlay(),
            lasso_draft: host.lasso_draft_identity(),
            context: host
                .preview_key()
                .map(|key| PreviewKey { sequence: 0, ..key }),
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
            self.base_dirty = scene.context.is_none();
        }
        Ok(())
    }
    pub(crate) fn preview_done(
        &mut self,
        host: &HostSession<GpuTile>,
        result: GpuPreviewCompletion,
    ) -> Result<(), EngineError> {
        self.preview_pending = false;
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
                self.last_preview = Some(frame.clone());
                self.ready = Some(frame);
                self.base_dirty = false;
            }
            Err(EngineError::DeviceLost) => return Err(EngineError::DeviceLost),
            Err(error) => {
                self.warning = Some(format!("Preview deferred: {error:?}"));
                self.last_preview = None;
                self.ready = None;
                self.base_dirty = true;
            }
        }
        Ok(())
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
            FrameOutcome::Submitted {
                draws,
                cursor_overlay_active,
                cursor_cache_hit,
                ..
            } => {
                frame.draws = draws;
                frame.cursor_overlay_active = cursor_overlay_active;
                frame.cursor_cache_hit = cursor_cache_hit;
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
            if !self.preview_pending && self.ready.is_none() && self.requested != Some(key) {
                match host.preview_work() {
                    Ok(Some(work)) => {
                        worker.dispatch_preview(work)?;
                        self.requested = Some(key);
                        self.preview_pending = true;
                    }
                    Ok(None) => {}
                    Err(crate::HostError::Engine(
                        EngineError::Busy | EngineError::BudgetExceeded,
                    )) => {
                        self.requested = Some(key);
                        self.warning =
                            Some("Preview deferred by resource/dependency budget".into());
                        self.base_dirty = true;
                    }
                    Err(error) => return Err(format!("{error:?}").into()),
                }
            }
        }
        self.send_ready(host, geometry, worker)
    }

    pub(crate) fn set_cursor(&mut self, cursor: Option<ScreenRing>) {
        if self.cursor != cursor {
            self.cursor = cursor;
            self.cursor_dirty = true;
        }
    }
    pub(crate) fn overlay_cursor_active(&self) -> bool {
        self.cursor.is_some()
            && self
                .submitted
                .is_some_and(|frame| frame.cursor_overlay_active)
    }
    pub(crate) fn idle(&self) -> bool {
        !self.preview_pending
            && self.frame_pending.is_none()
            && self.ready.is_none()
            && !self.base_dirty
            && !self.cursor_dirty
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
        let (content, preview) = if let Some(frame) = self.ready.take() {
            let key = frame.key();
            (
                FrameContent::Preview {
                    frame,
                    expected: key,
                },
                Some(key),
            )
        } else if self.base_dirty {
            self.base_dirty = false;
            (FrameContent::Committed(root.clone()), None)
        } else if self.cursor_dirty {
            // Cursor moves do not advance document/preview identity. Reuse the
            // last eligible preview or the committed root via the GPU cache.
            if let Some(frame) = self.last_preview.as_ref().filter(|frame| {
                host.preview_key().is_some_and(|current| {
                    frame.key().same_context(current) && frame.key().sequence <= current.sequence
                })
            }) {
                (
                    FrameContent::Preview {
                        frame: frame.clone(),
                        expected: frame.key(),
                    },
                    Some(frame.key()),
                )
            } else {
                (FrameContent::Committed(root.clone()), None)
            }
        } else {
            return Ok(());
        };
        let sample_us = match &content {
            FrameContent::Preview { frame, .. } => frame.sample_us(),
            FrameContent::Committed(_) => None,
        };
        let epoch = worker.reserve_frame_epoch()?;
        let (extent, document_origin, zoom) = geometry.render_parameters();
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
            lasso_draft: host
                .lasso_draft()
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
                .or_else(|| host.gradient_guide()),
            cursor_ring: self.cursor,
        })?;
        self.cursor_dirty = false;
        self.frame_pending = Some((
            epoch,
            SubmittedFrame {
                document: root.document(),
                revision: root.revision(),
                geometry: geometry.revision(),
                preview,
                selection_overlay: host.selection_overlay(),
                draws: 0,
                cursor_overlay_active: false,
                cursor_cache_hit: false,
            },
            sample_us,
        ));
        Ok(())
    }
}
