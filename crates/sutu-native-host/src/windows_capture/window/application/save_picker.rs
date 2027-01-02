//! Short-lived native file picker worker: only the document owner accepts its result.
use super::{PathBuf, Result};
use crate::DurabilityStatus;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
        Arc,
    },
    thread,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct PickerTicket {
    document: u64,
    revision: u64,
}
impl PickerTicket {
    pub fn from_status(status: DurabilityStatus) -> Self {
        Self {
            document: status.document,
            revision: status.committed,
        }
    }
    pub fn after_move(status: DurabilityStatus) -> Option<Self> {
        Some(Self {
            document: status.document,
            revision: status.committed.checked_add(1)?,
        })
    }
    pub fn matches(self, status: DurabilityStatus) -> bool {
        self == Self::from_status(status) && !status.save_pending
    }
}

type PickResult<T> = std::result::Result<Option<T>, String>;
pub(super) type SavePicker = ModalPicker<PickerTicket, PathBuf>;
pub(super) enum SaveFlow {
    Anchoring(PickerTicket),
    Choosing(SavePicker),
}
pub(super) struct ModalPicker<Ticket, T> {
    pub ticket: Ticket,
    rx: Receiver<PickResult<T>>,
    retired: Arc<AtomicBool>,
}
impl<Ticket, T: Send + 'static> ModalPicker<Ticket, T> {
    pub fn start(
        ticket: Ticket,
        choose: impl FnOnce() -> PickResult<T> + Send + 'static,
        wake: impl FnOnce() + Send + 'static,
    ) -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel(1);
        let retired = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::clone(&retired);
        thread::Builder::new()
            .name("sutu-file-picker".into())
            .spawn(move || {
                // Panics must also wake the owner so the modal gate can recover.
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(choose))
                    .unwrap_or_else(|_| Err("Native modal chooser failed".into()));
                if tx.send(result).is_ok() && !cancelled.load(Ordering::Acquire) {
                    wake();
                }
            })?;
        Ok(Self {
            ticket,
            rx,
            retired,
        })
    }
    pub fn poll(&mut self) -> Option<PickResult<T>> {
        match self.rx.try_recv() {
            Ok(value) => Some(value),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => {
                Some(Err("Native modal chooser disconnected".into()))
            }
        }
    }
}
impl<Ticket, T> Drop for ModalPicker<Ticket, T> {
    fn drop(&mut self) {
        // Normal close waits for the dialog result. On abnormal teardown
        // retire the callback without blocking the owner on user interaction.
        self.retired.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn status(document: u64, revision: u64) -> DurabilityStatus {
        DurabilityStatus {
            document,
            committed: revision,
            recoverable: None,
            saved: None,
            recovery_pending: false,
            save_pending: false,
        }
    }
    #[test]
    fn ticket_is_bound_to_exact_owner_and_revision() {
        let s = status(7, 11);
        let t = PickerTicket::from_status(s);
        assert!(t.matches(s));
        assert!(!t.matches(status(8, 11)));
        assert!(!t.matches(status(7, 12)));
        assert!(!t.matches(DurabilityStatus {
            save_pending: true,
            ..s
        }));
    }
    #[test]
    fn anchor_ticket_accepts_only_next_committed_revision() {
        let old = status(7, 11);
        let ticket = PickerTicket::after_move(old).unwrap();
        assert!(!ticket.matches(old));
        assert!(ticket.matches(status(7, 12)));
        assert!(!ticket.matches(status(8, 12)));
        assert!(!ticket.matches(status(7, 13)));
        assert!(!ticket.matches(DurabilityStatus {
            save_pending: true,
            ..status(7, 12)
        }));
        assert!(PickerTicket::after_move(status(7, u64::MAX)).is_none());
    }

    #[test]
    fn chooser_is_async_and_cancellation_or_failure_are_distinct() {
        let ticket = PickerTicket::from_status(status(7, 2));
        for outcome in [
            Ok(None),
            Ok(Some(PathBuf::from("new.psd"))),
            Err("error".into()),
        ] {
            let expected = outcome.clone();
            let (release, wait) = mpsc::sync_channel(1);
            let (wake, woke) = mpsc::sync_channel(1);
            let mut picker = SavePicker::start(
                ticket,
                move || {
                    wait.recv().unwrap();
                    outcome
                },
                move || {
                    let _ = wake.send(());
                },
            )
            .unwrap();
            assert!(picker.poll().is_none());
            release.send(()).unwrap();
            woke.recv_timeout(std::time::Duration::from_secs(2))
                .unwrap();
            assert_eq!(picker.poll(), Some(expected));
        }
    }
}
