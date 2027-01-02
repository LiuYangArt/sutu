//! Owner-issued display request. A preview is not a transaction candidate.
use crate::{
    cursor_ring::ScreenRing,
    display::RenderView,
    document::GpuTile,
    executor::Executor,
    preview::PreviewFrame,
    surface::{DrawDecorations, FrameOutcome, SurfaceOutput},
};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use sutu_native_engine::{PixelRect, PreviewKey, Snapshot};
pub enum FrameContent {
    Committed(Snapshot<GpuTile>),
    Preview {
        frame: Arc<PreviewFrame>,
        expected: PreviewKey,
    },
}
pub struct FrameRequest {
    pub epoch: u64,
    pub view: RenderView,
    pub content: FrameContent,
    pub selection_overlay: Option<PixelRect>,
    pub retain_selection: bool,
    pub lasso_draft: Option<Arc<[[f32; 4]]>>,
    pub cursor_ring: Option<ScreenRing>,
}
pub struct GpuFrameCompletion {
    pub epoch: u64,
    pub result: Result<FrameOutcome, String>,
}
impl FrameRequest {
    pub(crate) fn execute(
        &self,
        gpu: &Executor,
        surface: Option<&mut SurfaceOutput<'_>>,
        latest: &AtomicU64,
    ) -> Result<FrameOutcome, String> {
        let current = || latest.load(Ordering::Acquire) == self.epoch;
        if !current() {
            return Ok(FrameOutcome::Stale);
        }
        let surface = surface.ok_or("worker has no drawable surface")?;
        let (root, preview) = match &self.content {
            FrameContent::Committed(root) => (root, None),
            FrameContent::Preview { frame, expected } => {
                if frame.key() != *expected {
                    return Err("preview key differs from owner".into());
                }
                (frame.base(), Some((frame.as_ref(), *expected)))
            }
        };
        surface.expect(root, self.view.geometry_revision);
        surface
            .resize(gpu, self.view.extent)
            .map_err(|e| e.to_string())?;
        surface
            .draw_frame(
                gpu,
                root,
                preview,
                self.view,
                DrawDecorations {
                    selection: self.selection_overlay,
                    retain_selection: self.retain_selection,
                    lasso_draft: self.lasso_draft.as_deref(),
                    cursor: self.cursor_ring,
                },
                current,
            )
            .map_err(|e| e.to_string())
    }
}
