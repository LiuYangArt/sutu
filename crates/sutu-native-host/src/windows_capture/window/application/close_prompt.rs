//! The owner stays responsive while the native close dialog awaits a choice.
use super::{Application, Context, GpuWorker, Result, HWND, WAKE};
use crate::CloseState;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use windows::{core::w, Win32::UI::WindowsAndMessaging::*};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Choice {
    Save,
    Discard,
    Cancel,
}

pub(super) struct ClosePrompt(Receiver<Choice>);
impl ClosePrompt {
    pub(super) fn start(hwnd: HWND, failed: bool) -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel(1);
        let owner = hwnd.0;
        std::thread::Builder::new()
            .name("sutu-close-prompt".into())
            .spawn(move || {
                let choice = unsafe {
                    if failed || !cfg!(feature = "gpu-psd-copy") {
                        match MessageBoxW(
                            HWND(owner),
                            w!("Close without saving?"),
                            w!("Sutu"),
                            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
                        ) {
                            IDYES => Choice::Discard,
                            _ => Choice::Cancel,
                        }
                    } else {
                        match MessageBoxW(
                            HWND(owner),
                            w!("Save changes before closing?"),
                            w!("Sutu"),
                            MB_YESNOCANCEL | MB_ICONQUESTION | MB_DEFBUTTON2,
                        ) {
                            IDYES => Choice::Save,
                            IDNO => Choice::Discard,
                            _ => Choice::Cancel,
                        }
                    }
                };
                if tx.send(choice).is_ok() {
                    let _ = super::lifetime::post(HWND(owner), WAKE, 0);
                }
            })?;
        Ok(Self(rx))
    }
}
impl Application {
    pub(super) fn poll_close_prompt(&mut self) -> Option<Choice> {
        let result = match self.close_prompt.as_ref()?.0.try_recv() {
            Ok(choice) => choice,
            Err(TryRecvError::Empty) => return None,
            Err(TryRecvError::Disconnected) => Choice::Cancel,
        };
        self.close_prompt = None;
        Some(result)
    }
    pub(super) fn apply_close_choice(
        &mut self,
        choice: Choice,
        _hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        if choice == Choice::Discard {
            self.close.discard();
            return Ok(());
        }
        let failed = matches!(self.close.state(), CloseState::EditFailed { .. });
        if self.close.cancel() {
            if failed {
                self.live.acknowledge_edit_failure();
            }
            self.live.fence(gpu, ctx.bump())?;
            self.ensure_wintab_available(ctx, gpu)?;
            ctx.set_input(self.admits_edit());
        }
        #[cfg(feature = "gpu-psd-copy")]
        if choice == Choice::Save && !failed {
            let revision = self.live.durability().committed;
            self.request_runtime_picker(_hwnd, ctx, gpu)?;
            if self.file_picker_pending() {
                self.close_after_save = Some(revision);
            }
        }
        Ok(())
    }
    #[cfg(feature = "gpu-psd-copy")]
    pub(super) fn advance_close_save(&mut self) {
        let Some(revision) = self.close_after_save else {
            return;
        };
        let status = self.live.durability();
        if self.file_picker_pending() || status.save_pending {
            return;
        }
        self.close_after_save = None;
        if status.saved == Some(revision)
            && status.committed == revision
            && !self.live.state().drawing
            && !self.live.capture_held()
        {
            self.close.request();
        }
    }
}
