//! Low-frequency, same-adapter DXGI pressure samples for opt-in large
//! executors. No operating system query runs in the interactive worker.
use crate::{residency::ResidentBudget, LocalMemoryBudget};
use std::{
    sync::{mpsc, Arc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub(crate) struct BudgetMonitor {
    stop: mpsc::Sender<()>,
    handle: Option<JoinHandle<()>>,
}
impl BudgetMonitor {
    pub(crate) fn start(adapter: &wgpu::Adapter, residency: Arc<ResidentBudget>) -> Result<Self> {
        let first = LocalMemoryBudget::read(adapter)?;
        if !first.admits_capacity(residency.stats().capacity_tiles) {
            return Err("DXGI budget cannot admit capacity after pipeline initialization".into());
        }
        residency.note_driver_sample(
            residency.allocation_serial(),
            Some(first.additional_tiles()),
            0,
        );
        let (stop, stop_rx) = mpsc::channel();
        let adapter = adapter.clone();
        let handle = thread::Builder::new()
            .name("sutu-dxgi-budget".into())
            .spawn(move || {
                while matches!(
                    stop_rx.recv_timeout(Duration::from_millis(250)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    // Take the logical serial before the OS query. Allocations
                    // concurrent with the query conservatively consume allowance.
                    let serial = residency.allocation_serial();
                    let start = Instant::now();
                    let allowance = LocalMemoryBudget::read(&adapter)
                        .ok()
                        .map(|s| s.additional_tiles());
                    residency.note_driver_sample(
                        serial,
                        allowance,
                        start.elapsed().as_micros().min(usize::MAX as u128) as usize,
                    );
                }
            })?;
        Ok(Self {
            stop,
            handle: Some(handle),
        })
    }
}
impl Drop for BudgetMonitor {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
