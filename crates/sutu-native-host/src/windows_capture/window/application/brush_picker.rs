//! Brush-only async chooser. No file path or mask enters PanelAction.
use super::save_picker::ModalPicker;
use super::{Application, Context, GpuWorker, Result, HWND, WAKE};
use crate::{
    static_tip_catalog::{choose_with_panel, StaticTipCatalog},
    BrushTipTicket,
};
use sutu_native_engine::brush::StaticTip;
pub(super) type BrushPicker = ModalPicker<Option<BrushTipTicket>, StaticTip>;
impl Application {
    pub(super) fn request_brush_picker(
        &mut self,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        let Some(request) = self.live.take_requested_brush_tip() else {
            return Ok(());
        };
        if ctx.backend == crate::windows_capture::NativeInputBackend::WinTab {
            self.wintab_wake(hwnd, ctx, gpu)?;
        }
        if !self.admits_edit()
            || self.live.capture_held()
            || self.live.state().drawing
            || self.live.durability().save_pending
            || self.copy_pending()
            || self
                .live
                .begin_brush_tip_change(self.live.state().config_revision)
                .ok()
                .as_ref()
                != Some(&request)
        {
            self.copy_status =
                Some("Finish current input or file operation before choosing a tip".into());
            return Ok(());
        }
        let Some(panel) = self.panel_launch.as_ref().map(|launch| launch.path.clone()) else {
            return Ok(());
        };
        // Only an explicit user action opens a real chooser; hidden tests may supply a fixture.
        let fixture = if ctx.hidden {
            std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_ABR").map(std::path::PathBuf::from)
        } else {
            None
        };
        if ctx.hidden && fixture.is_none() {
            self.copy_status = Some("Hidden brush picker has no fixture".into());
            return Ok(());
        }
        self.live.fence(gpu, ctx.bump())?;
        ctx.set_input(false);
        self.live.attach_panel()?;
        let ticket = self
            .live
            .begin_brush_tip_change(self.live.state().config_revision)
            .map_err(|e| format!("brush picker ticket: {e:?}"))?;
        let hwnd_value = hwnd.0;
        let hidden = ctx.hidden;
        let probe_cancel =
            hidden && std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_CANCEL").is_some();
        match BrushPicker::start(
            Some(ticket),
            move || {
                let choice = match fixture {
                    Some(path) => Ok(Some(path)),
                    None => super::launch::pick_runtime_brush_tip(HWND(hwnd_value)),
                };
                choice
                    .and_then(|source| match source {
                        Some(path) => {
                            let catalog = StaticTipCatalog::read(&path)?;
                            let mode: &[&str] = if hidden {
                                &[
                                    "--brush-tip-picker-probe",
                                    if probe_cancel { "cancel" } else { "second" },
                                ]
                            } else {
                                &["--brush-tip-picker"]
                            };
                            choose_with_panel(catalog, &panel, mode)
                        }
                        None => Ok(None),
                    })
                    .map_err(|e| e.to_string())
            },
            move || {
                let _ = super::lifetime::post(HWND(hwnd_value), WAKE, 0);
            },
        ) {
            Ok(picker) => {
                self.brush_picker = Some(picker);
                self.copy_status = None;
            }
            Err(e) => {
                ctx.set_input(self.admits_edit());
                self.copy_status = Some(e.to_string());
            }
        }
        Ok(())
    }

    pub(super) fn finish_brush_picker(
        &mut self,
        _hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        let Some(picker) = self.brush_picker.as_mut() else {
            return Ok(());
        };
        let Some(result) = picker.poll() else {
            return Ok(());
        };
        let ticket = picker.ticket.take();
        self.brush_picker = None;
        // The modal itself deliberately changes focus. Only generation can be renewed;
        // document, revision, config, lease and idle still must match.
        let accepted = if self.admits_edit() {
            match (ticket, result) {
                (Some(ticket), Ok(Some(tip))) => match self.live.renew_modal_tip_ticket(ticket) {
                    Ok(ticket) => self
                        .live
                        .apply_brush_tip_change(gpu, ticket, Some(tip))?
                        .map(|e| format!("Brush tip rejected: {e:?}"))
                        .unwrap_or_else(|| "Static brush tip selected".into()),
                    Err(e) => format!("Brush tip retired: {e:?}"),
                },
                (_, Ok(None)) => "Brush tip selection cancelled".into(),
                (_, Err(error)) => error,
                _ => "Brush tip retired".into(),
            }
        } else {
            "Brush picker retired while closing".into()
        };
        if ctx.hidden {
            println!("Native brush picker: {accepted}");
        }
        self.copy_status = Some(accepted);
        if self.panel.is_some() {
            self.live.attach_panel()?;
        }
        if self.admits_edit() {
            self.live.fence(gpu, ctx.bump())?;
            self.ensure_wintab_available(ctx, gpu)?;
            ctx.set_input(self.admits_edit());
        }
        Ok(())
    }
}
