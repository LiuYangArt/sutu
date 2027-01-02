//! Real DX12 worker pressure proof. No visible window, system input, or
//! ordinary drawing readback. The actual cold recovery path is tested at its
//! most crowded default document root, then compared after SQLite reopen.
use crate::{GpuTile, GpuWorker, RecoveryCaptureRequest};
use std::{
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{
    CanvasSize, Complete, Engine, EngineError, Limits, Point, Source, Stroke, TileCoord,
};
use sutu_native_storage::recovery::{read_recovery, RecoveryBudget, RecoveryWriter};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(reason.into())
    }
}
pub(crate) fn stroke(tile: usize) -> Stroke {
    // An 8K canvas has 32 x 32 logical tiles. Distribute points across
    // the full width and height rather than measuring just one corner.
    let index = (tile * 73) % 1024;
    Stroke {
        points: vec![Point {
            x: (index % 32) as u32 * 256 + 128,
            y: (index / 32) as u32 * 256 + 128,
            pressure: u16::MAX,
        }],
        diameter: 16,
        color: [255, 0, 0, 255],
    }
}
pub(crate) fn submit(worker: &GpuWorker, e: &mut Engine<GpuTile>, i: usize) -> Result<Complete> {
    submit_raster(worker, e, i as u64 + 1, stroke(i))
}
pub(crate) fn submit_raster(
    worker: &GpuWorker,
    e: &mut Engine<GpuTile>,
    id: u64,
    edit: impl Into<sutu_native_engine::RasterEdit>,
) -> Result<Complete> {
    e.submit(id, e.snapshot().revision(), Source::Human, edit)?;
    worker.dispatch(e.job(id)?)?;
    let start = Instant::now();
    loop {
        if let Some(done) = worker.poll()? {
            return Ok(e.complete(done.ticket, done.result));
        }
        if start.elapsed() > Duration::from_secs(30) {
            return Err("GPU pressure edit completion timeout".into());
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

pub fn run_gpu_residency_probe() -> Result<()> {
    let mut worker = GpuWorker::start()?;
    let size = CanvasSize::new(8192, 8192)?;
    let mut engine = Engine::<GpuTile>::new_with_tiles(91, size, Limits::default());
    let start_stats = worker.residency_stats();
    require(
        start_stats.capacity_tiles == 128
            && start_stats.live_tiles == 0
            && start_stats.driver_samples == 0
            && start_stats.driver_remaining_tiles.is_none(),
        "changed default budget",
    )?;
    let populated = start_stats.capacity_tiles - crate::residency::PROTECTED_TILES;
    let start = Instant::now();
    for i in 0..populated {
        require(
            submit(&worker, &mut engine, i)? == Complete::Published(i as u64 + 1),
            "sparse 8K stroke failed before protected cap",
        )?;
    }
    let publish_ms = start.elapsed().as_secs_f64() * 1000.;
    let full = engine.snapshot();
    let stats = worker.residency_stats();
    require(
        full.total_tile_count() == populated && stats.live_tiles == populated,
        "shared immutable root references overcounted textures",
    )?;
    require(
        full.tile(TileCoord(0, 0)).is_some(),
        "sparse origin missing",
    )?;
    require(
        submit(&worker, &mut engine, populated)? == Complete::Failed(EngineError::BudgetExceeded),
        "pressure must reject before allocation",
    )?;
    let denied = worker.residency_stats();
    require(
        engine.snapshot().revision() == full.revision()
            && engine.snapshot().total_tile_count() == populated
            && denied.live_tiles == stats.live_tiles
            && denied.peak_tiles == stats.peak_tiles
            && denied.denied_allocations == stats.denied_allocations
            && denied.denied_work_plans == 1,
        "pressure rejection mutated document or leaked texture",
    )?;
    // Undo and redo refer to existing immutable textures; no copy at all.
    engine.undo()?;
    require(
        engine.snapshot().total_tile_count() == populated - 1
            && worker.residency_stats().live_tiles == populated,
        "undo unexpectedly allocated or discarded redo texture",
    )?;
    engine.redo()?;
    let root = engine.snapshot();
    require(
        root.total_tile_count() == populated && worker.residency_stats().live_tiles == populated,
        "redo changed logical residency",
    )?;
    let budget = RecoveryBudget::default();
    let id = worker.next_capture_id()?;
    let capture_start = Instant::now();
    worker.dispatch_capture(RecoveryCaptureRequest {
        id,
        root: root.clone(),
        budget,
    })?;
    let image = loop {
        if let Some(done) = worker.poll_capture()? {
            require(
                done.key.document == root.document() && done.key.revision == root.revision(),
                "cold receipt identity mismatch",
            )?;
            break done
                .result
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
        }
        if capture_start.elapsed() > Duration::from_secs(45) {
            return Err("GPU pressure recovery timeout".into());
        }
        std::thread::sleep(Duration::from_millis(1));
    };
    let capture_ms = capture_start.elapsed().as_secs_f64() * 1000.;
    require(
        image.tiles.len() == populated && image.head.revision == root.revision(),
        "capture did not retain last committed root",
    )?;
    let raw_bytes = image.tiles.values().map(Vec::len).sum::<usize>();
    let directory = std::env::temp_dir().join(format!(
        "sutu-residency-proof-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    ));
    std::fs::create_dir(&directory)?;
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            for name in [
                "pressure.sqlite",
                "pressure.sqlite-wal",
                "pressure.sqlite-shm",
                "pressure.sqlite-journal",
            ] {
                let _ = std::fs::remove_file(self.0.join(name));
            }
            let _ = std::fs::remove_dir(&self.0);
        }
    }
    let scratch = Scratch(directory);
    let path = scratch.0.join("pressure.sqlite");
    let checkpoint_start = Instant::now();
    let mut writer = RecoveryWriter::create(&path, budget)?;
    writer.checkpoint(None, &image)?;
    drop(writer);
    let reopened = read_recovery(&path, budget)?.ok_or("pressure checkpoint missing")?;
    require(reopened == image, "pressure checkpoint F16 mismatch")?;
    let sqlite_ms = checkpoint_start.elapsed().as_secs_f64() * 1000.;
    let peak = worker.residency_stats();
    require(
        peak.driver_samples == 0 && peak.driver_denied_work_plans == 0,
        "default worker unexpectedly sampled DXGI",
    )?;
    println!("PASS actual 8K sparse DX12 worker: current={populated} / 1024 canvas tiles, 1 additional stroke rejected without allocation/publication, undo/redo untouched, logical live={} bytes, peak={} bytes, denied_plans={}, allocation_denials={}; explicit async F16 cold capture {raw_bytes} bytes + SQLite exact revision={}, edit_loop_ms={publish_ms:.1}, capture_ms={capture_ms:.1}, sqlite_write_and_reopen_ms={sqlite_ms:.1}", peak.logical_live_bytes(),peak.logical_peak_bytes(),peak.denied_work_plans,peak.denied_allocations,root.revision());
    drop(root);
    drop(full);
    drop(engine);
    worker.begin_shutdown();
    let wait = Instant::now();
    while !worker.is_finished() {
        if wait.elapsed() > Duration::from_secs(10) {
            return Err("worker shutdown timeout".into());
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    require(
        worker.residency_stats().live_tiles == 0,
        "unique texture permits leaked across shutdown",
    )?;
    println!("PASS pressure worker shutdown releases all logical texture permits; no GPU readback on edit path, no physical Present or human tablet measurement");
    Ok(())
}
