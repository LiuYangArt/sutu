//! Drive the actual GPU worker and independent recovery writer with the same
//! validated opt-in dense capacity. No HWND, system pen, or frame timing.
use crate::{
    dense_document_proof::fixture, residency_proof::submit_raster, GpuWorker,
    RecoveryCaptureRequest, RecoveryGpuCapacity, RecoveryTileIndex,
};
use std::time::{Duration, Instant};
use sutu_native_engine::{Complete, Engine, EngineError, LayerId, Point, Stroke};
use sutu_native_storage::recovery::{
    read_recovery, RecoveryImage, RecoveryStoreEvent, RecoveryStoreWorker,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(reason.into())
    }
}
fn wait<T>(mut poll: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let start = Instant::now();
    loop {
        if let Some(value) = poll()? {
            return Ok(value);
        }
        require(
            start.elapsed() < Duration::from_secs(120),
            "dense worker diagnostic timed out",
        )?;
        std::thread::sleep(Duration::from_millis(1));
    }
}
fn full(
    worker: &GpuWorker,
    engine: &Engine<crate::GpuTile>,
    capacity: RecoveryGpuCapacity,
) -> Result<RecoveryImage> {
    let id = worker.next_capture_id()?;
    let root = engine.snapshot();
    worker.dispatch_capture(RecoveryCaptureRequest {
        id,
        root: root.clone(),
        budget: capacity.recovery_budget(),
    })?;
    require(
        worker.memory_budget_for_validation().is_err(),
        "memory sample interleaved with active capture",
    )?;
    let receipt = wait(|| Ok(worker.poll_capture()?))?;
    require(
        receipt.key.id == id
            && receipt.key.document == root.document()
            && receipt.key.revision == root.revision(),
        "dense worker capture receipt mismatch",
    )?;
    Ok(receipt.result?)
}
fn durable(store: &RecoveryStoreWorker, id: u64, revision: u64) -> Result<()> {
    let event = wait(|| Ok(store.poll()?))?;
    let RecoveryStoreEvent::Receipt(receipt) = event else {
        return Err("expected dense store receipt".into());
    };
    require(
        receipt.id == id && receipt.result?.revision == revision,
        "dense store receipt mismatch",
    )
}
fn stop(worker: &mut GpuWorker) -> Result<()> {
    worker.begin_shutdown();
    wait(|| Ok(worker.is_finished().then_some(())))?;
    require(
        worker.residency_stats().live_tiles == 0
            && worker.residency_stats().driver_samples >= 2
            && worker.residency_stats().driver_sample_failures == 0
            && worker.residency_stats().driver_denied_work_plans == 0,
        "GPU worker retained dense permits",
    )
}
pub fn run_dense_worker_probe() -> Result<()> {
    let capacity = RecoveryGpuCapacity::new(1040, 1152).ok_or("invalid dense profile")?;
    let budget = capacity.recovery_budget();
    let source = fixture()?;
    let start = Instant::now();
    let mut worker = GpuWorker::start_restored_with_capacity(source.clone(), 111, capacity)?;
    let mut engine = Engine::from_recovered_root(
        worker
            .take_startup_root()
            .ok_or("missing dense worker root")?,
        capacity.engine_limits(),
    )?;
    println!(
        "Dense worker startup ms={:.1}, local={:?}, permits={:?}",
        start.elapsed().as_secs_f64() * 1000.,
        worker.memory_budget_for_validation()?,
        worker.residency_stats()
    );
    let scratch = crate::recovery_proof::Scratch::new()?;
    let path = scratch.file();
    let mut store = RecoveryStoreWorker::create(path.clone(), budget, || true)?;
    require(
        matches!(
            wait(|| Ok(store.poll()?))?,
            RecoveryStoreEvent::Ready(Ok(None))
        ),
        "dense store not ready",
    )?;
    let start = Instant::now();
    let first = full(&worker, &engine, capacity)?;
    require(
        first.tiles == source.tiles && first.manifest == source.manifest,
        "dense worker lost source bits",
    )?;
    drop(source);
    store.dispatch(1, first)?;
    durable(&store, 1, 1)?;
    let full_ms = start.elapsed().as_secs_f64() * 1000.;
    let base = RecoveryTileIndex::new(&engine.snapshot());
    let stroke = Stroke {
        points: vec![Point {
            x: 255,
            y: 128,
            pressure: u16::MAX,
        }],
        diameter: 18,
        color: [200, 12, 60, 255],
    };
    require(
        submit_raster(&worker, &mut engine, 1, stroke.clone())? == Complete::Published(2),
        "dense worker edit failed",
    )?;
    // At the logical document limit, a new sparse upper tile must not become
    // a published root even though more unique GPU textures can fit.
    engine.select_layer(LayerId::from_raw(2)?)?;
    let denied = submit_raster(&worker, &mut engine, 2, stroke)?;
    require(
        denied == Complete::Failed(EngineError::BudgetExceeded)
            && engine.snapshot().revision() == 2
            && engine.snapshot().total_tile_count() == 1040,
        "logical document limit allowed extra tile",
    )?;
    engine.select_layer(LayerId::BASE)?;
    let request = base.patch_request(worker.next_capture_id()?, engine.snapshot(), budget)?;
    require(
        request.changed_count() == 2 && request.removed_count() == 0,
        "dense worker patch wrong tile count",
    )?;
    let start = Instant::now();
    worker.dispatch_patch_capture(request)?;
    let patch = wait(|| Ok(worker.poll_patch_capture()?))?.result?;
    let bytes = patch
        .delta
        .changes
        .values()
        .filter_map(Option::as_ref)
        .map(Vec::len)
        .sum::<usize>();
    require(bytes == 1048576, "dense worker patch wrong byte count")?;
    store.dispatch_patch(2, patch)?;
    durable(&store, 2, 2)?;
    let patch_ms = start.elapsed().as_secs_f64() * 1000.;
    let reference = full(&worker, &engine, capacity)?;
    println!(
        "Dense worker after capture local={:?}, permits={:?}",
        worker.memory_budget_for_validation()?,
        worker.residency_stats()
    );
    store.begin_shutdown();
    drop(store);
    let saved = read_recovery(&path, budget)?.ok_or("dense recovery missing")?;
    require(
        saved == reference,
        "dense worker independent capture and SQLite differ",
    )?;
    drop(reference);
    drop(engine);
    stop(&mut worker)?;
    let mut fresh = GpuWorker::start_restored_with_capacity(saved.clone(), 112, capacity)?;
    let fresh_engine = Engine::from_recovered_root(
        fresh
            .take_startup_root()
            .ok_or("missing fresh startup root")?,
        capacity.engine_limits(),
    )?;
    let reopened = full(&fresh, &fresh_engine, capacity)?;
    require(
        reopened.tiles == saved.tiles
            && reopened.manifest == saved.manifest
            && reopened.head.document == 112
            && reopened.head.revision == saved.head.revision,
        "fresh dense worker contents mismatch",
    )?;
    drop(fresh_engine);
    stop(&mut fresh)?;
    println!("PASS actual dense GPU worker and independent SQLite: full 545259520 bytes {full_ms:.1}ms, two-tile patch {bytes} bytes {patch_ms:.1}ms, logical limit rejection preserved root, fresh worker exact F16, both release all permits. Opt-in profile only; no physical Present, human tablet, or automatic eviction.");
    Ok(())
}
