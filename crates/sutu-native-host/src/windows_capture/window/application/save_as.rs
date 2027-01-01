//! Explicit new target Save As for a supported declared 8-bit source.
//! The underlying file worker is shared with compatibility exports, but only
//! this owner-level matching receipt can establish the document save target.
use super::{Application, GpuWorker, PathBuf, Result};
use crate::{CopyToken, SaveToken};
use sutu_native_storage::Psd8Profile;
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
    pub(super) fn request_save_as(&mut self, gpu: &GpuWorker) -> Result<()> {
        if !self.started || !self.close.admits_input() || self.live.state().drawing {
            self.copy_status = Some("Finish the current stroke before Save As".into());
            return Ok(());
        }
        let (Some(save), Some(opened), Some(copy)) =
            (&mut self.save_as, &self.opened, &mut self.copy)
        else {
            return Ok(());
        };
        if save.pending.is_some() {
            return Ok(());
        }
        let profile = Psd8Profile {
            dpi: opened.dpi,
            layer_name: opened.layer_name.clone(),
        };
        let file = match copy.request_save_as(self.live.snapshot(), save.target.clone(), profile) {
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
                let opened = self.opened.as_mut().ok_or("opened PSD profile missing")?;
                self.live.save_done(
                    token,
                    Some((file.document, file.revision, token.target_generation)),
                )?;
                opened.source = source.clone();
                self.copy_status = Some(format!(
                    "Save As rev{} complete; original retained",
                    file.revision
                ));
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
