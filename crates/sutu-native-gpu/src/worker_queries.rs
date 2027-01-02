//! Owner-facing bounded cold queries. No caller waits on GPU readback.
use super::*;
impl GpuWorker {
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

    pub fn dispatch_alpha_bounds(&self, request: AlphaBoundsRequest) -> Result<()> {
        if self.alpha_bounds_pending.get() || self.edit_pending.get() {
            return Err(EngineError::Busy);
        }
        self.send(Command::AlphaBounds(request))?;
        self.alpha_bounds_pending.set(true);
        Ok(())
    }
    pub fn alpha_bounds_pending(&self) -> bool {
        self.alpha_bounds_pending.get()
    }
    pub fn poll_alpha_bounds(&self) -> Result<Option<AlphaBoundsCompletion>> {
        match self.alpha_bounds_rx.try_recv() {
            Ok(value) => {
                self.alpha_bounds_pending.set(false);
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
            || self.alpha_bounds_pending.get()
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
            || self.alpha_bounds_pending.get()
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
