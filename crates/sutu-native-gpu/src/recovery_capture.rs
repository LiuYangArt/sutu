//! Bounded asynchronous GPU staging. One cold tile copy can be in flight;
//! the worker advances only when the interactive command queue is empty.
//! Full capture (first checkpoint/export) and durable-relative sparse patch
//! share the same staging engine; a patch never clones an unchanged texture.
use crate::{
    document::{GpuTile, GpuTileIdentity},
    executor::{Executor, PendingReadback},
};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    time::{Duration, Instant},
};
use sutu_native_engine::{LayerManifest, LayerTileKey, Snapshot};
use sutu_native_storage::recovery::{
    RecoveryBudget, RecoveryDelta, RecoveryHead, RecoveryImage, RecoveryPatch, TileEncoding,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn head(root: &Snapshot<GpuTile>) -> RecoveryHead {
    RecoveryHead {
        document: root.document(),
        revision: root.revision(),
        size: root.size(),
        encoding: TileEncoding::GpuRgba16fPremultiplied,
        profile: root.profile(),
    }
}
pub struct RecoveryCaptureRequest {
    pub id: u64,
    pub root: Snapshot<GpuTile>,
    pub budget: RecoveryBudget,
}
pub struct RecoveryPatchCaptureRequest {
    pub id: u64,
    root: Snapshot<GpuTile>,
    budget: RecoveryBudget,
    base_revision: u64,
    changed: BTreeSet<LayerTileKey>,
    removed: BTreeSet<LayerTileKey>,
}
impl RecoveryPatchCaptureRequest {
    pub fn changed_count(&self) -> usize {
        self.changed.len()
    }
    pub fn removed_count(&self) -> usize {
        self.removed.len()
    }
}

/// Identity of one actually acknowledged root. Weak texture identity retains
/// no pixel allocation, and prevents address reuse while comparisons live.
pub struct RecoveryTileIndex {
    head: RecoveryHead,
    tiles: BTreeMap<LayerTileKey, GpuTileIdentity>,
}
impl RecoveryTileIndex {
    pub fn new(root: &Snapshot<GpuTile>) -> Self {
        Self {
            head: head(root),
            tiles: root
                .document_tiles()
                .map(|(key, tile)| (key, tile.identity()))
                .collect(),
        }
    }
    pub fn head(&self) -> RecoveryHead {
        self.head
    }
    pub(crate) fn matches_root(&self, root: &Snapshot<GpuTile>) -> bool {
        self.head == head(root)
            && self.tiles.len() == root.total_tile_count()
            && root
                .document_tiles()
                .all(|(key, tile)| self.tiles.get(&key) == Some(&tile.identity()))
    }
    pub fn patch_request(
        &self,
        id: u64,
        root: Snapshot<GpuTile>,
        budget: RecoveryBudget,
    ) -> Result<RecoveryPatchCaptureRequest> {
        let next = head(&root);
        if self.head.document != next.document
            || self.head.size != next.size
            || self.head.profile != next.profile
            || self.head.encoding != next.encoding
            || self.head.revision >= next.revision
        {
            return Err("Recovery patch does not follow the durable root".into());
        }
        budget.check(next, root.total_tile_count())?;
        let changed = root
            .document_tiles()
            .filter_map(|(key, tile)| {
                (self.tiles.get(&key) != Some(&tile.identity())).then_some(key)
            })
            .collect();
        let removed = self
            .tiles
            .keys()
            .filter(|key| root.layer_tile(**key).is_none())
            .copied()
            .collect();
        Ok(RecoveryPatchCaptureRequest {
            id,
            root,
            budget,
            base_revision: self.head.revision,
            changed,
            removed,
        })
    }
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
impl RecoveryPatchCaptureRequest {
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
pub struct RecoveryPatchCaptureCompletion {
    pub key: RecoveryCaptureKey,
    pub result: std::result::Result<RecoveryPatch, String>,
}
pub(crate) enum CaptureWork {
    Full(RecoveryCaptureRequest),
    Patch(RecoveryPatchCaptureRequest),
}
impl CaptureWork {
    pub(crate) fn key(&self) -> RecoveryCaptureKey {
        match self {
            Self::Full(v) => v.key(),
            Self::Patch(v) => v.key(),
        }
    }
}
pub(crate) enum CaptureProduct {
    Full(RecoveryImage),
    Patch(RecoveryPatch),
}
pub(crate) struct CaptureResult {
    pub key: RecoveryCaptureKey,
    pub result: std::result::Result<CaptureProduct, String>,
}
enum CaptureMode {
    Full,
    Patch {
        base_revision: u64,
        removed: BTreeSet<LayerTileKey>,
    },
}
pub(crate) struct CaptureTask {
    key: RecoveryCaptureKey,
    budget: RecoveryBudget,
    head: RecoveryHead,
    manifest: LayerManifest,
    expected_tiles: usize,
    mode: CaptureMode,
    remaining: VecDeque<(LayerTileKey, GpuTile)>,
    pending: Option<(LayerTileKey, GpuTile, PendingReadback, Instant)>,
    tiles: BTreeMap<LayerTileKey, Vec<u8>>,
}
impl CaptureTask {
    pub(crate) fn new(gpu: &Executor, request: RecoveryCaptureRequest) -> Result<Self> {
        Self::from_work(gpu, CaptureWork::Full(request))
    }
    pub(crate) fn from_work(gpu: &Executor, work: CaptureWork) -> Result<Self> {
        if gpu.is_lost() {
            return Err("GPU lost before capture".into());
        }
        let key = work.key();
        let (root, budget, mode, remaining) = match work {
            CaptureWork::Full(v) => {
                let keys = v
                    .root
                    .document_tiles()
                    .map(|(key, tile)| (key, tile.clone()))
                    .collect();
                (v.root, v.budget, CaptureMode::Full, keys)
            }
            CaptureWork::Patch(v) => {
                if v.base_revision >= v.root.revision()
                    || v.changed.iter().any(|key| v.removed.contains(key))
                    || v.removed.iter().any(|key| {
                        !key.coord.valid(v.root.size()) || v.root.layer_tile(*key).is_some()
                    })
                {
                    return Err("Invalid recovery patch identity/removed tile set".into());
                }
                let mut keys = VecDeque::new();
                for key in v.changed {
                    let tile = v
                        .root
                        .layer_tile(key)
                        .ok_or("Changed patch tile absent from immutable root")?;
                    keys.push_back((key, tile.clone()));
                }
                (
                    v.root,
                    v.budget,
                    CaptureMode::Patch {
                        base_revision: v.base_revision,
                        removed: v.removed,
                    },
                    keys,
                )
            }
        };
        let head = head(&root);
        let expected_tiles = root.total_tile_count();
        budget.check(head, expected_tiles)?;
        for (_, tile) in &remaining {
            gpu.owns(tile.tile())?;
        }
        // root is dropped here. Only the tiles still waiting for this specific
        // capture retain a GPU permit; metadata and Weak IDs are independent.
        Ok(Self {
            key,
            budget,
            head,
            manifest: root.manifest(),
            expected_tiles,
            mode,
            remaining,
            pending: None,
            tiles: BTreeMap::new(),
        })
    }
    pub(crate) fn key(&self) -> RecoveryCaptureKey {
        self.key
    }
    pub(crate) fn step(&mut self, gpu: &Executor) -> Result<Option<RecoveryImage>> {
        match self.step_product(gpu)? {
            None => Ok(None),
            Some(CaptureProduct::Full(image)) => Ok(Some(image)),
            Some(CaptureProduct::Patch(_)) => Err("Expected full recovery image".into()),
        }
    }
    pub(crate) fn step_product(&mut self, gpu: &Executor) -> Result<Option<CaptureProduct>> {
        if gpu.is_lost() {
            return Err("GPU lost during capture".into());
        }
        if (self.pending.is_some() || !self.remaining.is_empty()) && gpu.available_tiles() < 2 {
            return Err("recovery capture deferred: resident GPU budget low".into());
        }
        if let Some((coord, tile, pending, started)) = &self.pending {
            gpu.device.poll(wgpu::PollType::Poll)?;
            if let Some(bytes) = pending.try_bytes()? {
                gpu.owns(tile.tile())?;
                self.tiles.insert(*coord, bytes);
                self.pending.take();
            } else if started.elapsed() > Duration::from_secs(30) {
                return Err("cold staging map timed out".into());
            }
            return Ok(None);
        }
        if let Some((coord, tile)) = self.remaining.pop_front() {
            let pending = gpu.begin_tile_readback_cold(tile.tile())?;
            self.pending = Some((coord, tile, pending, Instant::now()));
            return Ok(None);
        }
        if gpu.is_lost() {
            return Err("GPU lost before recovery image handoff".into());
        }
        let tiles = std::mem::take(&mut self.tiles);
        match &self.mode {
            CaptureMode::Full => {
                let image = RecoveryImage {
                    head: self.head,
                    manifest: self.manifest.clone(),
                    tiles,
                };
                image.validate(self.budget)?;
                Ok(Some(CaptureProduct::Full(image)))
            }
            CaptureMode::Patch {
                base_revision,
                removed,
            } => {
                let mut changes: BTreeMap<_, _> = tiles
                    .into_iter()
                    .map(|(key, raw)| (key, Some(raw)))
                    .collect();
                changes.extend(removed.iter().map(|&key| (key, None)));
                Ok(Some(CaptureProduct::Patch(RecoveryPatch {
                    delta: RecoveryDelta {
                        base_revision: *base_revision,
                        head: self.head,
                        manifest: self.manifest.clone(),
                        changes,
                    },
                    expected_tiles: self.expected_tiles,
                })))
            }
        }
    }
}
