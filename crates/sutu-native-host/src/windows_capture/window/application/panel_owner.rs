//! Panel messages reach the sole document owner.
use super::{Application, Context, GpuWorker, Result, HWND};
impl Application {
    pub(super) fn publish_panel(&mut self) {
        let admits = self.admits_edit();
        if let Some(panel) = self.panel.as_mut() {
            panel.publish(self.live.state(), admits);
        }
    }
    pub(super) fn panel_wake(
        &mut self,
        _hwnd: HWND,
        _ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        let admits = self.admits_edit();
        let Some(panel) = self.panel.as_mut() else {
            return Ok(());
        };
        for _ in 0..8 {
            let Some(request) = panel.poll() else {
                break;
            };
            let id = request.request_id;
            let reply = if admits {
                self.live.panel(gpu, request)?
            } else {
                self.live.reject_panel_while_closed(request)
            };
            panel.reply(id, reply);
        }
        if panel.is_disconnected() {
            self.live.cancel_curves(gpu)?;
        }
        if panel.is_disconnected() && !panel.succeeded() {
            self.capture_warning =
                Some("Independent panel disconnected; canvas remains live".into());
        }
        #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
        self.request_brush_picker(_hwnd, _ctx, gpu)?;
        Ok(())
    }
}
