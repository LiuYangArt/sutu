//! Fixed layered 8K trace: edit completion during full/patch checkpoint vs
//! idle. No user input, no visible frame or pen latency claims.
use crate::residency_proof::submit_raster;
use crate::{GpuTile, GpuWorker, RecoveryCaptureRequest, RecoveryTileIndex};
use std::{
    path::PathBuf,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{
    brush::{BrushPhase, BrushRecipe, BrushSample, PressureLut, RoundBrushSettings, RoundStroke},
    CanvasSize, Complete, Engine, Limits, Snapshot,
};
use sutu_native_storage::recovery::{
    RecoveryBudget, RecoveryImage, RecoveryStoreEvent, RecoveryStoreWorker,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Mode {
    Idle,
    Full,
    Patch,
}
enum Task {
    Capture(RecoveryTileIndex),
    Store(RecoveryTileIndex),
}

fn wait<T>(mut poll: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let start = Instant::now();
    loop {
        if let Some(v) = poll()? {
            return Ok(v);
        }
        if start.elapsed() > Duration::from_secs(45) {
            return Err("checkpoint latency timeout".into());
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
    Ok(wait(|| Ok(worker.poll_capture()?))?.result?)
}
struct Checkpoint {
    mode: Mode,
    store: RecoveryStoreWorker,
    durable: RecoveryTileIndex,
    pending: Option<Task>,
    next: u64,
    budget: RecoveryBudget,
    captured: usize,
    completed: usize,
}
impl Checkpoint {
    fn start(&mut self, worker: &GpuWorker, root: Snapshot<GpuTile>) -> Result<()> {
        if self.mode == Mode::Idle || self.pending.is_some() {
            return Ok(());
        }
        let next = RecoveryTileIndex::new(&root);
        if next.head().revision == self.durable.head().revision {
            return Ok(());
        }
        let id = worker.next_capture_id()?;
        match self.mode {
            Mode::Full => worker.dispatch_capture(RecoveryCaptureRequest {
                id,
                root,
                budget: self.budget,
            })?,
            Mode::Patch => worker.dispatch_patch_capture(self.durable.patch_request(
                id,
                root,
                self.budget,
            )?)?,
            Mode::Idle => unreachable!(),
        }
        self.pending = Some(Task::Capture(next));
        Ok(())
    }
    fn poll(&mut self, worker: &GpuWorker) -> Result<()> {
        if matches!(self.pending, Some(Task::Capture(_))) {
            let result = match self.mode {
                Mode::Full => {
                    if let Some(done) = worker.poll_capture()? {
                        let image = done.result?;
                        self.captured += image.tiles.values().map(Vec::len).sum::<usize>();
                        self.store.dispatch(self.next, image)?;
                        true
                    } else {
                        false
                    }
                }
                Mode::Patch => {
                    if let Some(done) = worker.poll_patch_capture()? {
                        let patch = done.result?;
                        self.captured += patch
                            .delta
                            .changes
                            .values()
                            .filter_map(|v| v.as_ref())
                            .map(Vec::len)
                            .sum::<usize>();
                        self.store.dispatch_patch(self.next, patch)?;
                        true
                    } else {
                        false
                    }
                }
                Mode::Idle => unreachable!(),
            };
            if result {
                let Some(Task::Capture(index)) = self.pending.take() else {
                    unreachable!()
                };
                self.pending = Some(Task::Store(index));
            }
        }
        if matches!(self.pending, Some(Task::Store(_))) {
            if let Some(RecoveryStoreEvent::Receipt(receipt)) = self.store.poll()? {
                let Some(Task::Store(index)) = self.pending.take() else {
                    unreachable!()
                };
                if receipt.id != self.next || receipt.result? != index.head() {
                    return Err("checkpoint receipt wrong identity".into());
                }
                self.durable = index;
                self.next += 1;
                self.completed += 1;
            }
        }
        Ok(())
    }
}
fn trace(i: usize) -> Result<RoundStroke> {
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 28.,
            hardness: 0.55,
            flow: 0.6,
            opacity: 0.75,
            color: [(i * 17 % 255) as u8, 80, 160],
            ..Default::default()
        },
        PressureLut::linear(),
    )?;
    let samples = (0..12)
        .map(|j| BrushSample {
            position: [75. + j as f64 * 6., 120. + ((j + j * i) % 7) as f64 * 2.],
            pressure: if j == 11 {
                0.
            } else {
                0.3 + (j % 5) as f64 * 0.12
            },
            tilt_deg: [12., -8.],
            rotation_deg: 0.,
            time_us: (j as u64 + 1) * 1000,
            phase: if j == 0 {
                BrushPhase::Down
            } else if j == 11 {
                BrushPhase::Up
            } else {
                BrushPhase::Move
            },
        })
        .collect();
    Ok(RoundStroke::new(recipe, samples))
}
fn describe(mut values: Vec<f64>) -> String {
    if values.is_empty() {
        return "n=0".into();
    }
    values.sort_by(f64::total_cmp);
    let n = values.len();
    format!(
        "n={n}, p50={:.3}ms, p95={:.3}ms, max={:.3}ms",
        values[(n - 1) / 2],
        values[(n * 95).div_ceil(100) - 1],
        values[n - 1]
    )
}
fn scenario(mode: Mode) -> Result<RecoveryImage> {
    let mut worker = GpuWorker::start()?;
    let mut e =
        Engine::<GpuTile>::new_with_tiles(93, CanvasSize::new(8192, 8192)?, Limits::default());
    for i in 0..80 {
        if i == 40 {
            e.add_raster_layer("Active".into())?;
        }
        let id = i as u64 + 1;
        if !matches!(
            submit_raster(&worker, &mut e, id, crate::residency_proof::stroke(i % 40))?,
            Complete::Published(_)
        ) {
            return Err("layered fixture failed".into());
        }
    }
    let budget = RecoveryBudget::default();
    let dir = std::env::temp_dir().join(format!(
        "sutu-checkpoint-latency-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos()
    ));
    std::fs::create_dir(&dir)?;
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            for name in [
                "latency.sqlite",
                "latency.sqlite-wal",
                "latency.sqlite-shm",
                "latency.sqlite-journal",
            ] {
                let _ = std::fs::remove_file(self.0.join(name));
            }
            let _ = std::fs::remove_dir(&self.0);
        }
    }
    let scratch = Scratch(dir);
    let store = RecoveryStoreWorker::create(scratch.0.join("latency.sqlite"), budget, || true)?;
    if !matches!(
        wait(|| Ok(store.poll()?))?,
        RecoveryStoreEvent::Ready(Ok(None))
    ) {
        return Err("checkpoint store not ready".into());
    }
    store.dispatch(1, full(&worker, e.snapshot(), budget)?)?;
    match wait(|| Ok(store.poll()?))? {
        RecoveryStoreEvent::Receipt(receipt) if receipt.id == 1 => {
            receipt.result?;
        }
        _ => return Err("missing baseline receipt".into()),
    }
    let mut checkpoint = Checkpoint {
        mode,
        store,
        durable: RecoveryTileIndex::new(&e.snapshot()),
        pending: None,
        next: 2,
        budget,
        captured: 0,
        completed: 0,
    };
    // Every scenario starts from identical resident pixels and one dirty stroke.
    if !matches!(
        submit_raster(&worker, &mut e, 81, trace(0)?)?,
        Complete::Published(_)
    ) {
        return Err("dirty warmup stroke failed".into());
    }
    let mut total = Vec::new();
    let mut busy = Vec::new();
    for i in 0..64 {
        checkpoint.poll(&worker)?;
        if i % 8 == 0 {
            checkpoint.start(&worker, e.snapshot())?;
        }
        let in_flight = checkpoint.pending.is_some();
        let stroke = trace(i + 1)?;
        let start = Instant::now();
        if !matches!(
            submit_raster(&worker, &mut e, 82 + i as u64, stroke)?,
            Complete::Published(_)
        ) {
            return Err("measured Round brush failed".into());
        }
        let ms = start.elapsed().as_secs_f64() * 1000.;
        total.push(ms);
        if in_flight {
            busy.push(ms);
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    let overlap_count = busy.len();
    let drain = Instant::now();
    while checkpoint.pending.is_some() {
        checkpoint.poll(&worker)?;
        if drain.elapsed() > Duration::from_secs(45) {
            return Err("checkpoint drain timeout".into());
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    println!("CHECKPOINT A/B mode={mode:?}, total [{}]; overlapping [{}]; checkpoints={}, cold_bytes={}, requested_interval_ms=8",describe(total),describe(busy),checkpoint.completed,checkpoint.captured);
    if mode != Mode::Idle && overlap_count == 0 {
        return Err("checkpoint overlap not exercised".into());
    }
    let result = full(&worker, e.snapshot(), budget)?;
    // The measurement is over. Publish a final complete root and check the
    // same database after releasing its exclusive writer, outside timing.
    if checkpoint.durable.head().revision < result.head.revision {
        checkpoint.store.dispatch(checkpoint.next, result.clone())?;
        let RecoveryStoreEvent::Receipt(receipt) = wait(|| Ok(checkpoint.store.poll()?))? else {
            return Err("missing final checkpoint receipt".into());
        };
        if receipt.id != checkpoint.next || receipt.result? != result.head {
            return Err("final checkpoint receipt mismatch".into());
        }
    }
    checkpoint.store.begin_shutdown();
    drop(checkpoint);
    if sutu_native_storage::recovery::read_recovery(&scratch.0.join("latency.sqlite"), budget)?
        != Some(result.clone())
    {
        return Err("final checkpoint differs from independent F16 image".into());
    }
    drop(e);
    worker.begin_shutdown();
    wait(|| Ok(worker.is_finished().then_some(())))?;
    Ok(result)
}
pub fn run_checkpoint_latency_probe() -> Result<()> {
    let idle = scenario(Mode::Idle)?;
    for mode in [Mode::Full, Mode::Patch] {
        let result = scenario(mode)?;
        if result != idle {
            return Err("A/B final F16 pixels or layer identity diverged".into());
        }
    }
    println!("PASS same layered 8K Round trace final exact GPU F16 image under idle/full/patch; edit dispatch + completion polling only, not actual frame gaps, input-to-preview or physical Present");
    Ok(())
}
