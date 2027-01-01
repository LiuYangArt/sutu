use crate::{
    document::{cold_rgba8, execute, GpuTile},
    executor::Executor,
    preview::{execute_preview, PreviewFrame},
};
use std::{
    cell::Cell,
    sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError},
    thread::{self, JoinHandle},
    time::Duration,
};
use sutu_native_engine::{Candidate, EngineError, Job, PreviewKey, PreviewWork, Snapshot, Ticket};

const TIMEOUT: Duration = Duration::from_secs(30);
type Result<T> = std::result::Result<T, EngineError>;

enum Command {
    Render(Job<GpuTile>),
    Preview(PreviewWork<GpuTile>),
    // Deliberate cold validation path. No panel or live input calls this.
    Readback(
        Snapshot<GpuTile>,
        SyncSender<std::result::Result<Vec<u8>, String>>,
    ),
}

pub struct GpuCompletion {
    pub ticket: Ticket,
    pub result: Result<Candidate<GpuTile>>,
}

pub struct GpuPreviewCompletion {
    pub key: PreviewKey,
    pub result: Result<PreviewFrame>,
}

/// One bounded worker owns the GPU device and queue. Input/document ownership
/// only sends immutable jobs and consumes completed candidates.
pub struct GpuWorker {
    tx: Option<SyncSender<Command>>,
    rx: Receiver<GpuCompletion>,
    preview_rx: Receiver<GpuPreviewCompletion>,
    edit_pending: Cell<bool>,
    preview_pending: Cell<bool>,
    handle: Option<JoinHandle<()>>,
}
impl GpuWorker {
    pub fn start() -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::start_with_wakeup(|| true)
    }
    /// The host supplies an event-loop wakeup; its callback performs no GPU or document work.
    pub fn start_with_wakeup(
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        // Reserve one queued edit and one preview; previews cannot consume the edit slot.
        let (tx, jobs) = mpsc::sync_channel(2);
        let (preview_results, preview_rx) = mpsc::sync_channel(1);
        let (results, rx) = mpsc::sync_channel(1);
        let (init, ready) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("sutu-gpu-worker".into())
            .spawn(move || {
                let gpu = match Executor::new() {
                    Ok(gpu) => {
                        if init.send(Ok::<_, String>(())).is_err() {
                            return;
                        }
                        gpu
                    }
                    Err(error) => {
                        let _ = init.send(Err(error.to_string()));
                        return;
                    }
                };
                while let Ok(command) = jobs.recv() {
                    match command {
                        Command::Render(job) => {
                            let ticket = job.ticket();
                            let result = execute(&gpu, &job);
                            // A dead or stalled consumer must not silently lose a completion.
                            if results.try_send(GpuCompletion { ticket, result }).is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                        Command::Preview(work) => {
                            let key = work.key();
                            let result = execute_preview(&gpu, &work);
                            if preview_results
                                .try_send(GpuPreviewCompletion { key, result })
                                .is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                        Command::Readback(snapshot, reply) => {
                            let _ =
                                reply.send(cold_rgba8(&gpu, &snapshot).map_err(|e| e.to_string()));
                        }
                    }
                }
            })?;
        ready.recv_timeout(TIMEOUT)??;
        Ok(Self {
            tx: Some(tx),
            rx,
            preview_rx,
            edit_pending: Cell::new(false),
            preview_pending: Cell::new(false),
            handle: Some(handle),
        })
    }

    pub fn dispatch(&self, job: Job<GpuTile>) -> Result<()> {
        if self.edit_pending.get() {
            return Err(EngineError::Busy);
        }
        self.send(Command::Render(job))?;
        self.edit_pending.set(true);
        Ok(())
    }
    pub fn dispatch_preview(&self, work: PreviewWork<GpuTile>) -> Result<()> {
        if self.preview_pending.get() {
            return Err(EngineError::Busy);
        }
        self.send(Command::Preview(work))?;
        self.preview_pending.set(true);
        Ok(())
    }
    fn send(&self, command: Command) -> Result<()> {
        let tx = self.tx.as_ref().ok_or(EngineError::DeviceLost)?;
        tx.try_send(command).map_err(|e| match e {
            TrySendError::Full(_) => EngineError::Busy,
            TrySendError::Disconnected(_) => EngineError::DeviceLost,
        })
    }
    pub fn poll(&self) -> Result<Option<GpuCompletion>> {
        match self.rx.try_recv() {
            Ok(value) => {
                self.edit_pending.set(false);
                Ok(Some(value))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(EngineError::DeviceLost),
        }
    }
    pub fn poll_preview(&self) -> Result<Option<GpuPreviewCompletion>> {
        match self.preview_rx.try_recv() {
            Ok(value) => {
                self.preview_pending.set(false);
                Ok(Some(value))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(EngineError::DeviceLost),
        }
    }
    /// Diagnostic only. Must be used after draining in-flight work, away from live input.
    pub fn readback_for_validation(
        &self,
        snapshot: Snapshot<GpuTile>,
    ) -> std::result::Result<Vec<u8>, Box<dyn std::error::Error>> {
        if self.edit_pending.get() || self.preview_pending.get() {
            return Err("worker has pending GPU results".into());
        }
        let (send, receive) = mpsc::sync_channel(1);
        self.tx
            .as_ref()
            .ok_or("worker closed")?
            .try_send(Command::Readback(snapshot, send))
            .map_err(|_| "worker busy or closed")?;
        Ok(receive.recv_timeout(TIMEOUT)??)
    }
}
impl Drop for GpuWorker {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
