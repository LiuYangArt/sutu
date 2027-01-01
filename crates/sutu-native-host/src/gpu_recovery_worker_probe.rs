//! Event-driven recovery worker integration: edits are admitted while a cold
//! snapshot is outstanding; only SQLite receipts advance the recoverable head.
use std::{
    fs,
    path::PathBuf,
    sync::mpsc::{self, Receiver},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{
    CanvasSize, Complete, Engine, EngineError, Limits, Point, Source, Stroke,
};
use sutu_native_gpu::{GpuTile, GpuWorker, RecoveryCaptureCompletion, RecoveryCaptureRequest};
use sutu_native_host::Durability;
use sutu_native_storage::recovery::{
    read_recovery, RecoveryBudget, RecoveryImage, RecoveryStoreEvent, RecoveryStoreReceipt,
    RecoveryStoreWorker,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Wake {
    Gpu,
    Store,
}
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "sutu-recovery-worker-proof-{}-{n}",
            std::process::id()
        ));
        fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
    fn file(&self) -> PathBuf {
        self.0.join("worker.sqlite")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in [
            "worker.sqlite",
            "worker.sqlite-wal",
            "worker.sqlite-shm",
            "worker.sqlite-journal",
        ] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
fn stroke(color: [u8; 4], points: &[[u32; 2]]) -> Stroke {
    Stroke {
        color,
        diameter: 16,
        points: points
            .iter()
            .map(|point| Point {
                x: point[0],
                y: point[1],
                pressure: u16::MAX,
            })
            .collect(),
    }
}
fn wake(rx: &Receiver<Wake>) -> Result<Wake> {
    Ok(rx.recv_timeout(Duration::from_secs(30))?)
}
fn capture_image(
    completion: RecoveryCaptureCompletion,
    id: u64,
    document: u64,
    revision: u64,
) -> Result<RecoveryImage> {
    if completion.key.id != id
        || completion.key.document != document
        || completion.key.revision != revision
    {
        return Err("wrong exact capture key".into());
    }
    let image = completion.result?;
    if image.head.document != document || image.head.revision != revision || image.tiles.is_empty()
    {
        return Err("wrong capture image identity".into());
    }
    Ok(image)
}
fn wait_receipt(rx: &Receiver<Wake>, store: &RecoveryStoreWorker) -> Result<RecoveryStoreReceipt> {
    if wake(rx)? != Wake::Store {
        return Err("unexpected event waiting for SQLite receipt".into());
    }
    let Some(RecoveryStoreEvent::Receipt(receipt)) = store.poll()? else {
        return Err("expected durability receipt".into());
    };
    Ok(receipt)
}
pub fn run() -> Result<()> {
    let scratch = Scratch::new()?;
    let (tx, rx) = mpsc::sync_channel(16);
    let gpu_tx = tx.clone();
    let worker = GpuWorker::start_with_wakeup(move || gpu_tx.try_send(Wake::Gpu).is_ok())?;
    let budget = RecoveryBudget::default();
    let store_tx = tx.clone();
    let mut store = RecoveryStoreWorker::create(scratch.file(), budget, move || {
        store_tx.try_send(Wake::Store).is_ok()
    })?;
    if wake(&rx)? != Wake::Store
        || !matches!(store.poll()?, Some(RecoveryStoreEvent::Ready(Ok(None))))
    {
        return Err("store startup failed".into());
    }
    let mut engine =
        Engine::<GpuTile>::new_with_tiles(17, CanvasSize::new(520, 260)?, Limits::default());
    let mut versions = Durability::new(17, 0);
    engine.submit(
        1,
        0,
        Source::Human,
        stroke([205, 50, 40, 128], &[[248, 250], [258, 251]]),
    )?;
    worker.dispatch(engine.job(1)?)?;
    if wake(&rx)? != Wake::Gpu {
        return Err("first edit wake absent".into());
    }
    let edit = worker.poll()?.ok_or("first edit result missing")?;
    if engine.complete(edit.ticket, edit.result) != Complete::Published(1) {
        return Err("first edit failed".into());
    }
    versions.committed(1)?;
    let root1 = engine.snapshot();
    let token1 = versions.begin_recovery(1, 1)?;
    let start = Instant::now();
    worker.dispatch_capture(RecoveryCaptureRequest {
        id: 1,
        root: root1.clone(),
        budget,
    })?;
    if !matches!(
        worker.dispatch_capture(RecoveryCaptureRequest {
            id: 2,
            root: root1,
            budget
        }),
        Err(EngineError::Busy)
    ) {
        return Err("cold capture was not bounded".into());
    }
    // Ready edit has a separate slot: no waiting for a full snapshot map/SQLite.
    engine.submit(
        2,
        1,
        Source::Human,
        stroke([25, 100, 210, 95], &[[252, 250], [264, 256]]),
    )?;
    worker.dispatch(engine.job(2)?)?;
    let mut image1 = None;
    let mut edit_ms = None;
    while image1.is_none() || edit_ms.is_none() {
        if wake(&rx)? != Wake::Gpu {
            return Err("unexpected wake during capture/edit".into());
        }
        if edit_ms.is_none() {
            if let Some(edit) = worker.poll()? {
                if engine.complete(edit.ticket, edit.result) != Complete::Published(2) {
                    return Err("interleaved edit failed".into());
                }
                versions.committed(2)?;
                edit_ms = Some(start.elapsed().as_secs_f64() * 1000.);
                continue;
            }
        }
        let result = worker
            .poll_capture()?
            .ok_or("capture wake without result")?;
        image1 = Some(capture_image(result, 1, 17, 1)?);
    }
    let image1 = image1.unwrap();
    let captured_ms = start.elapsed().as_secs_f64() * 1000.;
    let start = Instant::now();
    store.dispatch(1, image1)?;
    let receipt = wait_receipt(&rx, &store)?;
    let head = receipt.result?;
    if receipt.id != token1.request || receipt.requested != head {
        return Err("wrong first durable receipt".into());
    }
    versions.recovery_done(token1, Some((head.document, head.revision)))?;
    let first_store_ms = start.elapsed().as_secs_f64() * 1000.;
    if versions.status().recoverable != Some(1)
        || versions.status().committed != 2
        || versions.status().saved.is_some()
        || !versions.status().has_unrecoverable_changes()
    {
        return Err("delayed receipt cleared recovery risk or saved state".into());
    }
    let token2 = versions.begin_recovery(2, 2)?;
    worker.dispatch_capture(RecoveryCaptureRequest {
        id: 2,
        root: engine.snapshot(),
        budget,
    })?;
    if wake(&rx)? != Wake::Gpu {
        return Err("second capture wake absent".into());
    }
    let image2 = capture_image(
        worker.poll_capture()?.ok_or("second capture absent")?,
        2,
        17,
        2,
    )?;
    store.dispatch(2, image2.clone())?;
    let receipt = wait_receipt(&rx, &store)?;
    let head = receipt.result?;
    if receipt.id != token2.request || receipt.requested != head {
        return Err("wrong second durable receipt".into());
    }
    versions.recovery_done(token2, Some((head.document, head.revision)))?;
    if versions.status().has_unrecoverable_changes()
        || !versions.status().has_unsaved_changes()
        || versions.status().recoverable != Some(2)
    {
        return Err("incorrect final durability indicators".into());
    }
    store.begin_shutdown();
    drop(store);
    let loaded = read_recovery(&scratch.file(), budget)?.ok_or("no durable image")?;
    if loaded != image2 {
        return Err("async recovery bits changed in SQLite".into());
    }
    let total = loaded.tiles.values().map(Vec::len).sum::<usize>();
    println!("PASS asynchronous GPU exact recovery capture+store: edit_while_capture_pending=true edit_completion_ms={:.3} old_capture_completion_ms={captured_ms:.3} first_store_ms={first_store_ms:.3} committed=2 recoverable=2 saved=None delayed_ack_preserved_risk=true exact_raw_bytes={total} tiles={} old_snapshot_retained=true cold_staging=true physical_pen=false visible_present=false",edit_ms.unwrap(),loaded.tiles.len());
    let mut store = RecoveryStoreWorker::open(scratch.file(), budget, move || {
        tx.try_send(Wake::Store).is_ok()
    })?;
    if wake(&rx)? != Wake::Store
        || !matches!(store.poll()?, Some(RecoveryStoreEvent::Ready(Ok(Some(head)))) if head==image2.head)
    {
        return Err("reopened store head did not match rev2".into());
    }
    // A whole-region deletion is the same queued edit/receipt path, but
    // changes the sparse root to empty. The storage delta must remove tiles.
    let clear = sutu_native_engine::PixelRect::new([0, 0], [520, 260])?;
    engine.submit(3, 2, Source::Human, clear)?;
    worker.dispatch(engine.job(3)?)?;
    if wake(&rx)? != Wake::Gpu {
        return Err("clear publication wake absent".into());
    }
    let result = worker.poll()?.ok_or("clear result absent")?;
    if engine.complete(result.ticket, result.result) != Complete::Published(3)
        || engine.snapshot().tile_count() != 0
    {
        return Err("clear did not publish an empty sparse root".into());
    }
    versions.committed(3)?;
    let token = versions.begin_recovery(3, 3)?;
    worker.dispatch_capture(RecoveryCaptureRequest {
        id: 3,
        root: engine.snapshot(),
        budget,
    })?;
    if wake(&rx)? != Wake::Gpu {
        return Err("empty capture wake absent".into());
    }
    let capture = worker.poll_capture()?.ok_or("empty capture missing")?;
    if capture.key.id != 3 || capture.key.document != 17 || capture.key.revision != 3 {
        return Err("wrong empty capture key".into());
    }
    let image = capture.result?;
    if image.head.revision != 3 || !image.tiles.is_empty() {
        return Err("empty capture wrong root".into());
    }
    store.dispatch(3, image.clone())?;
    let receipt = wait_receipt(&rx, &store)?;
    let head = receipt.result?;
    if receipt.id != token.request || receipt.requested != head {
        return Err("wrong clear recovery receipt".into());
    }
    versions.recovery_done(token, Some((head.document, head.revision)))?;
    store.begin_shutdown();
    drop(store);
    let reopened = read_recovery(&scratch.file(), budget)?.ok_or("missing durable clear root")?;
    if reopened != image
        || versions.status().recoverable != Some(3)
        || versions.status().saved.is_some()
    {
        return Err("deleted tiles restored or durability mismatch".into());
    }
    println!("PASS actual GPU worker clear + SQLite delta: removed {} tiles, durable rev3 empty root, saved=None, old rev2 exact evidence retained",loaded.tiles.len());
    Ok(())
}
