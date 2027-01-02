//! Close decisions belong to the document owner, not the window callback.
//! A recovery checkpoint is not a save to the user's selected file.
use crate::DurabilityStatus;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CloseState {
    Open,
    Settling,
    Choose { revision: u64 },
    Recovering { revision: u64 },
    RecoveryFailed { revision: u64 },
    EditFailed { revision: u64 },
    Ready { revision: u64 },
}

pub struct CloseGuard {
    document: u64,
    clean_revision: u64,
    state: CloseState,
}
impl CloseGuard {
    /// An untouched new canvas or newly opened target is initially clean,
    /// even when no recovery/save transaction has been issued in this session.
    pub fn new(document: u64, clean_revision: u64) -> Self {
        Self {
            document,
            clean_revision,
            state: CloseState::Open,
        }
    }
    pub fn is_dirty(&self, status: DurabilityStatus) -> bool {
        status.committed != self.clean_revision && status.saved != Some(status.committed)
    }
    pub fn state(&self) -> CloseState {
        self.state
    }
    pub fn admits_input(&self) -> bool {
        self.state == CloseState::Open
    }
    /// True only for the first close intent; caller fences the active prefix
    /// without cancelling edit jobs for already accepted Up events.
    pub fn request(&mut self) -> bool {
        if !self.admits_input() {
            return false;
        }
        self.state = CloseState::Settling;
        true
    }
    /// Drive from actual owner-observed committed/head receipts. The decision
    /// is made only after the final admitted edit has settled.
    pub fn observe(
        &mut self,
        status: DurabilityStatus,
        drawing: bool,
        recovery_failed: bool,
    ) -> Result<(), &'static str> {
        if status.document != self.document {
            return Err("close document changed");
        }
        match self.state {
            CloseState::Settling if !drawing => {
                let revision = status.committed;
                self.state = if revision == self.clean_revision || status.saved == Some(revision) {
                    CloseState::Ready { revision }
                } else {
                    CloseState::Choose { revision }
                };
            }
            CloseState::Recovering { revision } => {
                if status.committed != revision || drawing {
                    return Err("document changed after close decision");
                }
                if status.recoverable == Some(revision) && !status.recovery_pending {
                    self.state = CloseState::Ready { revision };
                } else if recovery_failed && !status.recovery_pending {
                    self.state = CloseState::RecoveryFailed { revision };
                }
            }
            CloseState::Choose { revision }
            | CloseState::RecoveryFailed { revision }
            | CloseState::EditFailed { revision }
            | CloseState::Ready { revision } => {
                if status.committed != revision || drawing {
                    return Err("document changed after close decision");
                }
            }
            CloseState::Open | CloseState::Settling => {}
        }
        Ok(())
    }
    /// A rejected final edit is not a clean document. Keep the live document
    /// until the user acknowledges the failure and cancels this close intent.
    pub fn fail_edit(&mut self, status: DurabilityStatus, drawing: bool) -> bool {
        if self.state != CloseState::Settling || status.document != self.document || drawing {
            return false;
        }
        self.state = CloseState::EditFailed {
            revision: status.committed,
        };
        true
    }
    /// Explicit Keep Recovery and Exit (not ordinary Save). Requires a
    /// matching final receipt, including after retry.
    pub fn keep_recovery(&mut self) -> bool {
        let (CloseState::Choose { revision } | CloseState::RecoveryFailed { revision }) =
            self.state
        else {
            return false;
        };
        self.state = CloseState::Recovering { revision };
        true
    }
    /// Explicitly close without saving to a user file, after admitted edits settle.
    pub fn discard(&mut self) -> bool {
        let (CloseState::Choose { revision }
        | CloseState::RecoveryFailed { revision }
        | CloseState::EditFailed { revision }) = self.state
        else {
            return false;
        };
        self.state = CloseState::Ready { revision };
        true
    }
    /// No teardown at this point: the same document and history remain live.
    pub fn cancel(&mut self) -> bool {
        if matches!(self.state, CloseState::Open | CloseState::Ready { .. }) {
            return false;
        }
        self.state = CloseState::Open;
        true
    }
}
