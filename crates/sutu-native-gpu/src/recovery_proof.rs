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
pub(crate) struct Scratch(PathBuf);
impl Scratch {
    pub(crate) fn new() -> Result<Self> {
        let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let path = std::env::temp_dir().join(format!(
            "sutu-gpu-recovery-proof-{}-{n}",
            std::process::id()
        ));
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
    pub(crate) fn file(&self) -> PathBuf {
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
pub(crate) fn persisted_fixture(
    image: &sutu_native_storage::recovery::RecoveryImage,
    budget: RecoveryBudget,
) -> Result<sutu_native_storage::recovery::RecoveryImage> {
    let scratch = Scratch::new()?;
    let path = scratch.file();
    let mut writer = RecoveryWriter::create(&path, budget)?;
    writer.checkpoint(None, image)?;
    drop(writer);
    let saved = read_recovery(&path, budget)?.ok_or("fresh v6 checkpoint absent")?;
    if &saved != image {
        return Err("fresh v6 checkpoint lost blend manifest or F16 pixels".into());
    }
    Ok(saved)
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
    // Identical document numbers, revision and pixels do not authorize the
    // seed for even a separate upload on the same device.
    let unrelated = restore(&fresh, &image, 8, budget)?;
    let wrong_seed = crate::RestoredRecoverySeed::from_uploaded(image.clone(), &new_root)?;
    if wrong_seed.into_parts(&unrelated).is_ok() {
        return Err("restore seed accepted wrong same-metadata GPU root".into());
    }
    drop(unrelated);
    let seed = crate::RestoredRecoverySeed::from_uploaded(image.clone(), &new_root)?;
    let (seeded, identity) = seed.into_parts(&new_root)?;
    if seeded.tiles != image.tiles
        || seeded.manifest != image.manifest
        || seeded.head.document != 8
        || identity.head() != seeded.head
    {
        return Err("valid uploaded seed changed pixel or manifest data".into());
    }
    println!("PASS restore seed exact CPU data and fresh identity; rejected different same-metadata GPU root");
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
    verify_layered_recovery(&gpu, &fresh, budget)?;
    verify_layered_psd8_conversion(&fresh, budget)?;
    let bytes = second.tiles.values().map(Vec::len).sum::<usize>();
    println!("PASS GPU F16 SQLite recovery adapter={:?} restored_adapter={:?} durable_rev=2 exact_raw_bytes={bytes} tiles={} changed_tiles={} fresh_document=8 old_identity_rejected=true foreign_device_rejected=true continued_rev=3 exact=true async_staging_exact=true capture_ms={capture_ms:.3} checkpoint_ms={checkpoint_ms:.3} delta_ms={delta_ms:.3} read_ms={read_ms:.3} restore_ms={restore_ms:.3} cold_diagnostic_only=true physical_pen=false visible_present=false",gpu.info.name,fresh.info.name,second.tiles.len(),delta.changes.len());
    Ok(())
}

fn verify_layered_recovery(gpu: &Executor, fresh: &Executor, budget: RecoveryBudget) -> Result<()> {
    use sutu_native_engine::{LayerEdit, LayerId, LayerTileKey, TileCoord};
    let scratch = Scratch::new()?;
    let path = scratch.file();
    let mut e =
        Engine::<GpuTile>::new_with_tiles(77, CanvasSize::new(520, 260)?, Limits::default());
    edit(
        &mut e,
        gpu,
        1,
        stroke([205, 50, 40, 128], &[[248, 250], [258, 251]]),
    )?;
    let top = e.add_raster_layer("Upper 画稿".into())?;
    edit(
        &mut e,
        gpu,
        2,
        stroke([25, 100, 210, 95], &[[248, 250], [258, 251]]),
    )?;
    e.edit_layer(3, top, LayerEdit::Opacity(73))?;
    e.edit_layer(4, top, LayerEdit::Locked(true))?;
    e.edit_layer(5, top, LayerEdit::Visible(false))?;
    e.edit_layer(6, top, LayerEdit::MoveTo(0))?;
    e.select_layer(LayerId::BASE)?;
    let retired = e.add_raster_layer("Temporary".into())?;
    e.undo()?;
    let root = e.snapshot();
    let first = capture(gpu, &root, budget)?;
    let coord = TileCoord(0, 0);
    let base_key = LayerTileKey::base(coord);
    let top_key = LayerTileKey { layer: top, coord };
    if !first.tiles.contains_key(&base_key)
        || !first.tiles.contains_key(&top_key)
        || first.tiles[&base_key] == first.tiles[&top_key]
        || first.manifest.next_layer <= retired.get()
    {
        return Err(
            "layered F16 fixture did not preserve distinct same-coordinate tiles/identity".into(),
        );
    }
    let tiny = RecoveryBudget {
        max_tiles: 1,
        max_raw_bytes: budget.max_raw_bytes,
    };
    if capture(gpu, &root, tiny).is_ok() {
        return Err("layer budget was not global".into());
    }
    let mut task = crate::recovery_capture::CaptureTask::new(
        gpu,
        crate::recovery_capture::RecoveryCaptureRequest {
            id: 2,
            root: root.clone(),
            budget,
        },
    )?;
    let deadline = Instant::now() + std::time::Duration::from_secs(30);
    let staged = loop {
        if let Some(image) = task.step(gpu)? {
            break image;
        }
        if Instant::now() > deadline {
            return Err("layered staging deadline".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    };
    if staged != first {
        return Err("layered asynchronous capture differed from exact reference".into());
    }
    let mut writer = RecoveryWriter::create(&path, budget)?;
    writer.checkpoint(None, &first)?;
    edit(
        &mut e,
        gpu,
        3,
        stroke([77, 180, 90, 123], &[[250, 250], [264, 256]]),
    )?;
    let second = capture(gpu, &e.snapshot(), budget)?;
    let delta = RecoveryDelta::between(&first, &second, budget)?;
    if delta.changes.is_empty() || delta.changes.keys().any(|v| v.layer != LayerId::BASE) {
        return Err("layered delta touched unrelated target".into());
    }
    writer.append(&delta)?;
    e.edit_layer(
        second.head.revision,
        top,
        LayerEdit::Rename("Renamed 上层".into()),
    )?;
    let third = capture(gpu, &e.snapshot(), budget)?;
    let meta_delta = RecoveryDelta::between(&second, &third, budget)?;
    if !meta_delta.changes.is_empty() {
        return Err("layer metadata touched pixel payload".into());
    }
    writer.append(&meta_delta)?;
    drop(writer);
    let saved = read_recovery(&path, budget)?.ok_or("missing layered durable root")?;
    if saved != third
        || crate::recovery::compatibility_rgba8(&saved, budget, 16 * 1024 * 1024).is_ok()
    {
        return Err(
            "layered file data lost or legacy single-layer compatibility falsely accepted".into(),
        );
    }
    let restored = restore(fresh, &saved, 78, budget)?;
    let actual = capture(fresh, &restored, budget)?;
    if actual.manifest != third.manifest
        || actual.tiles != third.tiles
        || actual.head.document != 78
        || actual.head.revision != third.head.revision
    {
        return Err("new GPU device layered root bits/metadata differ".into());
    }
    let mut recovered = Engine::from_recovered_root(restored, Limits::default())?;
    if recovered.history_depth() != (0, 0) {
        return Err("invented recovery history".into());
    }
    let continuation = stroke([30, 220, 65, 91], &[[255, 251], [267, 255]]);
    edit(&mut e, gpu, 4, continuation.clone())?;
    edit(&mut recovered, fresh, 4, continuation)?;
    let a = capture(gpu, &e.snapshot(), budget)?;
    let b = capture(fresh, &recovered.snapshot(), budget)?;
    if a.tiles != b.tiles || a.manifest != b.manifest {
        return Err("continued layered painting differs across recovered device".into());
    }
    let new = recovered.add_raster_layer("After restore".into())?;
    if new.get() != saved.manifest.next_layer || new.get() <= retired.get() {
        return Err("retired layer identity reused".into());
    }
    println!("PASS actual layered F16 SQLite recovery: exact {} tiles {} bytes, same-coordinate layer keys distinct, async tile staging exact, metadata-only delta, new GPU device and continuation exact, retired identity protected",saved.tiles.len(),saved.tiles.values().map(Vec::len).sum::<usize>());
    Ok(())
}

fn verify_layered_psd8_conversion(gpu: &Executor, budget: RecoveryBudget) -> Result<()> {
    use sutu_native_engine::{DocumentProfile, LayerId, LayerInfo, LayerManifest};
    let size = CanvasSize::new(17, 9)?;
    let len = 17 * 9 * 4;
    let mut a = vec![0; len];
    let mut b = vec![0; len];
    let i = (4 * 17 + 6) * 4;
    a[i..i + 4].copy_from_slice(&[235, 42, 151, 97]);
    b[i..i + 4].copy_from_slice(&[22, 147, 233, 179]);
    let top = LayerId::from_raw(2)?;
    let manifest = LayerManifest {
        pixel_selection: Default::default(),
        layers: vec![
            LayerInfo {
                blend: sutu_native_engine::LayerBlend::Normal,
                id: LayerId::BASE,
                name: "Lower 画稿".into(),
                opacity: 255,
                visible: true,
                locked: false,
            },
            LayerInfo {
                blend: sutu_native_engine::LayerBlend::Normal,
                id: top,
                name: "Hidden".into(),
                opacity: 113,
                visible: false,
                locked: false,
            },
        ],
        active: LayerId::BASE,
        next_layer: 3,
    };
    let rgba = [a.as_slice(), b.as_slice()];
    let profile = DocumentProfile::psd8(180)?;
    let image = crate::recovery::import_rgba8_layered(
        0,
        size,
        profile,
        manifest.clone(),
        &rgba,
        budget,
        len * 3,
    )?;
    let root = restore(gpu, &image, 79, budget)?;
    let capture = capture(gpu, &root, budget)?;
    let roundtrip = crate::recovery::declared_psd8_layers_rgba8(&capture, budget, len * 3)?;
    if roundtrip[0].0 != manifest.layers[0]
        || roundtrip[1].0 != manifest.layers[1]
        || roundtrip[0].1 != a
        || roundtrip[1].1 != b
        || capture.head.profile != profile
        || root.profile() != profile
        || capture.manifest != manifest
        || capture.tiles != image.tiles
    {
        return Err(
            "declared layered PSD conversion did not preserve independent bytes and metadata"
                .into(),
        );
    }
    if crate::recovery::import_rgba8_layered(
        0,
        size,
        profile,
        manifest.clone(),
        &rgba,
        RecoveryBudget {
            max_tiles: 1,
            max_raw_bytes: budget.max_raw_bytes,
        },
        len * 3,
    )
    .is_ok()
        || crate::recovery::import_rgba8_layered(
            0,
            size,
            profile,
            manifest.clone(),
            &rgba,
            budget,
            len * 3 - 1,
        )
        .is_ok()
        || crate::recovery::declared_psd8_layers_rgba8(&capture, budget, len * 3 - 1).is_ok()
    {
        return Err("layered conversion budget was not shared".into());
    }
    let mut hidden_rgb = b.clone();
    hidden_rgb[0] = 5;
    if crate::recovery::import_rgba8_layered(
        0,
        size,
        profile,
        manifest.clone(),
        &[&a, &hidden_rgb],
        budget,
        len * 3,
    )
    .is_ok()
    {
        return Err("hidden RGB on hidden layer silently discarded".into());
    }
    let mut undeclared = capture.clone();
    undeclared.head.profile = DocumentProfile::native();
    if crate::recovery::declared_psd8_layers_rgba8(&undeclared, budget, len * 3).is_ok() {
        return Err("undeclared F16 became a PSD Save".into());
    }
    let mut locked = capture.clone();
    locked.manifest.layers[1].locked = true;
    if crate::recovery::declared_psd8_layers_rgba8(&locked, budget, len * 3).is_ok() {
        return Err("unsupported PSD layer lock silently discarded".into());
    }
    println!("PASS actual layered declared PSD8 conversion: {} RGBA8 bytes each and independent exact F16, visible/opacity/name retained; aggregate budget, hidden RGB and unsupported lock refusal",len);
    Ok(())
}
