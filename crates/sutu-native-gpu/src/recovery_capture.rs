//! Bounded asynchronous GPU staging. One cold tile copy can be in flight;
//! the GPU worker advances this only when the interactive command queue is empty.
use crate::{
    document::GpuTile,
    executor::{Executor, PendingReadback},
};
use std::{
    collections::{BTreeMap, VecDeque},
    time::{Duration, Instant},
};
use sutu_native_engine::{LayerTileKey, Snapshot};
use sutu_native_storage::recovery::{RecoveryBudget, RecoveryHead, RecoveryImage, TileEncoding};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub struct RecoveryCaptureRequest {
    pub id: u64,
    pub root: Snapshot<GpuTile>,
    pub budget: RecoveryBudget,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RecoveryCaptureKey {
    pub id: u64,
    pub document: u64,
    pub revision: u64,
}
impl RecoveryCaptureRequest {
    pub fn key(&self) -> RecoveryCaptureKey {
        RecoveryCaptureKey {
            id: self.id,
            document: self.root.document(),
            revision: self.root.revision(),
        }
    }
}
pub struct RecoveryCaptureCompletion {
    pub key: RecoveryCaptureKey,
    pub result: std::result::Result<RecoveryImage, String>,
}
pub(crate) struct CaptureTask {
    key: RecoveryCaptureKey,
    root: Snapshot<GpuTile>,
    budget: RecoveryBudget,
    head: RecoveryHead,
    remaining: VecDeque<LayerTileKey>,
    pending: Option<(LayerTileKey, PendingReadback, Instant)>,
    tiles: BTreeMap<LayerTileKey, Vec<u8>>,
}
impl CaptureTask {
    pub(crate) fn new(gpu: &Executor, request: RecoveryCaptureRequest) -> Result<Self> {
        if gpu.is_lost() {
            return Err("GPU lost before capture".into());
        }
        let key = request.key();
        let root = request.root;
        let head = RecoveryHead {
            document: root.document(),
            revision: root.revision(),
            size: root.size(),
            encoding: TileEncoding::GpuRgba16fPremultiplied,
            profile: root.profile(),
        };
        request.budget.check(head, root.total_tile_count())?;
        let mut remaining = VecDeque::new();
        for (coord, tile) in root.document_tiles() {
            gpu.owns(tile.tile())?;
            remaining.push_back(coord)
        }
        Ok(Self {
            key,
            root,
            budget: request.budget,
            head,
            remaining,
            pending: None,
            tiles: BTreeMap::new(),
        })
    }
    pub(crate) fn key(&self) -> RecoveryCaptureKey {
        self.key
    }
    pub(crate) fn step(&mut self, gpu: &Executor) -> Result<Option<RecoveryImage>> {
        if gpu.is_lost() {
            return Err("GPU lost during capture".into());
        }
        // Do not prolong old root lifetimes if the resident budget is under pressure.
        if self.root.total_tile_count() > 0 && gpu.available_tiles() < 2 {
            return Err("recovery capture deferred: resident GPU budget low".into());
        }
        if let Some((coord, pending, started)) = &self.pending {
            gpu.device.poll(wgpu::PollType::Poll)?;
            if let Some(bytes) = pending.try_bytes()? {
                gpu.owns(
                    self.root
                        .layer_tile(*coord)
                        .ok_or("recovery tile disappeared")?
                        .tile(),
                )?;
                self.tiles.insert(*coord, bytes);
                self.pending.take();
            } else if started.elapsed() > Duration::from_secs(30) {
                return Err("cold staging map timed out".into());
            }
            // At most one copy or collection per idle tick.
            return Ok(None);
        }
        if let Some(coord) = self.remaining.pop_front() {
            let tile = self
                .root
                .layer_tile(coord)
                .ok_or("recovery tile disappeared")?;
            self.pending = Some((
                coord,
                gpu.begin_tile_readback_cold(tile.tile())?,
                Instant::now(),
            ));
            return Ok(None);
        }
        let image = RecoveryImage {
            head: self.head,
            manifest: self.root.manifest(),
            tiles: std::mem::take(&mut self.tiles),
        };
        image.validate(self.budget)?;
        if gpu.is_lost() {
            return Err("GPU lost before recovery image handoff".into());
        }
        Ok(Some(image))
    }
}
