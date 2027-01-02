//! The SQLite writer is owned by a separate cold-storage thread. The GPU and
//! window owner never run database transactions or wait on this command queue.
use super::{
    RecoveryBudget, RecoveryDelta, RecoveryError, RecoveryHead, RecoveryImage, RecoveryPatch,
    RecoveryWriter,
};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    collections::BTreeMap,
    path::PathBuf,
    sync::mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError},
    thread::{self, JoinHandle},
};
use sutu_native_engine::LayerTileKey;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DispatchError {
    Busy,
    Closed,
    StaleId,
}
impl std::fmt::Display for DispatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for DispatchError {}
pub struct RecoveryStoreReceipt {
    pub id: u64,
    pub requested: RecoveryHead,
    pub result: Result<RecoveryHead, String>,
}
pub enum RecoveryStoreEvent {
    Ready(Result<Option<RecoveryHead>, String>),
    Receipt(RecoveryStoreReceipt),
}
enum Payload {
    Image(RecoveryImage),
    Patch(RecoveryPatch),
}
impl Payload {
    fn head(&self) -> RecoveryHead {
        match self {
            Self::Image(image) => image.head,
            Self::Patch(patch) => patch.delta.head,
        }
    }
}
struct Request {
    id: u64,
    payload: Payload,
}
pub struct RecoveryStoreWorker {
    tx: Option<SyncSender<Request>>,
    rx: Receiver<RecoveryStoreEvent>,
    ready: Cell<bool>,
    pending: Cell<bool>,
    last_id: Cell<u64>,
    handle: Option<JoinHandle<()>>,
}
impl RecoveryStoreWorker {
    pub fn create(
        path: PathBuf,
        budget: RecoveryBudget,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::io::Result<Self> {
        Self::spawn(path, budget, false, wakeup)
    }
    pub fn open(
        path: PathBuf,
        budget: RecoveryBudget,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::io::Result<Self> {
        Self::spawn(path, budget, true, wakeup)
    }
    fn spawn(
        path: PathBuf,
        budget: RecoveryBudget,
        existing: bool,
        wakeup: impl Fn() -> bool + Send + 'static,
    ) -> std::io::Result<Self> {
        let (tx, requests) = mpsc::sync_channel::<Request>(1);
        let (results, rx) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("sutu-recovery-store".into())
            .spawn(move || {
                let init = (|| {
                    let mut writer = if existing {
                        RecoveryWriter::open(&path, budget)?
                    } else {
                        RecoveryWriter::create(&path, budget)?
                    };
                    let previous = writer.load()?.map(|image| DurableIndex::new(&image));
                    Ok::<_, RecoveryError>((writer, previous))
                })();
                let (mut writer, mut previous) = match init {
                    Ok(pair) => {
                        if results
                            .try_send(RecoveryStoreEvent::Ready(Ok(pair
                                .1
                                .as_ref()
                                .map(|i| i.head))))
                            .is_err()
                            || !wakeup()
                        {
                            return;
                        }
                        pair
                    }
                    Err(error) => {
                        let _ = results.try_send(RecoveryStoreEvent::Ready(Err(error.to_string())));
                        let _ = wakeup();
                        return;
                    }
                };
                while let Ok(request) = requests.recv() {
                    let id = request.id;
                    let requested = request.payload.head();
                    let stored = match request.payload {
                        Payload::Image(image) => {
                            store(&mut writer, previous.as_ref(), image, budget)
                        }
                        Payload::Patch(patch) => store_patch(&mut writer, previous.as_ref(), patch),
                    };
                    let result = match stored {
                        Ok(index) => {
                            let head = index.head;
                            previous = Some(index);
                            Ok(head)
                        }
                        Err(error) => Err(error.to_string()),
                    };
                    if results
                        .try_send(RecoveryStoreEvent::Receipt(RecoveryStoreReceipt {
                            id,
                            requested,
                            result,
                        }))
                        .is_err()
                        || !wakeup()
                    {
                        break;
                    }
                }
            })?;
        Ok(Self {
            tx: Some(tx),
            rx,
            ready: Cell::new(false),
            pending: Cell::new(false),
            last_id: Cell::new(0),
            handle: Some(handle),
        })
    }
    pub fn dispatch(&self, id: u64, image: RecoveryImage) -> Result<(), DispatchError> {
        self.dispatch_payload(id, Payload::Image(image))
    }
    pub fn dispatch_patch(&self, id: u64, patch: RecoveryPatch) -> Result<(), DispatchError> {
        self.dispatch_payload(id, Payload::Patch(patch))
    }
    fn dispatch_payload(&self, id: u64, payload: Payload) -> Result<(), DispatchError> {
        if !self.ready.get() || self.pending.get() {
            return Err(DispatchError::Busy);
        }
        if id <= self.last_id.get() {
            return Err(DispatchError::StaleId);
        }
        self.tx
            .as_ref()
            .ok_or(DispatchError::Closed)?
            .try_send(Request { id, payload })
            .map_err(|e| match e {
                TrySendError::Full(_) => DispatchError::Busy,
                TrySendError::Disconnected(_) => DispatchError::Closed,
            })?;
        self.pending.set(true);
        self.last_id.set(id);
        Ok(())
    }
    pub fn poll(&self) -> Result<Option<RecoveryStoreEvent>, DispatchError> {
        match self.rx.try_recv() {
            Ok(event) => {
                match &event {
                    RecoveryStoreEvent::Ready(result) => self.ready.set(result.is_ok()),
                    RecoveryStoreEvent::Receipt(_) => self.pending.set(false),
                }
                Ok(Some(event))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(DispatchError::Closed),
        }
    }
    pub fn begin_shutdown(&mut self) {
        self.tx.take();
    }
    pub fn is_finished(&self) -> bool {
        self.handle.as_ref().is_none_or(JoinHandle::is_finished)
    }
}
impl Drop for RecoveryStoreWorker {
    fn drop(&mut self) {
        self.begin_shutdown();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}
/// Previous durable data remains in SQLite. A tiny digest index is enough to
/// select changed tiles; move incoming bytes into the delta without cloning them.
struct DurableIndex {
    head: RecoveryHead,
    digests: BTreeMap<LayerTileKey, [u8; 32]>,
}
impl DurableIndex {
    fn new(image: &RecoveryImage) -> Self {
        Self {
            head: image.head,
            digests: image
                .tiles
                .iter()
                .map(|(&coord, raw)| (coord, Sha256::digest(raw).into()))
                .collect(),
        }
    }
}
fn store(
    writer: &mut RecoveryWriter,
    previous: Option<&DurableIndex>,
    next: RecoveryImage,
    budget: RecoveryBudget,
) -> super::RecoveryResult<DurableIndex> {
    next.validate(budget)?;
    let next_index = DurableIndex::new(&next);
    if let Some(previous) = previous {
        if previous.head.same_document(next.head)
            && previous.head.revision.checked_add(1) == Some(next.head.revision)
        {
            let mut changes = BTreeMap::new();
            for (coord, raw) in next.tiles {
                if previous.digests.get(&coord) != next_index.digests.get(&coord) {
                    changes.insert(coord, Some(raw));
                }
            }
            for &coord in previous.digests.keys() {
                if !next_index.digests.contains_key(&coord) {
                    changes.insert(coord, None);
                }
            }
            writer.append(&RecoveryDelta {
                base_revision: previous.head.revision,
                head: next_index.head,
                manifest: next.manifest,
                changes,
            })?;
            return Ok(next_index);
        }
    }
    writer.checkpoint(previous.map(|index| index.head.revision), &next)?;
    Ok(next_index)
}
/// A patch is valid only against the store's own acknowledged durable index.
/// Retain digests, never another full CPU pixel cache.
fn store_patch(
    writer: &mut RecoveryWriter,
    previous: Option<&DurableIndex>,
    patch: RecoveryPatch,
) -> super::RecoveryResult<DurableIndex> {
    let previous = previous.ok_or(RecoveryError::Conflict)?;
    let delta = &patch.delta;
    if previous.head.revision != delta.base_revision
        || !previous.head.same_document(delta.head)
        || delta.head.revision <= delta.base_revision
    {
        return Err(RecoveryError::Conflict);
    }
    let mut digests = previous.digests.clone();
    for (&key, raw) in &delta.changes {
        match raw {
            Some(raw) => {
                digests.insert(key, Sha256::digest(raw).into());
            }
            None => {
                if digests.remove(&key).is_none() {
                    return Err(RecoveryError::Conflict);
                }
            }
        }
    }
    if digests.len() != patch.expected_tiles
        || digests
            .keys()
            .any(|key| !delta.manifest.contains(key.layer))
    {
        return Err(RecoveryError::Conflict);
    }
    writer.apply_patch(&patch)?;
    Ok(DurableIndex {
        head: delta.head,
        digests,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::recovery::TileEncoding;

    use std::{
        collections::BTreeMap,
        fs,
        sync::mpsc,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };
    use sutu_native_engine::{CanvasSize, LayerManifest, TileCoord};
    fn image(revision: u64, byte: u8) -> RecoveryImage {
        let head = RecoveryHead {
            document: 9,
            revision,
            size: CanvasSize::new(256, 256).unwrap(),
            encoding: TileEncoding::GpuRgba16fPremultiplied,
            profile: sutu_native_engine::DocumentProfile::native(),
        };
        let mut tile = vec![0; head.encoding.tile_bytes()];
        tile[..8].fill(byte);
        RecoveryImage {
            head,
            manifest: LayerManifest::plain(),
            tiles: BTreeMap::from([(LayerTileKey::base(TileCoord(0, 0)), tile)]),
        }
    }
    #[test]
    fn receipts_only_confirm_exact_durable_requested_revision() {
        let dir = std::env::temp_dir().join(format!(
            "sutu-store-worker-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("recover.sqlite");
        let (send, wake) = mpsc::sync_channel(8);
        let mut worker =
            RecoveryStoreWorker::create(path.clone(), RecoveryBudget::default(), move || {
                send.try_send(()).is_ok()
            })
            .unwrap();
        assert!(matches!(
            worker.dispatch(1, image(1, 1)),
            Err(DispatchError::Busy)
        ));
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(matches!(
            worker.poll().unwrap(),
            Some(RecoveryStoreEvent::Ready(Ok(None)))
        ));
        let expected = image(4, 0x38);
        worker.dispatch(1, expected.clone()).unwrap();
        assert_eq!(worker.dispatch(2, image(5, 0x3c)), Err(DispatchError::Busy));
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(r)) = worker.poll().unwrap() else {
            panic!("missing receipt")
        };
        assert_eq!(r.id, 1);
        assert_eq!(r.result.unwrap(), expected.head);
        assert_eq!(
            worker.dispatch(1, image(5, 0x3c)),
            Err(DispatchError::StaleId)
        );
        worker.dispatch(2, image(3, 0x3c)).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(r)) = worker.poll().unwrap() else {
            panic!("missing stale receipt")
        };
        assert_eq!(r.requested.revision, 3);
        assert!(r.result.is_err());
        let latest = image(6, 0x34); // gap allowed only as independent complete checkpoint
        worker.dispatch(3, latest.clone()).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(r)) = worker.poll().unwrap() else {
            panic!("missing checkpoint receipt")
        };
        assert_eq!(r.result.unwrap(), latest.head);
        // The digest-index path must keep independent same-coordinate tiles
        // and also publish a metadata-only revision without rewriting pixels.
        let mut layered = latest.clone();
        layered.head.revision = 7;
        let top = sutu_native_engine::LayerId::from_raw(2).unwrap();
        layered.manifest.next_layer = 3;
        layered.manifest.layers.push(sutu_native_engine::LayerInfo {
            blend: sutu_native_engine::LayerBlend::Normal,
            id: top,
            name: "Top".into(),
            opacity: 90,
            visible: true,
            locked: false,
        });
        layered.manifest.active = top;
        layered.tiles.insert(
            LayerTileKey {
                layer: top,
                coord: TileCoord(0, 0),
            },
            vec![42; layered.head.encoding.tile_bytes()],
        );
        worker.dispatch(4, layered.clone()).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(r)) = worker.poll().unwrap() else {
            panic!("missing layered receipt")
        };
        assert_eq!(r.result.unwrap(), layered.head);
        layered.head.revision = 8;
        layered.manifest.layers[1].visible = false;
        worker.dispatch(5, layered.clone()).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(r)) = worker.poll().unwrap() else {
            panic!("missing metadata receipt")
        };
        assert_eq!(r.result.unwrap(), layered.head);
        // Coalesced patch sends only the new bytes, retains both existing
        // digests until the exact durable head is acknowledged.
        let mut latest = layered.clone();
        latest.head.revision = 11;
        latest.manifest.layers[0].opacity = 177;
        let patch = RecoveryPatch {
            delta: RecoveryDelta {
                base_revision: 8,
                head: latest.head,
                manifest: latest.manifest.clone(),
                changes: BTreeMap::new(),
            },
            expected_tiles: latest.tiles.len(),
        };
        let mut wrong = patch.clone();
        wrong.expected_tiles += 1;
        worker.dispatch_patch(6, wrong).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(failed)) = worker.poll().unwrap() else {
            panic!("missing failed patch receipt")
        };
        assert!(failed.result.is_err());
        worker.dispatch_patch(7, patch.clone()).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(ok)) = worker.poll().unwrap() else {
            panic!("missing patch receipt")
        };
        assert_eq!(ok.result.unwrap(), latest.head);
        worker.dispatch_patch(8, patch).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(stale)) = worker.poll().unwrap() else {
            panic!("missing stale patch receipt")
        };
        assert!(stale.result.is_err());
        // Following full-image caller mixes cleanly with patch callers.
        latest.head.revision = 12;
        latest.tiles.remove(&LayerTileKey {
            layer: top,
            coord: TileCoord(0, 0),
        });
        worker.dispatch(9, latest.clone()).unwrap();
        wake.recv_timeout(Duration::from_secs(5)).unwrap();
        let Some(RecoveryStoreEvent::Receipt(ok)) = worker.poll().unwrap() else {
            panic!("missing post-patch full receipt")
        };
        assert_eq!(ok.result.unwrap(), latest.head);
        layered = latest;
        worker.begin_shutdown();
        drop(worker);
        assert_eq!(
            crate::recovery::read_recovery(&path, RecoveryBudget::default()).unwrap(),
            Some(layered)
        );
        for name in [
            "recover.sqlite",
            "recover.sqlite-wal",
            "recover.sqlite-shm",
            "recover.sqlite-journal",
        ] {
            let _ = fs::remove_file(dir.join(name));
        }
        fs::remove_dir(dir).unwrap();
    }
}
