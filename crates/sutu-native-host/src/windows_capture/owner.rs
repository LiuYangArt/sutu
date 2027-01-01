//! The document owner handles capture epochs and converts copied samples before V3
//! admission. A queue overflow/cancel must fence both the adapter and host.
use super::{AdapterError, PointerAdapter, PointerBatch};
use crate::{CanvasGeometry, HostError, HostSession, Viewport};
use sutu_input::types::{InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::TileData;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PointerOwnerError {
    Adapter(AdapterError),
    Host(HostError),
    FenceRequired,
    WrongBackend,
    Geometry(crate::GeometryError),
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

    /// The WinTab backend has already copied/normalized packets into physical
    /// screen coordinates. It enters exactly the same HostSession and fence.
    pub fn accept_wintab<T: TileData>(
        &mut self,
        host: &mut HostSession<T>,
        epoch: u64,
        events: Vec<NativeTabletEventV3>,
        geometry: &mut CanvasGeometry,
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
        if events.iter().any(|e| e.source != InputSourceV3::WinTab) {
            self.block(host)?;
            return Err(PointerOwnerError::WrongBackend);
        }
        let n = events.len();
        for event in events {
            // The system context covers the desktop. Consume outside contacts
            // without ever allowing them to enter the document midway.
            let inside = geometry.contains_screen([event.x_px, event.y_px]);
            if let Err(error) = host
                .admit_input_scoped(self.generation, event, geometry.input_viewport(), inside)
                .map_err(PointerOwnerError::Host)
                .and_then(|_| apply_pan(host, geometry))
            {
                self.block(host)?;
                return Err(error);
            }
        }
        Ok(n)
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
        self.accept_pointer(host, epoch, batch, |host, generation, event| {
            host.admit_input(generation, event, viewport)
                .map(|_| ())
                .map_err(PointerOwnerError::Host)
        })
    }

    pub fn accept_canvas<T: TileData>(
        &mut self,
        host: &mut HostSession<T>,
        epoch: u64,
        batch: PointerBatch,
        geometry: &mut CanvasGeometry,
    ) -> Result<usize, PointerOwnerError> {
        self.accept_pointer(host, epoch, batch, |host, generation, event| {
            host.admit_input(generation, event, geometry.input_viewport())
                .map_err(PointerOwnerError::Host)?;
            apply_pan(host, geometry)
        })
    }

    fn accept_pointer<T: TileData>(
        &mut self,
        host: &mut HostSession<T>,
        epoch: u64,
        batch: PointerBatch,
        mut admit: impl FnMut(
            &mut HostSession<T>,
            u64,
            NativeTabletEventV3,
        ) -> Result<(), PointerOwnerError>,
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
            if let Err(error) = admit(host, self.generation, event) {
                self.block(host)?;
                return Err(error);
            }
            admitted += 1;
        }
        Ok(admitted)
    }
}

/// Apply every navigation sample before interpreting the next V3 sample. A
/// pan Up and a new paint Down can coexist in one WinTab batch.
fn apply_pan<T: TileData>(
    host: &mut HostSession<T>,
    geometry: &mut CanvasGeometry,
) -> Result<(), PointerOwnerError> {
    let delta = host.take_pan_delta();
    if delta == [0.; 2] {
        return Ok(());
    }
    *geometry = geometry
        .pan_screen(delta)
        .map_err(PointerOwnerError::Geometry)?;
    Ok(())
}
