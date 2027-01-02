//! Window-owner recovery coordinator. Captures only published roots, coalesces
//! to the current root when idle, then writes through the separate store worker.
use crate::{LiveCanvas, RecoveryToken};
use std::path::PathBuf;
use sutu_native_gpu::{GpuWorker, RecoveryCaptureRequest, RecoveryTileIndex, RestoredRecoverySeed};
use sutu_native_storage::recovery::{
    RecoveryBudget, RecoveryImage, RecoveryPatch, RecoveryStoreEvent, RecoveryStoreWorker,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Pending {
    Capture {
        token: RecoveryToken,
        capture_id: u64,
        patch: bool,
    },
    Store {
        token: RecoveryToken,
        patch: bool,
        bytes: u64,
        seeded_bytes: u64,
    },
}
enum Captured {
    Full(RecoveryImage),
    Patch(RecoveryPatch),
}
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct RecoveryStats {
    pub full: u64,
    pub patches: u64,
    pub captured_bytes: u64,
    pub seeded_bytes: u64,
}
pub struct LiveRecovery {
    store: RecoveryStoreWorker,
    budget: RecoveryBudget,
    ready: bool,
    store_dead: bool,
    next_id: u64,
    pending: Option<Pending>,
    durable_tiles: Option<RecoveryTileIndex>,
    pending_tiles: Option<RecoveryTileIndex>,
    startup_seed: Option<RestoredRecoverySeed>,
    stats: RecoveryStats,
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
            durable_tiles: None,
            pending_tiles: None,
            startup_seed: None,
            stats: RecoveryStats::default(),
            failed_revision: None,
            warning: None,
        })
    }
    /// Install once, before the fresh independent store becomes ready.
    /// The seed's immutable GPU identity is checked again at dispatch.
    pub(crate) fn stage_restored_seed(&mut self, seed: RestoredRecoverySeed) -> Result<()> {
        if self.ready
            || self.pending.is_some()
            || self.startup_seed.is_some()
            || self.durable_tiles.is_some()
        {
            return Err("restore seed may only be installed on a fresh store".into());
        }
        self.startup_seed = Some(seed);
        Ok(())
    }
    #[cfg(feature = "gpu-psd-copy")]
    pub(crate) fn budget(&self) -> RecoveryBudget {
        self.budget
    }
    pub(crate) fn stats(&self) -> RecoveryStats {
        self.stats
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
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or("recovery request exhausted")?;
        let token = live.begin_recovery(id, status.committed)?;
        let root = live.snapshot();
        if root.document() != token.document || root.revision() != token.revision {
            live.recovery_done(token, None)?;
            return Err("recovery root changed on owner".into());
        }
        if let Some(seed) = self.startup_seed.take() {
            if self.durable_tiles.is_some() || status.recoverable.is_some() {
                return self.fail(
                    live,
                    token,
                    "restore seed cannot replace durable baseline".into(),
                );
            }
            let (image, index) = match seed.into_parts(&root) {
                Ok(value) => value,
                Err(error) => return self.fail(live, token, format!("Restore seed: {error}")),
            };
            if let Err(error) = image.validate(self.budget) {
                return self.fail(live, token, format!("Restore seed budget: {error}"));
            }
            let seeded_bytes = image.tiles.values().map(Vec::len).sum::<usize>() as u64;
            if let Err(error) = self.store.dispatch(token.request, image) {
                return self.fail(live, token, format!("Restore seed dispatch: {error:?}"));
            }
            self.pending_tiles = Some(index);
            self.pending = Some(Pending::Store {
                token,
                patch: false,
                bytes: 0,
                seeded_bytes,
            });
            return Ok(());
        }
        let capture_id = match worker.next_capture_id() {
            Ok(id) => id,
            Err(error) => return self.fail(live, token, format!("Recovery capture ID: {error:?}")),
        };
        let index = RecoveryTileIndex::new(&root);
        let patch = self.durable_tiles.as_ref().filter(|base| {
            status.recoverable == Some(base.head().revision)
                && status.document == base.head().document
        });
        let use_patch = patch.is_some();
        let dispatch = if let Some(base) = patch {
            let request = match base.patch_request(capture_id, root, self.budget) {
                Ok(value) => value,
                Err(error) => {
                    return self.fail(live, token, format!("Recovery patch plan: {error}"));
                }
            };
            worker.dispatch_patch_capture(request)
        } else {
            worker.dispatch_capture(RecoveryCaptureRequest {
                id: capture_id,
                root,
                budget: self.budget,
            })
        };
        if let Err(error) = dispatch {
            live.recovery_done(token, None)?;
            if error != sutu_native_engine::EngineError::Busy {
                self.failed_revision = Some(token.revision);
                self.warning = Some(format!("Recovery capture dispatch: {error:?}"));
            }
            return Ok(());
        }
        self.pending_tiles = Some(index);
        self.pending = Some(Pending::Capture {
            token,
            capture_id,
            patch: use_patch,
        });
        Ok(())
    }
    fn fail(&mut self, live: &mut LiveCanvas, token: RecoveryToken, error: String) -> Result<()> {
        self.pending = None;
        self.pending_tiles = None;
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
        if let Some(Pending::Capture {
            token,
            capture_id,
            patch,
        }) = self.pending
        {
            let completion = if patch {
                worker
                    .poll_patch_capture()?
                    .map(|done| (done.key, done.result.map(Captured::Patch)))
            } else {
                worker
                    .poll_capture()?
                    .map(|done| (done.key, done.result.map(Captured::Full)))
            };
            if let Some((key, result)) = completion {
                if key.id != capture_id
                    || key.document != token.document
                    || key.revision != token.revision
                {
                    return self.fail(live, token, "capture identity mismatch".into());
                }
                let captured = match result {
                    Ok(value) => value,
                    Err(error) => return self.fail(live, token, error),
                };
                let head = match &captured {
                    Captured::Full(image) => image.head,
                    Captured::Patch(patch) => patch.delta.head,
                };
                if head.document != token.document || head.revision != token.revision {
                    return self.fail(live, token, "capture root identity mismatch".into());
                }
                let bytes = match &captured {
                    Captured::Full(image) => image.tiles.values().map(Vec::len).sum::<usize>(),
                    Captured::Patch(patch) => patch
                        .delta
                        .changes
                        .values()
                        .filter_map(|v| v.as_ref())
                        .map(Vec::len)
                        .sum::<usize>(),
                } as u64;
                let dispatch = match captured {
                    Captured::Full(image) => self.store.dispatch(token.request, image),
                    Captured::Patch(patch) => self.store.dispatch_patch(token.request, patch),
                };
                if let Err(error) = dispatch {
                    return self.fail(live, token, format!("Recovery store dispatch: {error:?}"));
                }
                self.pending = Some(Pending::Store {
                    token,
                    patch,
                    bytes,
                    seeded_bytes: 0,
                });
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
                    if let Some(Pending::Store { token, .. }) = self.pending {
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
                    let Some(Pending::Store {
                        token,
                        patch,
                        bytes,
                        seeded_bytes,
                    }) = self.pending
                    else {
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
                            let index = self
                                .pending_tiles
                                .take()
                                .ok_or("missing pending recovery tile identity")?;
                            if index.head() != head {
                                return self.fail(
                                    live,
                                    token,
                                    "durable tile identity mismatch".into(),
                                );
                            }
                            live.recovery_done(token, Some((head.document, head.revision)))?;
                            self.durable_tiles = Some(index);
                            if patch {
                                self.stats.patches = self.stats.patches.saturating_add(1);
                            } else {
                                self.stats.full = self.stats.full.saturating_add(1);
                            }
                            self.stats.captured_bytes =
                                self.stats.captured_bytes.saturating_add(bytes);
                            self.stats.seeded_bytes =
                                self.stats.seeded_bytes.saturating_add(seeded_bytes);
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
