//! Panel messages reach the sole document owner.
use super::{Application, Context, GpuWorker, PanelBridge, PanelLaunch, Result, HWND, PANEL_WAKE};
impl Application {
    pub(super) fn start_panel(&mut self, hwnd: HWND, launch: PanelLaunch) -> Result<()> {
        let hwnd_value = hwnd.0;
        let mut bridge = PanelBridge::start(launch, move || {
            super::lifetime::post(HWND(hwnd_value), PANEL_WAKE, 0).is_ok()
        })?;
        bridge.publish(self.live.attach_panel()?, self.admits_edit());
        self.panel = Some(bridge);
        Ok(())
    }

    pub(super) fn show_panel(&mut self, hwnd: HWND, gpu: &GpuWorker) -> Result<()> {
        let Some(launch) = self.panel_launch.clone() else {
            return Ok(());
        };
        if self
            .panel
            .as_ref()
            .is_some_and(|panel| !panel.is_disconnected())
        {
            return Ok(());
        }
        // The previous child has exited and its transport is retired. Reuse
        // the same owner, never rebuild the document or reacquire the tablet.
        self.live.retire_panel_tools(gpu)?;
        if let Err(error) = self.start_panel(hwnd, launch) {
            // The panel is optional; preserve the live canvas and allow retry.
            eprintln!("panel could not reopen: {error}");
        }
        Ok(())
    }

    pub(super) fn panel_hint(&self) -> &'static str {
        match self.panel.as_ref() {
            Some(panel) if panel.is_disconnected() && panel.succeeded() => " | F5: show controls",
            Some(panel) if panel.is_disconnected() => " | Controls disconnected; F5: reopen",
            _ => "",
        }
    }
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
            self.live.retire_panel_tools(gpu)?;
        }

        #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
        self.request_brush_picker(_hwnd, _ctx, gpu)?;
        Ok(())
    }
}
