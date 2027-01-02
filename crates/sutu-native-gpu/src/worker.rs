#[cfg(feature = "recovery-runtime")]
use crate::recovery_capture::{
    CaptureProduct, CaptureResult, CaptureTask, CaptureWork, RecoveryCaptureCompletion,
    RecoveryCaptureRequest, RecoveryPatchCaptureCompletion, RecoveryPatchCaptureRequest,
};
use crate::{
    document::{cold_layer_rgba8, cold_rgba8, GpuTile},
    executor::Executor,
    pick::{PickCompletion, PickPipeline, PickRequest, PickTask},
    preview::PreviewFrame,
    residency::{ResidencyStats, ResidentBudget, DEFAULT_RESIDENT_TILES},
    surface::SurfaceOutput,
    worker_frame::{FrameRequest, GpuFrameCompletion},
};
use std::{
    cell::Cell,
    num::NonZeroIsize,
    sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use sutu_native_engine::{Candidate, EngineError, Job, PreviewKey, PreviewWork, Snapshot, Ticket};

const TIMEOUT: Duration = Duration::from_secs(30);
type Result<T> = std::result::Result<T, EngineError>;

#[path = "worker_support.rs"]
mod support;
use support::{settle_preview, StartupContent, StartupReady, StartupResult};
enum Command {
    Render(Job<GpuTile>),
    Preview(PreviewWork<GpuTile>),
    Frame(FrameRequest),
    Pick(PickRequest),
    #[cfg(feature = "recovery-runtime")]
    Capture(CaptureWork),
    // Deliberate cold validation path. No panel or live input calls this.
    MemoryBudget(SyncSender<std::result::Result<crate::LocalMemoryBudget, String>>),
    Readback(
        Snapshot<GpuTile>,
        bool,
        SyncSender<std::result::Result<Vec<u8>, String>>,
    ),
}

pub use support::{GpuCompletion, GpuPreviewCompletion};

/// One bounded worker owns the GPU device and queue. Input/document ownership
/// only sends immutable jobs and consumes completed candidates.
pub struct GpuWorker {
    tx: Option<SyncSender<Command>>,
    residency: Arc<ResidentBudget>,
    rx: Receiver<GpuCompletion>,
    preview_rx: Receiver<GpuPreviewCompletion>,
    frame_rx: Receiver<GpuFrameCompletion>,
    pick_rx: Receiver<PickCompletion>,
    pick_pending: Cell<bool>,
    last_pick_id: Cell<u64>,
    #[cfg(feature = "recovery-runtime")]
    capture_rx: Receiver<CaptureResult>,
    #[cfg(feature = "recovery-runtime")]
    capture_pending: Cell<bool>,
    #[cfg(feature = "recovery-runtime")]
    last_capture_id: Cell<u64>,
    ready: Option<Receiver<StartupResult>>,
    startup_root: Option<Snapshot<GpuTile>>,
    #[cfg(feature = "recovery-runtime")]
    startup_seed: Option<crate::RestoredRecoverySeed>,
    frame_epoch: Arc<AtomicU64>,
    frame_pending: Cell<bool>,
    last_frame_epoch: Cell<u64>,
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
        let worker = Self::spawn(
            None,
            StartupContent::Blank,
            (DEFAULT_RESIDENT_TILES, false),
            wakeup,
        )?;
        Self::wait_started(worker)
    }

    #[cfg(feature = "recovery-runtime")]
    pub fn start_restored_with_capacity(
        image: sutu_native_storage::recovery::RecoveryImage,
        new_document: u64,
        capacity: crate::RecoveryGpuCapacity,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let budget = capacity.recovery_budget();
        image.validate(budget)?;
        let worker = Self::spawn(
            None,
            StartupContent::Restore {
                image,
                new_document,
                budget,
                seed_baseline: false,
            },
            (capacity.resident_tiles(), false),
            || true,
        )?;
        Self::wait_started(worker)
    }

    fn wait_started(mut worker: Self) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let ready = worker
            .ready
            .take()
            .ok_or("missing worker init")?
            .recv_timeout(TIMEOUT)??;
        worker.apply_startup(ready);
        Ok(worker)
    }

    /// Starts without waiting for DXGI configuration. The owning window thread
    /// must continue pumping messages until readiness and during shutdown.
    /// # Safety
    /// The HWND must remain valid and owned until the worker has fully stopped.
    /// Call begin_shutdown then keep pumping until is_finished before destroying it.
    pub unsafe fn start_surface_async(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        interactive: bool,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::spawn(
            Some((hwnd, extent)),
            StartupContent::Blank,
            (DEFAULT_RESIDENT_TILES, interactive),
            wakeup,
        )
    }

    /// Start an empty surface with a bounded admitted profile. This reserves
    /// logical tile permits, not full-canvas texture memory.
    /// # Safety
    /// HWND lifetime and pumping contract is the same as start_surface_async.
    #[cfg(feature = "recovery-runtime")]
    pub unsafe fn start_surface_blank_with_capacity_async(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        interactive: bool,
        capacity: crate::RecoveryGpuCapacity,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::spawn(
            Some((hwnd, extent)),
            StartupContent::Blank,
            (capacity.resident_tiles(), interactive),
            wakeup,
        )
    }

    /// Start with an already validated exact CPU image; all GPU tile upload
    /// runs on the same new surface device, before any editable ready state.
    /// # Safety
    /// HWND lifetime and pumping contract is identical to start_surface_async.
    #[cfg(feature = "recovery-runtime")]
    pub unsafe fn start_surface_restore_async(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        interactive: bool,
        image: sutu_native_storage::recovery::RecoveryImage,
        new_document: u64,
        budget: sutu_native_storage::recovery::RecoveryBudget,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::spawn(
            Some((hwnd, extent)),
            StartupContent::Restore {
                image,
                new_document,
                budget,
                seed_baseline: false,
            },
            (DEFAULT_RESIDENT_TILES, interactive),
            wakeup,
        )
    }
    /// Explicit opt-in profile; keep the HWND alive and pumping as with
    /// start_surface_restore_async. No synchronous wait on its owner.
    /// # Safety
    /// The HWND must remain valid and owned until the worker stops.
    #[cfg(feature = "recovery-runtime")]
    pub unsafe fn start_surface_restore_with_capacity_async(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        interactive: bool,
        image: sutu_native_storage::recovery::RecoveryImage,
        new_document: u64,
        capacity: crate::RecoveryGpuCapacity,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        Self::spawn(
            Some((hwnd, extent)),
            StartupContent::Restore {
                image,
                new_document,
                budget: capacity.recovery_budget(),
                seed_baseline: true,
            },
            (capacity.resident_tiles(), interactive),
            wakeup,
        )
    }
    fn spawn(
        surface_window: Option<(NonZeroIsize, [u32; 2])>,
        startup: StartupContent,
        resident_profile: (usize, bool),
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        // Reserve one queued edit, preview, display and explicit pick; none consumes another slot.
        let (tx, jobs) = mpsc::sync_channel(if cfg!(feature = "recovery-runtime") {
            5
        } else {
            4
        });
        #[cfg(feature = "recovery-runtime")]
        let (capture_results, capture_rx) = mpsc::sync_channel(1);
        let (frame_results, frame_rx) = mpsc::sync_channel(1);
        let (pick_results, pick_rx) = mpsc::sync_channel(1);
        let frame_epoch = Arc::new(AtomicU64::new(0));
        let latest = frame_epoch.clone();
        let (preview_results, preview_rx) = mpsc::sync_channel(1);
        let (results, rx) = mpsc::sync_channel(1);
        let (init, ready) = mpsc::sync_channel(1);
        let residency =
            ResidentBudget::for_worker(resident_profile).ok_or("invalid residency budget")?;
        let worker_residency = residency.clone();
        let handle = thread::Builder::new()
            .name("sutu-gpu-worker".into())
            .spawn(move || {
                let asynchronous = surface_window.is_some();
                let connected = if let Some((hwnd, extent)) = surface_window {
                    // SAFETY: start_surface_async requires owner keep HWND alive.
                    unsafe { SurfaceOutput::connect(hwnd, extent, worker_residency.clone()) }
                        .map(|(gpu, surface)| (gpu, Some(surface)))
                } else {
                    Executor::with_residency(worker_residency).map(|gpu| (gpu, None))
                };
                let (gpu, mut surface) = match connected {
                    Ok(pair) => pair,
                    Err(error) => {
                        let _ = init.send(Err(error.to_string()));
                        if asynchronous {
                            let _ = wakeup();
                        }
                        return;
                    }
                };
                let startup_result: StartupResult = match startup {
                    StartupContent::Blank => Ok(StartupReady {
                        root: None,
                        #[cfg(feature = "recovery-runtime")]
                        seed: None,
                    }),
                    #[cfg(feature = "recovery-runtime")]
                    StartupContent::Restore {
                        image,
                        new_document,
                        budget,
                        seed_baseline,
                    } => crate::recovery::restore(&gpu, &image, new_document, budget)
                        .and_then(|root| {
                            let seed = if seed_baseline {
                                Some(crate::RestoredRecoverySeed::from_uploaded(image, &root)?)
                            } else {
                                None
                            };
                            Ok(StartupReady {
                                root: Some(root),
                                seed,
                            })
                        })
                        .map_err(|e| e.to_string()),
                };
                let ready_ok = startup_result.is_ok();
                if init.send(startup_result).is_err() || (asynchronous && !wakeup()) || !ready_ok {
                    return;
                }
                #[cfg(feature = "recovery-runtime")]
                let mut capture: Option<CaptureTask> = None;
                let mut pick: Option<(u64, PickTask)> = None;
                let mut pick_pipeline: Option<PickPipeline> = None;
                let mut preview_fence = None;
                let mut round_cache = None;
                loop {
                    if let Some((id, task)) = pick.as_mut() {
                        let completed = match task.poll(&gpu) {
                            Ok(None) => None,
                            Ok(Some(result)) => Some(Ok(result)),
                            Err(error) => Some(Err(error.to_string())),
                        };
                        if let Some(result) = completed {
                            let id = *id;
                            pick.take();
                            if pick_results
                                .try_send(PickCompletion { id, result })
                                .is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                    }
                    #[cfg(feature = "recovery-runtime")]
                    let idle_work = pick.is_some() || capture.is_some();
                    #[cfg(not(feature = "recovery-runtime"))]
                    let idle_work = pick.is_some();
                    let command = if idle_work {
                        match jobs.recv_timeout(Duration::from_millis(2)) {
                            Ok(command) => command,
                            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                                #[cfg(feature = "recovery-runtime")]
                                if let Some(task) = capture.as_mut() {
                                    let completed = match task.step_product(&gpu) {
                                        Ok(None) => None,
                                        Ok(Some(image)) => Some(Ok(image)),
                                        Err(error) => Some(Err(error.to_string())),
                                    };
                                    if let Some(result) = completed {
                                        let key = task.key();
                                        capture.take();
                                        if capture_results
                                            .try_send(CaptureResult { key, result })
                                            .is_err()
                                            || !wakeup()
                                        {
                                            break;
                                        }
                                    }
                                }
                                continue;
                            }
                        }
                    } else {
                        match jobs.recv() {
                            Ok(command) => command,
                            Err(_) => break,
                        }
                    };
                    if !matches!(command, Command::Frame(_))
                        && !settle_preview(&gpu, &mut preview_fence)
                    {
                        break;
                    }
                    match command {
                        Command::Render(job) => {
                            let ticket = job.ticket();
                            let result = crate::runtime_timing::timed("edit", || {
                                support::execute_render(&gpu, &job, &mut round_cache)
                            });
                            // A dead or stalled consumer must not silently lose a completion.
                            if results.try_send(GpuCompletion { ticket, result }).is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                        Command::Preview(work) => {
                            let key = work.key();
                            let result = support::submit_preview(
                                &gpu,
                                &work,
                                surface.is_some(),
                                &mut preview_fence,
                                &mut round_cache,
                            );
                            if preview_results
                                .try_send(GpuPreviewCompletion { key, result })
                                .is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                        Command::Frame(request) => {
                            let epoch = request.epoch;
                            let result = support::submit_frame(
                                &gpu,
                                surface.as_mut(),
                                &latest,
                                &request,
                                &mut round_cache,
                            );
                            if frame_results
                                .try_send(GpuFrameCompletion { epoch, result })
                                .is_err()
                                || !wakeup()
                            {
                                break;
                            }
                        }
                        #[cfg(feature = "recovery-runtime")]
                        Command::Capture(request) => {
                            let key = request.key();
                            if capture.is_some() {
                                break;
                            }
                            match CaptureTask::from_work(&gpu, request) {
                                Ok(task) => capture = Some(task),
                                Err(error) => {
                                    if capture_results
                                        .try_send(CaptureResult {
                                            key,
                                            result: Err(error.to_string()),
                                        })
                                        .is_err()
                                        || !wakeup()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                        Command::Pick(request) => {
                            if pick.is_some() {
                                break;
                            }
                            let id = request.id;
                            let result = (|| {
                                if pick_pipeline.is_none() {
                                    pick_pipeline = Some(PickPipeline::new(&gpu)?);
                                }
                                pick_pipeline
                                    .as_ref()
                                    .expect("pick pipeline initialized")
                                    .start(&gpu, &request.root, request.point, request.sample_size)
                            })();
                            match result {
                                Ok(task) => pick = Some((id, task)),
                                Err(error) => {
                                    if pick_results
                                        .try_send(PickCompletion {
                                            id,
                                            result: Err(error.to_string()),
                                        })
                                        .is_err()
                                        || !wakeup()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                        Command::MemoryBudget(reply) => {
                            let _ =
                                reply.send(gpu.local_memory_budget().map_err(|e| e.to_string()));
                        }
                        Command::Readback(snapshot, layer_only, reply) => {
                            let result = if layer_only {
                                cold_layer_rgba8(&gpu, &snapshot)
                            } else {
                                cold_rgba8(&gpu, &snapshot)
                            };
                            let _ = reply.send(result.map_err(|e| e.to_string()));
                        }
                    }
                }
                let _ = settle_preview(&gpu, &mut preview_fence);
            })?;

        Ok(Self {
            tx: Some(tx),
            residency,
            rx,
            preview_rx,
            frame_rx,
            pick_rx,
            pick_pending: Cell::new(false),
            last_pick_id: Cell::new(0),
            #[cfg(feature = "recovery-runtime")]
            capture_rx,
            #[cfg(feature = "recovery-runtime")]
            capture_pending: Cell::new(false),
            #[cfg(feature = "recovery-runtime")]
            last_capture_id: Cell::new(0),
            ready: Some(ready),
            startup_root: None,
            #[cfg(feature = "recovery-runtime")]
            startup_seed: None,
            frame_epoch,
            frame_pending: Cell::new(false),
            last_frame_epoch: Cell::new(0),
            edit_pending: Cell::new(false),
            preview_pending: Cell::new(false),
            handle: Some(handle),
        })
    }

    /// Logical unique texture count, not a driver-reported memory measurement.
    pub fn residency_stats(&self) -> ResidencyStats {
        self.residency.stats()
    }
    pub fn poll_ready(&mut self) -> std::result::Result<Option<()>, String> {
        let Some(ready) = self.ready.as_ref() else {
            return Ok(None);
        };
        match ready.try_recv() {
            Ok(result) => {
                self.ready.take();
                self.apply_startup(result?);
                Ok(Some(()))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err("GPU startup disconnected".into()),
        }
    }
    fn apply_startup(&mut self, ready: StartupReady) {
        self.startup_root = ready.root;
        #[cfg(feature = "recovery-runtime")]
        {
            self.startup_seed = ready.seed;
        }
    }
    #[cfg(feature = "recovery-runtime")]
    pub fn take_startup_seed(&mut self) -> Option<crate::RestoredRecoverySeed> {
        self.startup_seed.take()
    }
    /// Transfer the freshly uploaded immutable root to the document owner.
    /// Blank startup returns None; an expected import must not fall back.
    pub fn take_startup_root(&mut self) -> Option<Snapshot<GpuTile>> {
        self.startup_root.take()
    }
    /// Owner invalidates queued (not already submitted) earlier frames before
    /// replacing the display request, independent of the worker queue.
    pub fn reserve_frame_epoch(&self) -> Result<u64> {
        let next = self
            .frame_epoch
            .load(Ordering::Acquire)
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        self.frame_epoch.store(next, Ordering::Release);
        Ok(next)
    }
    pub fn dispatch_frame(&self, request: FrameRequest) -> Result<()> {
        if self.frame_pending.get() {
            return Err(EngineError::Busy);
        }
        if request.epoch <= self.last_frame_epoch.get()
            || request.epoch > self.frame_epoch.load(Ordering::Acquire)
        {
            return Err(EngineError::RevisionConflict);
        }
        let epoch = request.epoch;
        self.send(Command::Frame(request))?;
        self.last_frame_epoch.set(epoch);
        self.frame_pending.set(true);
        Ok(())
    }
    pub fn poll_frame(&self) -> Result<Option<GpuFrameCompletion>> {
        match self.frame_rx.try_recv() {
            Ok(value) => {
                self.frame_pending.set(false);
                Ok(Some(value))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(EngineError::DeviceLost),
        }
    }
    /// One bounded explicit sample. No ordinary raster command invokes this.
    pub fn dispatch_pick(&self, request: PickRequest) -> Result<()> {
        if self.pick_pending.get() || self.edit_pending.get() {
            return Err(EngineError::Busy);
        }
        if request.id <= self.last_pick_id.get() {
            return Err(EngineError::RevisionConflict);
        }
        let id = request.id;
        self.send(Command::Pick(request))?;
        self.last_pick_id.set(id);
        self.pick_pending.set(true);
        Ok(())
    }
    pub fn pick_pending(&self) -> bool {
        self.pick_pending.get()
    }
    pub fn poll_pick(&self) -> Result<Option<PickCompletion>> {
        match self.pick_rx.try_recv() {
            Ok(value) => {
                self.pick_pending.set(false);
                Ok(Some(value))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(EngineError::DeviceLost),
        }
    }
    /// The document owner arbitrates the one cold capture slot. IDs are
    /// globally monotonic across recovery and explicit compatibility exports.
    #[cfg(feature = "recovery-runtime")]
    pub fn capture_pending(&self) -> bool {
        self.capture_pending.get()
    }
    #[cfg(feature = "recovery-runtime")]
    pub fn next_capture_id(&self) -> Result<u64> {
        self.last_capture_id
            .get()
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)
    }
    /// Request a snapshot only. Copies/maps advance on worker idle ticks, never
    /// wait on the window owner or consume an interactive job slot.
    #[cfg(feature = "recovery-runtime")]
    pub fn dispatch_capture(&self, request: RecoveryCaptureRequest) -> Result<()> {
        self.dispatch_capture_work(CaptureWork::Full(request))
    }
    #[cfg(feature = "recovery-runtime")]
    pub fn dispatch_patch_capture(&self, request: RecoveryPatchCaptureRequest) -> Result<()> {
        self.dispatch_capture_work(CaptureWork::Patch(request))
    }
    #[cfg(feature = "recovery-runtime")]
    fn dispatch_capture_work(&self, request: CaptureWork) -> Result<()> {
        let id = request.key().id;
        if self.capture_pending.get() {
            return Err(EngineError::Busy);
        }
        if id <= self.last_capture_id.get() {
            return Err(EngineError::RevisionConflict);
        }

        self.send(Command::Capture(request))?;
        self.last_capture_id.set(id);
        self.capture_pending.set(true);
        Ok(())
    }
    #[cfg(feature = "recovery-runtime")]
    pub fn poll_capture(&self) -> Result<Option<RecoveryCaptureCompletion>> {
        Ok(self
            .poll_capture_work()?
            .map(|value| RecoveryCaptureCompletion {
                key: value.key,
                result: value.result.and_then(|product| match product {
                    CaptureProduct::Full(image) => Ok(image),
                    CaptureProduct::Patch(_) => Err("Expected full capture, got patch".into()),
                }),
            }))
    }
    #[cfg(feature = "recovery-runtime")]
    pub fn poll_patch_capture(&self) -> Result<Option<RecoveryPatchCaptureCompletion>> {
        Ok(self
            .poll_capture_work()?
            .map(|value| RecoveryPatchCaptureCompletion {
                key: value.key,
                result: value.result.and_then(|product| match product {
                    CaptureProduct::Patch(patch) => Ok(patch),
                    CaptureProduct::Full(_) => Err("Expected patch capture, got full".into()),
                }),
            }))
    }
    #[cfg(feature = "recovery-runtime")]
    fn poll_capture_work(&self) -> Result<Option<CaptureResult>> {
        match self.capture_rx.try_recv() {
            Ok(value) => {
                self.capture_pending.set(false);
                Ok(Some(value))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(EngineError::DeviceLost),
        }
    }

    pub fn begin_shutdown(&mut self) {
        let _ = self.reserve_frame_epoch();
        self.tx.take();
    }
    pub fn is_finished(&self) -> bool {
        self.handle.as_ref().is_none_or(JoinHandle::is_finished)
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
    /// Explicit diagnostic only. No per-pen or frame sampling and no GPU readback.
    pub fn memory_budget_for_validation(
        &self,
    ) -> std::result::Result<crate::LocalMemoryBudget, Box<dyn std::error::Error>> {
        if self.edit_pending.get()
            || self.preview_pending.get()
            || self.frame_pending.get()
            || self.pick_pending.get()
        {
            return Err("worker has pending GPU results".into());
        }
        #[cfg(feature = "recovery-runtime")]
        if self.capture_pending.get() {
            return Err("worker has pending recovery capture".into());
        }
        let (send, receive) = mpsc::sync_channel(1);
        self.tx
            .as_ref()
            .ok_or("worker closed")?
            .try_send(Command::MemoryBudget(send))
            .map_err(|_| "worker busy or closed")?;
        Ok(receive.recv_timeout(TIMEOUT)??)
    }
    /// Diagnostic only. Must be used after draining in-flight work, away from live input.
    pub fn readback_for_validation(
        &self,
        snapshot: Snapshot<GpuTile>,
    ) -> std::result::Result<Vec<u8>, Box<dyn std::error::Error>> {
        self.readback_impl(snapshot, false)
    }
    /// Explicit targeted-layer diagnostic, never a whole-document file save.
    pub fn readback_layer_for_validation(
        &self,
        snapshot: Snapshot<GpuTile>,
    ) -> std::result::Result<Vec<u8>, Box<dyn std::error::Error>> {
        self.readback_impl(snapshot, true)
    }
    fn readback_impl(
        &self,
        snapshot: Snapshot<GpuTile>,
        layer_only: bool,
    ) -> std::result::Result<Vec<u8>, Box<dyn std::error::Error>> {
        if self.edit_pending.get()
            || self.preview_pending.get()
            || self.frame_pending.get()
            || self.pick_pending.get()
        {
            return Err("worker has pending GPU results".into());
        }
        #[cfg(feature = "recovery-runtime")]
        if self.capture_pending.get() {
            return Err("worker has pending recovery capture".into());
        }
        let (send, receive) = mpsc::sync_channel(1);
        self.tx
            .as_ref()
            .ok_or("worker closed")?
            .try_send(Command::Readback(snapshot, layer_only, send))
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
