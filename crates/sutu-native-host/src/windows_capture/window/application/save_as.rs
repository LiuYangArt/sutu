//! Explicit new target Save As for a declared 8-bit document.
//! The underlying file worker is shared with compatibility exports, but only
//! this owner-level matching receipt can establish the document save target.
use super::{
    save_picker::{PickerTicket, SaveFlow, SavePicker},
    Application, Context, GpuWorker, PathBuf, Result, HWND, LPARAM, WAKE, WPARAM,
};
use crate::{CopyToken, SaveToken};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_KEYDOWN};
pub(super) struct SaveAs {
    pub target: PathBuf,
    pending: Option<(SaveToken, CopyToken)>,
}
impl SaveAs {
    pub fn new(target: PathBuf) -> Self {
        Self {
            target,
            pending: None,
        }
    }
}
impl Application {
    pub(super) fn request_save_as(&mut self, hwnd: HWND, gpu: &GpuWorker) -> Result<()> {
        if !self.admits_edit() || self.live.capture_held() || self.live.state().drawing {
            self.copy_status = Some("Finish the current stroke before Save As".into());
            return Ok(());
        }
        let Some(save) = self.save_as.as_ref() else {
            return Ok(());
        };
        if save.pending.is_some() {
            return Ok(());
        }
        let root = self.live.snapshot();
        if let Err(error) = super::native_capacity::admit_snapshot_save(root.total_tile_count()) {
            self.copy_status = Some(format!("Save As not started: {error}"));
            return Ok(());
        }
        if !crate::live_psd_copy::is_native_snapshot_target(&save.target) {
            if let Err(error) =
                super::native_capacity::admit_psd_save(root.size(), root.layer_count())
            {
                self.copy_status = Some(format!("PSD Save As not started: {error}"));
                return Ok(());
            }
        }
        if self.copy.is_none() {
            let hwnd_value = hwnd.0;
            self.copy = Some(crate::LivePsdCopy::start(
                self.recovery.budget(),
                super::native_capacity::MAX_PSD_IO_BYTES,
                move || {
                    unsafe { PostMessageW(HWND(hwnd_value), WAKE, WPARAM(0), LPARAM(0)) }.is_ok()
                },
            )?);
        }
        let (Some(save), Some(copy)) = (&mut self.save_as, &mut self.copy) else {
            return Ok(());
        };
        if save.pending.is_some() {
            return Ok(());
        }
        let file = match copy.request_save_as(self.live.snapshot(), save.target.clone()) {
            Ok(file) => file,
            Err(error) => {
                self.copy_status = Some(error.to_string());
                return Ok(());
            }
        };
        let token = match self.live.begin_save_as(file.request, file.revision) {
            Ok(token) => token,
            Err(error) => {
                if !copy.cancel_queued(&file) {
                    return Err("could not retire unaccepted SaveAs file request".into());
                }
                self.copy_status = Some(error.to_string());
                return Ok(());
            }
        };
        save.pending = Some((token, file));
        self.copy_status = None;
        copy.refresh(gpu)?;
        Ok(())
    }
    pub(super) fn finish_save_as(&mut self) -> Result<()> {
        let (Some(save), Some(copy)) = (&mut self.save_as, &self.copy) else {
            return Ok(());
        };
        let Some((_, expected)) = save.pending.as_ref() else {
            return Ok(());
        };
        let Some(receipt) = copy.last_receipt() else {
            return Ok(());
        };
        if &receipt.token != expected {
            return Err("unexpected SaveAs file receipt".into());
        }
        let (token, file) = save.pending.take().ok_or("missing SaveAs token")?;
        match &receipt.result {
            Ok(_) => {
                if crate::live_psd_copy::is_native_snapshot_target(&file.target) {
                    let Some(native) = receipt.written_native.as_ref().filter(|native| {
                        native.head.document == file.document
                            && native.head.revision == file.revision
                            && Some(native.head.profile) == file.save_as_profile
                    }) else {
                        self.live.save_done(token, None)?;
                        self.copy_status =
                            Some("Native snapshot receipt mismatch; not marked saved".into());
                        return Ok(());
                    };
                    self.live.save_done(
                        token,
                        Some((file.document, file.revision, token.target_generation)),
                    )?;
                    self.native_saved_target = Some(file.target.clone());
                    self.opened = None;
                    self.copy_status = Some(format!(
                        "Native canvas rev{} saved; next dirty Ctrl+S chooses a new file",
                        native.head.revision
                    ));
                    return Ok(());
                }
                let Some(source) = receipt
                    .written_source
                    .as_ref()
                    .filter(|s| s.path() == file.target)
                else {
                    self.live.save_done(token, None)?;
                    self.copy_status = Some(
                        "Save As receipt lacks the exact target fingerprint; not marked saved"
                            .into(),
                    );
                    return Ok(());
                };
                let had_target = self.opened.is_some() || self.native_saved_target.is_some();
                self.live.save_done(
                    token,
                    Some((file.document, file.revision, token.target_generation)),
                )?;
                self.opened = Some(super::OpenedMeta {
                    source: source.clone(),
                });
                self.native_saved_target = None;
                let suffix = if had_target {
                    "; original retained"
                } else {
                    ""
                };
                self.copy_status = Some(format!("Save As rev{} complete{suffix}", file.revision));
            }
            Err(error) => {
                self.live.save_done(token, None)?;
                self.copy_status =
                    Some(format!("Save As failed; previous target retained: {error}"));
            }
        }
        Ok(())
    }
}

impl Application {
    pub(super) fn request_save_key(
        &mut self,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
        only_dirty: bool,
    ) -> Result<()> {
        if self.admits_edit()
            && !self.live.capture_held()
            && self.live.idle_floating_move()
            && !self.live.durability().save_pending
            && !self.copy_pending()
        {
            // The old floating source is not in the committed root. Anchor
            // first and wait for that *specific* publication, never save the
            // pre-Move snapshot or block the native message loop.
            let Some(ticket) = PickerTicket::after_move(self.live.durability()) else {
                self.copy_status = Some("Save As revision exhausted".into());
                return Ok(());
            };
            ctx.set_input(false);
            self.live.fence(gpu, ctx.bump())?;
            if let Some(error) = self.live.apply_transform(gpu)? {
                self.copy_status = Some(format!("Save As Move rejected: {error:?}"));
                ctx.set_input(self.admits_edit());
                return Ok(());
            }
            self.save_picker = Some(SaveFlow::Anchoring(ticket));
            self.copy_status = Some("Applying floating Move before Save As".into());
            return Ok(());
        }
        if only_dirty
            && !self.live.durability().has_unsaved_changes()
            && self.admits_edit()
            && !self.live.capture_held()
            && !self.live.state().drawing
        {
            self.copy_status =
                Some("No new edits; no file written. Use Save As for a copy.".into());
            return Ok(());
        }
        self.request_runtime_picker(hwnd, ctx, gpu)
    }

    pub(super) fn cancel_anchor_save(&mut self, ctx: &Context, gpu: &GpuWorker) -> Result<bool> {
        if !matches!(self.save_picker, Some(SaveFlow::Anchoring(_))) {
            return Ok(false);
        }
        // The Move is an already accepted edit; only cancel the pending
        // file operation. Old input cannot become a new contact on resume.
        self.save_picker = None;
        self.copy_status = Some("Save As cancelled".into());
        self.live.fence(gpu, ctx.bump())?;
        self.ensure_wintab_available(ctx, gpu)?;
        ctx.set_input(self.admits_edit());
        Ok(true)
    }

    pub(super) fn request_runtime_picker(
        &mut self,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        if !self.admits_edit()
            || self.live.capture_held()
            || self.live.state().drawing
            || self.live.durability().save_pending
            || self.copy_pending()
        {
            self.copy_status =
                Some("Finish the current input or file operation before Save As".into());
            return Ok(());
        }
        let allow_psd =
            self.live.snapshot().profile().format() == sutu_native_engine::DocumentFormat::Psd8;
        // Hidden diagnostic passes the preselected fresh target through the
        // actual worker/receipt gate, never shows a dialog or uses system input.
        let simulated = if ctx.hidden {
            Some(
                self.save_as
                    .as_ref()
                    .ok_or("missing hidden picker fixture")?
                    .target
                    .clone(),
            )
        } else {
            None
        };
        self.live.fence(gpu, ctx.bump())?;
        ctx.set_input(false);
        if self.panel.is_some() {
            self.live.attach_panel()?;
        }
        let ticket = PickerTicket::from_status(self.live.durability());
        let hwnd_value = hwnd.0;
        let picker = SavePicker::start(
            ticket,
            move || {
                let choice = match simulated {
                    Some(target) => Ok(Some(target)),
                    None => super::launch::pick_runtime_save(HWND(hwnd_value), allow_psd),
                };
                choice
                    .and_then(|choice| {
                        if let Some(target) = choice.as_ref() {
                            super::launch::validate_new_save_target(target, allow_psd)?;
                        }
                        Ok(choice)
                    })
                    .map_err(|err| err.to_string())
            },
            move || {
                let _ = super::lifetime::post(HWND(hwnd_value), WAKE, 0);
            },
        );
        match picker {
            Ok(picker) => {
                self.save_picker = Some(SaveFlow::Choosing(picker));
                self.copy_status = None;
            }
            Err(error) => {
                ctx.set_input(self.admits_edit());
                self.copy_status = Some(error.to_string());
            }
        }
        Ok(())
    }

    pub(super) fn finish_runtime_picker(
        &mut self,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        if let Some(SaveFlow::Anchoring(ticket)) = self.save_picker.as_ref() {
            // GPU wakes may be for a preview or recovery first. No chooser
            // until the accepted raster/selection edit has actually retired.
            if self.live.state().drawing {
                return Ok(());
            }
            let matched = ticket.matches(self.live.durability());
            self.save_picker = None;
            if matched && self.admits_edit() {
                return self.request_runtime_picker(hwnd, ctx, gpu);
            }
            self.copy_status = Some("Save As retired: floating Move did not publish".into());
            self.live.fence(gpu, ctx.bump())?;
            self.ensure_wintab_available(ctx, gpu)?;
            ctx.set_input(self.admits_edit());
            return Ok(());
        }
        let Some(SaveFlow::Choosing(picker)) = self.save_picker.as_mut() else {
            return Ok(());
        };
        let Some(result) = picker.poll() else {
            return Ok(());
        };
        let ticket = picker.ticket;
        self.save_picker = None;
        if self.panel.is_some() {
            self.live.attach_panel()?;
        }
        if !self.admits_edit() {
            self.copy_status = Some("Save As retired because the document is closing".into());
            return Ok(());
        }
        self.live.fence(gpu, ctx.bump())?;
        self.ensure_wintab_available(ctx, gpu)?;
        ctx.set_input(self.admits_edit());
        if !ticket.matches(self.live.durability()) || self.live.state().drawing {
            self.copy_status = Some("Document changed; select a new Save As target again".into());
            return Ok(());
        }
        let target = match result {
            Ok(Some(target)) => target,
            Ok(None) => {
                self.copy_status = Some("Save As cancelled".into());
                return Ok(());
            }
            Err(error) => {
                self.copy_status = Some(error);
                return Ok(());
            }
        };
        self.save_as = Some(SaveAs::new(target));
        if ctx.hidden {
            println!(
                "PASS runtime picker result accepted for current document and committed revision"
            );
        }
        self.request_save_as(hwnd, gpu)
    }
}

pub(super) fn post_probe_save(hwnd: HWND, runtime: bool, normal_save: bool) -> Result<()> {
    if runtime || normal_save {
        super::lifetime::post(
            hwnd,
            super::lifetime::PICK_SAVE_AS_PROBE,
            usize::from(normal_save),
        )?;
        // A repeated local request while the first chooser is active cannot
        // create another worker or retarget the first file transaction.
        super::lifetime::post(
            hwnd,
            super::lifetime::PICK_SAVE_AS_PROBE,
            usize::from(normal_save),
        )
    } else {
        super::lifetime::post(hwnd, WM_KEYDOWN, super::lifetime::SAVE_AS)
    }
}
