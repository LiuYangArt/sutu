//! End-to-end F16 cold recovery through SQLite and a separately created DX12
//! device. Uses only a fresh scratch database and synthetic strokes.
use crate::{
    document::{execute, GpuTile},
    executor::Executor,
    recovery::{capture, restore},
};
use std::{
    fs,
    path::PathBuf,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits, Point, Source, Stroke};
use sutu_native_storage::recovery::{read_recovery, RecoveryBudget, RecoveryDelta, RecoveryWriter};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let path = std::env::temp_dir().join(format!(
            "sutu-gpu-recovery-proof-{}-{n}",
            std::process::id()
        ));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
    fn file(&self) -> PathBuf {
        self.0.join("recovery.sqlite")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in [
            "recovery.sqlite",
            "recovery.sqlite-wal",
            "recovery.sqlite-shm",
            "recovery.sqlite-journal",
        ] {
            let _ = fs::remove_file(self.0.join(name));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
fn stroke(color: [u8; 4], points: &[[u32; 2]]) -> Stroke {
    Stroke {
        color,
        diameter: 18,
        points: points
            .iter()
            .map(|p| Point {
                x: p[0],
                y: p[1],
                pressure: u16::MAX,
            })
            .collect(),
    }
}
fn edit(engine: &mut Engine<GpuTile>, gpu: &Executor, id: u64, value: Stroke) -> Result<()> {
    let revision = engine.snapshot().revision();
    engine.submit(id, revision, Source::Human, value)?;
    let job = engine.job(id)?;
    if engine.complete(job.ticket(), execute(gpu, &job)) != Complete::Published(revision + 1) {
        return Err("GPU recovery fixture publication failed".into());
    }
    Ok(())
}
pub fn run_gpu_recovery_probe() -> Result<()> {
    let scratch = Scratch::new()?;
    let path = scratch.file();
    let budget = RecoveryBudget::default();
    let gpu = Executor::new()?;
    let size = CanvasSize::new(520, 260)?;
    let mut e = Engine::<GpuTile>::new_with_tiles(7, size, Limits::default());
    edit(
        &mut e,
        &gpu,
        1,
        stroke([205, 50, 40, 128], &[[248, 250], [258, 251]]),
    )?;
    let start = Instant::now();
    let first = capture(&gpu, &e.snapshot(), budget)?;
    let mut async_task = crate::recovery_capture::CaptureTask::new(
        &gpu,
        crate::recovery_capture::RecoveryCaptureRequest {
            id: 1,
            root: e.snapshot(),
            budget,
        },
    )?;
    let deadline = Instant::now() + std::time::Duration::from_secs(30);
    let staged = loop {
        if let Some(image) = async_task.step(&gpu)? {
            break image;
        }
        if Instant::now() > deadline {
            return Err("staging comparison timed out".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(1)); // diagnostic only
    };
    if staged != first {
        return Err("asynchronous exact F16 staging differs from blocking cold reference".into());
    }
    let capture_ms = start.elapsed().as_secs_f64() * 1000.;
    if first.tiles.len() < 2 {
        return Err("sparse cross-tile recovery fixture absent".into());
    }
    let mut writer = RecoveryWriter::create(&path, budget)?;
    let start = Instant::now();
    writer.checkpoint(None, &first)?;
    let checkpoint_ms = start.elapsed().as_secs_f64() * 1000.;
    edit(
        &mut e,
        &gpu,
        2,
        stroke([25, 100, 210, 95], &[[252, 250], [264, 256]]),
    )?;
    let old_root = e.snapshot();
    let second = capture(&gpu, &old_root, budget)?;
    let compat = crate::recovery::compatibility_rgba8(&second, budget, 520 * 260 * 4)?;
    if compat != crate::document::cold_rgba8(&gpu, &old_root)? {
        return Err("compatibility RGBA8 differs from independent GPU readback".into());
    }
    println!(
        "PASS explicit SDR compatibility conversion: {} bytes (not full precision save)",
        compat.len()
    );
    if second.tiles == first.tiles {
        return Err("delta fixture no change".into());
    }
    let delta = RecoveryDelta::between(&first, &second, budget)?;
    let start = Instant::now();
    writer.append(&delta)?;
    let delta_ms = start.elapsed().as_secs_f64() * 1000.;
    drop(writer);

    let start = Instant::now();
    let image = read_recovery(&path, budget)?.ok_or("missing durable GPU image")?;
    if image != second {
        return Err("stored F16 bits changed".into());
    }
    let read_ms = start.elapsed().as_secs_f64() * 1000.;
    let fresh = Executor::new()?;
    if capture(&fresh, &old_root, budget).is_ok() {
        return Err("foreign GPU tile accepted as recovery source".into());
    }
    if restore(&fresh, &image, 7, budget).is_ok() {
        return Err("recovery reused old document identity".into());
    }
    let start = Instant::now();
    let new_root = restore(&fresh, &image, 8, budget)?;
    let restore_ms = start.elapsed().as_secs_f64() * 1000.;
    let roundtrip = capture(&fresh, &new_root, budget)?;
    if roundtrip.tiles != second.tiles
        || roundtrip.head.document != 8
        || roundtrip.head.revision != 2
    {
        return Err("fresh device tile bits or identity differ".into());
    }
    let mut recovered = Engine::from_recovered_root(new_root, Limits::default())?;
    if recovered.history_depth() != (0, 0) {
        return Err("recovery invented history".into());
    }
    let c = stroke([65, 220, 100, 121], &[[255, 252], [265, 255]]);
    e.submit(3, 2, Source::Human, c.clone())?;
    let job = e.job(3)?;
    recovered.submit(3, 2, Source::Human, c)?;
    if recovered.complete(job.ticket(), execute(&gpu, &job)) != Complete::Stale {
        return Err("old document ticket entered fresh recovery session".into());
    }
    if e.complete(job.ticket(), execute(&gpu, &job)) != Complete::Published(3) {
        return Err("source continuation failed".into());
    }
    let job = recovered.job(3)?;
    if recovered.complete(job.ticket(), execute(&fresh, &job)) != Complete::Published(3) {
        return Err("restored continuation failed".into());
    }
    let a = capture(&gpu, &e.snapshot(), budget)?;
    let b = capture(&fresh, &recovered.snapshot(), budget)?;
    if a.tiles != b.tiles || recovered.history_depth() != (1, 0) {
        return Err("continued GPU painting after recovery differs".into());
    }
    let mut imported = vec![0; 520 * 260 * 4];
    let at = ((258 * 520 + 515) * 4) as usize;
    imported[at..at + 4].copy_from_slice(&[17, 233, 79, 37]);
    let original = crate::recovery::import_rgba8_image(0, size, &imported, budget, imported.len())?;
    let opened = restore(&fresh, &original, 9, budget)?;
    if opened.document() != 9
        || opened.revision() != 0
        || crate::document::cold_rgba8(&fresh, &opened)? != imported
    {
        return Err("8-bit source GPU import differs".into());
    }
    println!("PASS exact 8-bit source GPU import: fresh document=9 revision=0 sparse tiles={} RGBA8 exact_bytes={}",opened.tile_count(),imported.len());
    let bytes = second.tiles.values().map(Vec::len).sum::<usize>();
    println!("PASS GPU F16 SQLite recovery adapter={:?} restored_adapter={:?} durable_rev=2 exact_raw_bytes={bytes} tiles={} changed_tiles={} fresh_document=8 old_identity_rejected=true foreign_device_rejected=true continued_rev=3 exact=true async_staging_exact=true capture_ms={capture_ms:.3} checkpoint_ms={checkpoint_ms:.3} delta_ms={delta_ms:.3} read_ms={read_ms:.3} restore_ms={restore_ms:.3} cold_diagnostic_only=true physical_pen=false visible_present=false",gpu.info.name,fresh.info.name,second.tiles.len(),delta.changes.len());
    Ok(())
}
