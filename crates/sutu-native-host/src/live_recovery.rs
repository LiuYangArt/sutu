//! Window-owner recovery coordinator. Captures only published roots, coalesces
//! to the current root when idle, then writes through the separate store worker.
use crate::{LiveCanvas, RecoveryToken};
use std::path::PathBuf;
use sutu_native_gpu::{GpuWorker, RecoveryCaptureRequest};
use sutu_native_storage::recovery::{RecoveryBudget, RecoveryStoreEvent, RecoveryStoreWorker};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Pending {
    Capture {
        token: RecoveryToken,
        capture_id: u64,
    },
    Store(RecoveryToken),
}
pub struct LiveRecovery {
    store: RecoveryStoreWorker,
    budget: RecoveryBudget,
    ready: bool,
    store_dead: bool,
    next_id: u64,
    pending: Option<Pending>,
    failed_revision: Option<u64>,
    warning: Option<String>,
}
impl LiveRecovery {
    /// Only a new internal recovery file. Existing checkpoints need the
    /// explicit new-document restore path before writing in a new session.
    pub fn create(
        path: PathBuf,
        budget: RecoveryBudget,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> Result<Self> {
        Ok(Self {
            store: RecoveryStoreWorker::create(path, budget, wakeup)?,
            budget,
            ready: false,
            store_dead: false,
            next_id: 1,
            pending: None,
            failed_revision: None,
            warning: None,
        })
    }
    pub fn warning(&self) -> Option<&str> {
        self.warning.as_deref()
    }
    pub fn is_ready(&self) -> bool {
        self.ready
    }
    pub fn can_retry(&self) -> bool {
        !self.store_dead
    }
    pub fn retry(&mut self) {
        // A disconnected writer must be explicitly reopened with a validated
        // target; retrying a write on a dead channel cannot claim success.
        if !self.store_dead {
            self.failed_revision = None;
            self.warning = None;
        }
    }
    pub fn refresh(&mut self, live: &mut LiveCanvas, worker: &GpuWorker) -> Result<()> {
        let status = live.durability();
        // A held contact or precise edit gets priority. A later Down can still
        // proceed during the independently scheduled capture or store.
        if !self.ready
            || self.pending.is_some()
            || worker.capture_pending()
            || live.state().drawing
            || !status.has_unrecoverable_changes()
            || self.failed_revision == Some(status.committed)
        {
            return Ok(());
        }
        let capture_id = worker.next_capture_id()?;
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or("recovery request exhausted")?;
        let token = live.begin_recovery(id, status.committed)?;
        let root = live.snapshot();
        if root.document() != token.document || root.revision() != token.revision {
            live.recovery_done(token, None)?;
            return Err("recovery root changed on owner".into());
        }
        if let Err(error) = worker.dispatch_capture(RecoveryCaptureRequest {
            id: capture_id,
            root,
            budget: self.budget,
        }) {
            live.recovery_done(token, None)?;
            if error != sutu_native_engine::EngineError::Busy {
                self.failed_revision = Some(token.revision);
                self.warning = Some(format!("Recovery capture dispatch: {error:?}"));
            }
            return Ok(());
        }
        self.pending = Some(Pending::Capture { token, capture_id });
        Ok(())
    }
    fn fail(&mut self, live: &mut LiveCanvas, token: RecoveryToken, error: String) -> Result<()> {
        self.pending = None;
        live.recovery_done(token, None)?;
        self.failed_revision = Some(token.revision);
        self.warning = Some(error);
        Ok(())
    }
    /// May be called for coalesced wakeups from either worker.
    pub fn wake(&mut self, live: &mut LiveCanvas, worker: &GpuWorker) -> Result<()> {
        self.poll(live, worker)?;
        self.refresh(live, worker)
    }
    /// Consume only this owner's own capture. An explicit copy coordinator may
    /// hold the shared GPU capture slot; neither consumer steals its receipt.
    pub fn poll(&mut self, live: &mut LiveCanvas, worker: &GpuWorker) -> Result<()> {
        if let Some(Pending::Capture { token, capture_id }) = self.pending {
            if let Some(completion) = worker.poll_capture()? {
                if completion.key.id != capture_id
                    || completion.key.document != token.document
                    || completion.key.revision != token.revision
                {
                    return self.fail(live, token, "capture identity mismatch".into());
                }
                match completion.result {
                    Ok(image)
                        if image.head.document == token.document
                            && image.head.revision == token.revision =>
                    {
                        if let Err(error) = self.store.dispatch(token.request, image) {
                            return self.fail(
                                live,
                                token,
                                format!("Recovery store dispatch: {error:?}"),
                            );
                        }
                        self.pending = Some(Pending::Store(token));
                    }
                    Ok(_) => {
                        return self.fail(live, token, "capture image identity mismatch".into())
                    }
                    Err(error) => return self.fail(live, token, error),
                }
            }
        }
        let event = if self.store_dead {
            None
        } else {
            match self.store.poll() {
                Ok(event) => event,
                Err(error) => {
                    self.store_dead = true;
                    self.ready = false;
                    let message = format!("Recovery store disconnected: {error:?}");
                    if let Some(Pending::Store(token)) = self.pending {
                        self.fail(live, token, message)?;
                    } else {
                        self.warning = Some(message);
                    }
                    None
                }
            }
        };
        if let Some(event) = event {
            match event {
                RecoveryStoreEvent::Ready(Ok(None)) => self.ready = true,
                RecoveryStoreEvent::Ready(Ok(Some(_))) => {
                    return Err("new store has an existing checkpoint".into())
                }
                RecoveryStoreEvent::Ready(Err(error)) => {
                    self.store_dead = true;
                    self.warning = Some(error);
                    return Ok(());
                }
                RecoveryStoreEvent::Receipt(receipt) => {
                    let Some(Pending::Store(token)) = self.pending else {
                        return Err("unexpected SQLite receipt".into());
                    };
                    if receipt.id != token.request
                        || receipt.requested.document != token.document
                        || receipt.requested.revision != token.revision
                    {
                        return self.fail(live, token, "SQLite receipt identity mismatch".into());
                    }
                    match receipt.result {
                        Ok(head) if head == receipt.requested => {
                            live.recovery_done(token, Some((head.document, head.revision)))?;
                            self.pending = None;
                            self.failed_revision = None;
                            self.warning = None;
                        }
                        Ok(_) => {
                            return self.fail(
                                live,
                                token,
                                "SQLite acknowledged different head".into(),
                            )
                        }
                        Err(error) => return self.fail(live, token, error),
                    }
                }
            }
        }
        Ok(())
    }
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }
    pub fn begin_shutdown(&mut self) {
        self.store.begin_shutdown();
    }
    pub fn is_finished(&self) -> bool {
        self.store.is_finished()
    }
}
