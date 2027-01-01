//! The document owner handles capture epochs and converts copied samples before V3
//! admission. A queue overflow/cancel must fence both the adapter and host.
use super::{AdapterError, PointerAdapter, PointerBatch};
use crate::{HostError, HostSession, Viewport};
use sutu_native_engine::TileData;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PointerOwnerError {
    Adapter(AdapterError),
    Host(HostError),
    FenceRequired,
}
impl std::fmt::Display for PointerOwnerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for PointerOwnerError {}

#[derive(Default)]
pub struct PointerOwner {
    adapter: PointerAdapter,
    epoch: u64,
    generation: u64,
    blocked: bool,
}
impl PointerOwner {
    pub fn new(generation: u64) -> Self {
        Self {
            generation,
            ..Default::default()
        }
    }

    /// The window producer advances epoch on capture/viewport/overflow faults.
    /// A late batch from an older epoch cannot be interpreted as a new Down.
    pub fn fence_to<T: TileData>(
        &mut self,
        host: &mut HostSession<T>,
        epoch: u64,
    ) -> Result<(), PointerOwnerError> {
        if epoch <= self.epoch {
            return Ok(());
        }
        self.epoch = epoch;
        self.adapter.fence();
        self.generation = host.fence().map_err(PointerOwnerError::Host)?;
        self.blocked = false;
        Ok(())
    }

    fn block<T: TileData>(&mut self, host: &mut HostSession<T>) -> Result<(), PointerOwnerError> {
        self.blocked = true;
        self.adapter.fence();
        self.generation = host.fence().map_err(PointerOwnerError::Host)?;
        Ok(())
    }

    /// Called only by the document owner. Raw capture never touches HostSession,
    /// and no event in a malformed OS history batch is admitted.
    pub fn accept<T: TileData>(
        &mut self,
        host: &mut HostSession<T>,
        epoch: u64,
        batch: PointerBatch,
        viewport: Viewport,
    ) -> Result<usize, PointerOwnerError> {
        if epoch < self.epoch {
            return Ok(0);
        }
        if epoch > self.epoch {
            self.fence_to(host, epoch)?;
        }
        if host.generation() != self.generation || self.blocked {
            self.blocked = true;
            return Err(PointerOwnerError::FenceRequired);
        }
        let events = match self.adapter.accept(batch) {
            Ok(events) => events,
            Err(error) => {
                self.block(host)?;
                return Err(PointerOwnerError::Adapter(error));
            }
        };
        let mut admitted = 0;
        for event in events {
            if let Err(error) = host.admit_input(self.generation, event, viewport) {
                self.block(host)?;
                return Err(PointerOwnerError::Host(error));
            }
            admitted += 1;
        }
        Ok(admitted)
    }
}
