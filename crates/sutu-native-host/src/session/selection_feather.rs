//! Cold CPU feather has one owner ticket. The worker holds only immutable
//! selection alpha, no document/GPU handles, and never changes document state.
use super::*;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    thread::{self, JoinHandle},
};

struct Task {
    document: u64,
    revision: u64,
    selection_revision: u64,
    lease: u64,
    cancel: Arc<AtomicBool>,
    result: Receiver<Result<PixelSelection, EngineError>>,
    handle: Option<JoinHandle<()>>,
}
impl Task {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}
impl Drop for Task {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
        // During shutdown or completed polling only. The worker checks
        // cancellation between tiles and every 32 lines within each pass.
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
#[derive(Default)]
pub(super) struct SelectionFeather {
    task: Option<Task>,
    pub(super) error: Option<PanelError>,
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
}
impl SelectionFeather {
    pub(super) fn running(&self) -> bool {
        self.task.as_ref().is_some_and(|t| !t.cancelled())
    }
    pub(super) fn abandon(&mut self) {
        if let Some(task) = &self.task {
            task.cancel.store(true, Ordering::Relaxed);
        }
    }
}
impl<T: TileData> HostSession<T> {
    pub fn set_selection_wakeup(&mut self, wake: impl Fn() + Send + Sync + 'static) {
        self.feather.wake = Some(Arc::new(wake));
    }
    pub(super) fn begin_selection_feather(
        &mut self,
        doc: u64,
        selection: u64,
        radius: u16,
    ) -> Result<(), PanelError> {
        if self.feather.task.is_some()
            || self.ingress.held()
            || self.engine.queue_len() != 0
            || self.in_flight.is_some()
        {
            return Err(PanelError::Busy);
        }
        let root = self.snapshot();
        let current = root.pixel_selection();
        if root.revision() != doc || current.revision != selection {
            return Err(PanelError::RevisionConflict);
        }
        if radius > sutu_native_engine::MAX_FEATHER_RADIUS
            || current.shape == PixelSelection::Unrestricted
        {
            return Err(PanelError::Rejected);
        }
        if radius == 0 || current.shape == PixelSelection::Empty {
            return Ok(());
        }
        let next = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let size = root.size();
        let shape = current.shape.clone();
        let wake = self.feather.wake.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("Sutu selection feather".into())
            .spawn(move || {
                let result =
                    shape.feathered(size, radius, || worker_cancel.load(Ordering::Relaxed));
                let _ = tx.send(result);
                if let Some(wake) = wake {
                    wake();
                }
            })
            .map_err(|_| PanelError::Budget)?;
        self.feather.task = Some(Task {
            document: root.document(),
            revision: doc,
            selection_revision: selection,
            lease: self.panel_lease,
            cancel,
            result: rx,
            handle: Some(handle),
        });
        self.feather.error = None;
        self.config_revision = next;
        Ok(())
    }
    pub fn cancel_selection_feather(&mut self) -> Result<bool, PanelError> {
        if !self.feather.running() {
            return Ok(false);
        }
        self.config_revision = self
            .config_revision
            .checked_add(1)
            .ok_or(PanelError::Budget)?;
        self.feather.abandon();
        self.feather.error = None;
        Ok(true)
    }
    pub(super) fn cancel_selection_feather_request(
        &mut self,
        expected: u64,
    ) -> Result<(), PanelError> {
        if expected != self.config_revision {
            return Err(PanelError::RevisionConflict);
        }
        self.cancel_selection_feather()?;
        Ok(())
    }
    /// Poll only on owner wakes. If a suppressed Down arrived while busy,
    /// retain the result until its Up/fence. No contact tail can paint.
    pub fn poll_selection_feather(&mut self) -> Result<bool, HostError> {
        let Some(task) = &self.feather.task else {
            return Ok(false);
        };
        if self.ingress.held() && !task.cancelled() {
            return Ok(false);
        }
        let result = match task.result.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Empty) => return Ok(false),
            Err(TryRecvError::Disconnected) => Err(EngineError::InvalidCandidate),
        };
        let task = self.feather.task.take().expect("polled task");
        if task.cancelled() {
            return Ok(false);
        }
        self.config_revision = self
            .config_revision
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        let root = self.snapshot();
        if root.document() != task.document
            || root.revision() != task.revision
            || root.pixel_selection().revision != task.selection_revision
            || self.panel_lease != task.lease
        {
            self.feather.error = Some(PanelError::RevisionConflict);
            return Ok(true);
        }
        match result {
            Ok(shape) => {
                if let Err(error) = self.set_pixel_selection(root.revision(), shape) {
                    self.feather.error = Some(host_panel_error(error));
                }
            }
            Err(error) => self.feather.error = Some(layer_error(error)),
        }
        Ok(true)
    }
}
