//! Explicit new target Save As for a declared 8-bit document.
//! The underlying file worker is shared with compatibility exports, but only
//! this owner-level matching receipt can establish the document save target.
use super::{Application, GpuWorker, PathBuf, Result};
use crate::{CopyToken, SaveToken};
use sutu_native_storage::Psd8Profile;
pub(super) struct SaveAs {
    pub target: PathBuf,
    profile: Psd8Profile,
    pending: Option<(SaveToken, CopyToken)>,
}
impl SaveAs {
    pub fn new(target: PathBuf, opened: Option<&super::OpenedMeta>) -> Self {
        let profile = opened.map_or_else(
            || Psd8Profile {
                dpi: 72,
                layer_name: "Layer 1".into(),
            },
            |opened| Psd8Profile {
                dpi: opened.dpi,
                layer_name: opened.layer_name.clone(),
            },
        );
        Self {
            target,
            profile,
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
        let (Some(save), Some(copy)) = (&mut self.save_as, &mut self.copy) else {
            return Ok(());
        };
        if save.pending.is_some() {
            return Ok(());
        }
        let file = match copy.request_save_as(
            self.live.snapshot(),
            save.target.clone(),
            save.profile.clone(),
        ) {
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
                let had_target = self.opened.is_some();
                self.live.save_done(
                    token,
                    Some((file.document, file.revision, token.target_generation)),
                )?;
                self.opened = Some(super::OpenedMeta {
                    source: source.clone(),
                    dpi: save.profile.dpi,
                    layer_name: save.profile.layer_name.clone(),
                });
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
