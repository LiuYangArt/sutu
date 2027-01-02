//! Actual 8K sparse GPU incremental recovery vs an independent full capture.
use crate::residency_proof::{stroke, submit, submit_raster};
use crate::{GpuTile, GpuWorker, RecoveryCaptureRequest, RecoveryTileIndex};
use std::{
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{
    CanvasSize, Complete, Engine, LayerEdit, LayerId, Limits, PixelRect, Snapshot,
};
use sutu_native_storage::recovery::{
    read_recovery, RecoveryBudget, RecoveryHead, RecoveryImage, RecoveryPatch, RecoveryStoreEvent,
    RecoveryStoreWorker,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(reason.into())
    }
}
fn wait<T>(mut poll: impl FnMut() -> Result<Option<T>>, timeout: Duration) -> Result<T> {
    let start = Instant::now();
    loop {
        if let Some(v) = poll()? {
            return Ok(v);
        }
        if start.elapsed() > timeout {
            return Err("incremental recovery diagnostic timeout".into());
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}
fn full(
    worker: &GpuWorker,
    root: Snapshot<GpuTile>,
    budget: RecoveryBudget,
) -> Result<RecoveryImage> {
    worker.dispatch_capture(RecoveryCaptureRequest {
        id: worker.next_capture_id()?,
        root,
        budget,
    })?;
    let result = wait(|| Ok(worker.poll_capture()?), Duration::from_secs(45))?;
    Ok(result.result?)
}
fn patch(
    worker: &GpuWorker,
    base: &RecoveryTileIndex,
    root: Snapshot<GpuTile>,
    budget: RecoveryBudget,
    changed: usize,
    removed: usize,
) -> Result<RecoveryPatch> {
    let request = base.patch_request(worker.next_capture_id()?, root, budget)?;
    require(
        request.changed_count() == changed && request.removed_count() == removed,
        "wrong immutable tile difference",
    )?;
    worker.dispatch_patch_capture(request)?;
    let value = wait(|| Ok(worker.poll_patch_capture()?), Duration::from_secs(45))?;
    let patch = value.result?;
    require(
        patch.delta.changes.values().filter(|v| v.is_some()).count() == changed
            && patch.delta.changes.values().filter(|v| v.is_none()).count() == removed,
        "wrong actual captured payload",
    )?;
    Ok(patch)
}
fn store_receipt(
    store: &RecoveryStoreWorker,
    id: u64,
) -> Result<std::result::Result<RecoveryHead, String>> {
    let value = wait(|| Ok(store.poll()?), Duration::from_secs(20))?;
    let RecoveryStoreEvent::Receipt(receipt) = value else {
        return Err("store expected receipt".into());
    };
    require(receipt.id == id, "wrong store receipt ID")?;
    Ok(receipt.result)
}
fn commit_patch(
    store: &RecoveryStoreWorker,
    worker: &GpuWorker,
    base: &RecoveryTileIndex,
    root: &Snapshot<GpuTile>,
    id: u64,
    budget: RecoveryBudget,
    expected: (usize, usize),
) -> Result<(RecoveryTileIndex, f64)> {
    let (changed, removed) = expected;
    let start = Instant::now();
    let update = patch(worker, base, root.clone(), budget, changed, removed)?;
    let bytes = update
        .delta
        .changes
        .values()
        .filter_map(|v| v.as_ref())
        .map(Vec::len)
        .sum::<usize>();
    require(
        bytes == changed * 524288,
        "patch transferred more than changed F16 bytes",
    )?;
    store.dispatch_patch(id, update)?;
    require(
        store_receipt(store, id)??.revision == root.revision(),
        "patch receipt not exact",
    )?;
    Ok((
        RecoveryTileIndex::new(root),
        start.elapsed().as_secs_f64() * 1000.,
    ))
}
pub fn run_gpu_incremental_recovery_probe() -> Result<()> {
    let mut worker = GpuWorker::start()?;
    let mut e =
        Engine::<GpuTile>::new_with_tiles(92, CanvasSize::new(8192, 8192)?, Limits::default());
    let budget = RecoveryBudget::default();
    for i in 0..120 {
        require(
            submit(&worker, &mut e, i)? == Complete::Published(i as u64 + 1),
            "initial sparse GPU stroke failed",
        )?;
    }
    let directory = std::env::temp_dir().join(format!(
        "sutu-incremental-proof-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    ));
    std::fs::create_dir(&directory)?;
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            for name in [
                "patch.sqlite",
                "patch.sqlite-wal",
                "patch.sqlite-shm",
                "patch.sqlite-journal",
            ] {
                let _ = std::fs::remove_file(self.0.join(name));
            }
            let _ = std::fs::remove_dir(&self.0);
        }
    }
    let scratch = Scratch(directory);
    let path = scratch.0.join("patch.sqlite");
    let mut store = RecoveryStoreWorker::create(path.clone(), budget, || true)?;
    require(
        matches!(
            wait(|| Ok(store.poll()?), Duration::from_secs(20))?,
            RecoveryStoreEvent::Ready(Ok(None))
        ),
        "new store not ready",
    )?;
    let start = Instant::now();
    let first = full(&worker, e.snapshot(), budget)?;
    let full_bytes = first.tiles.values().map(Vec::len).sum::<usize>();
    store.dispatch(1, first)?;
    require(
        store_receipt(&store, 1)??.revision == 120,
        "first checkpoint wrong revision",
    )?;
    let mut base = RecoveryTileIndex::new(&e.snapshot());
    let full_ms = start.elapsed().as_secs_f64() * 1000.;
    let mut next = stroke(0);
    next.color = [0, 0, 255, 255];
    require(
        submit_raster(&worker, &mut e, 121, next)? == Complete::Published(121),
        "replacement stroke failed",
    )?;
    e.edit_layer(121, LayerId::BASE, LayerEdit::Opacity(177))?;
    e.edit_layer(122, LayerId::BASE, LayerEdit::Rename("Changed".into()))?;
    // The failed count never advances the durable index. Retry from the same
    // old 120 root using exact same changed tile, coalescing metadata to 123.
    let mut wrong = patch(&worker, &base, e.snapshot(), budget, 1, 0)?;
    wrong.expected_tiles += 1;
    store.dispatch_patch(2, wrong)?;
    require(
        store_receipt(&store, 2)?.is_err() && base.head().revision == 120,
        "failed store advanced its acknowledged version",
    )?;
    let (index, one_ms) = commit_patch(&store, &worker, &base, &e.snapshot(), 3, budget, (1, 0))?;
    base = index;
    let rev = e.snapshot().revision();
    e.edit_layer(rev, LayerId::BASE, LayerEdit::Visible(false))?;
    let (index, meta_ms) = commit_patch(&store, &worker, &base, &e.snapshot(), 4, budget, (0, 0))?;
    base = index;
    // Delete a full resident tile, then undo/redo. Neither removal requires
    // pixel readback; only reinstating the missing tile transfers its bytes.
    let rev = e.snapshot().revision();
    e.edit_layer(rev, LayerId::BASE, LayerEdit::Visible(true))?;
    require(
        submit_raster(&worker, &mut e, 122, PixelRect::new([0, 0], [256, 256])?)?
            == Complete::Published(rev + 2),
        "full tile clear failed",
    )?;
    let (index, delete_ms) =
        commit_patch(&store, &worker, &base, &e.snapshot(), 5, budget, (0, 1))?;
    base = index;
    e.undo()?;
    let (index, undo_ms) = commit_patch(&store, &worker, &base, &e.snapshot(), 6, budget, (1, 0))?;
    base = index;
    e.redo()?;
    let (index, redo_ms) = commit_patch(&store, &worker, &base, &e.snapshot(), 7, budget, (0, 1))?;
    base = index;
    let expected = full(&worker, e.snapshot(), budget)?;
    store.begin_shutdown();
    drop(store);
    let stored = read_recovery(&path, budget)?.ok_or("missing patch store")?;
    require(
        stored == expected && stored.tiles.len() == 119,
        "incremental path diverged from independent full F16 capture",
    )?;
    println!("PASS actual 8K sparse incremental GPU recovery: first {full_bytes} bytes full capture+store {full_ms:.1}ms; 120→123 coalesced changed 524288 bytes {one_ms:.1}ms; metadata 0 bytes {meta_ms:.1}ms; remove 0 bytes {delete_ms:.1}ms; undo 524288 bytes {undo_ms:.1}ms; redo 0 bytes {redo_ms:.1}ms; failed receipt retained base, final {} tiles exact independent full+SQLite rev{}",stored.tiles.len(),stored.head.revision);
    drop(e);
    worker.begin_shutdown();
    wait(
        || Ok(worker.is_finished().then_some(())),
        Duration::from_secs(10),
    )?;
    require(
        worker.residency_stats().live_tiles == 0 && base.head().revision == stored.head.revision,
        "weak durable identity pinned GPU textures",
    )?;
    println!("PASS retained weak durable index without retaining any unique GPU texture permit");
    Ok(())
}
