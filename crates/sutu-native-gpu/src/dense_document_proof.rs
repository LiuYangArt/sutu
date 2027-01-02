//! Explicit dense-document diagnostic only. Production defaults stay bounded;
//! DXGI's process-local budget is not the logical texture permit count.
use crate::{
    document::{execute, GpuTile},
    executor::{await_native, Executor},
    recovery::{capture, restore},
    recovery_capture::{CaptureProduct, CaptureTask, CaptureWork},
    residency::ResidentBudget,
    RecoveryTileIndex,
};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use sutu_native_engine::{
    CanvasSize, Complete, DocumentProfile, Engine, LayerBlend, LayerId, LayerInfo, LayerManifest,
    LayerTileKey, Limits, Point, Source, Stroke, TileCoord,
};
use sutu_native_storage::recovery::{
    read_recovery, RecoveryBudget, RecoveryHead, RecoveryImage, RecoveryWriter, TileEncoding,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const DOCUMENT_TILES: usize = 1040;
const RESIDENT_TILES: usize = 1152;
const TILE_BYTES: usize = 256 * 256 * 8;
const DRIVER_HEADROOM: u64 = 1024 * 1024 * 1024;

fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(reason.into())
    }
}

// The same wgpu adapter used to create both devices, not an enumeration by
// vendor name or machine-wide nvidia-smi counter. HAL's Windows binding
// defines DXGI_MEMORY_SEGMENT_GROUP_LOCAL as 0 (its Default value).
fn budget_sample(adapter: &wgpu::Adapter, stage: &str) -> Result<u64> {
    // SAFETY: borrow the live matching DX12 adapter for a read-only query;
    // neither mutate nor destroy the underlying resource.
    let hal = unsafe { adapter.as_hal::<wgpu::hal::api::Dx12>() }
        .ok_or("missing matching DX12 adapter")?;
    let local = hal
        .raw_adapter()
        .query_video_memory_info(Default::default())?;
    println!(
        "DXGI LOCAL {stage}: budget={} process_usage={} available_for_reservation={} reservation={}",
        local.Budget, local.CurrentUsage, local.AvailableForReservation, local.CurrentReservation,
    );
    require(
        local.Budget > local.CurrentUsage,
        "DXGI local budget exhausted",
    )?;
    Ok(local.Budget - local.CurrentUsage)
}
fn fixture() -> Result<RecoveryImage> {
    let mut manifest = LayerManifest::plain();
    let top = LayerId::from_raw(2)?;
    manifest.layers.push(LayerInfo {
        id: top,
        name: "Sparse upper layer".into(),
        opacity: 192,
        blend: LayerBlend::Normal,
        visible: true,
        locked: false,
    });
    manifest.next_layer = 3;
    let mut tiles = BTreeMap::new();
    for y in 0..32 {
        for x in 0..32 {
            let pixel = [0u16, 0x3000 + ((x + y * 32) % 512) as u16, 0x3400, 0x3c00]
                .into_iter()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>();
            tiles.insert(LayerTileKey::base(TileCoord(x, y)), pixel.repeat(256 * 256));
        }
    }
    for i in 0..16 {
        let pixel = [0x3000u16, 0x3400, 0, 0x3800]
            .into_iter()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        tiles.insert(
            LayerTileKey {
                layer: top,
                coord: TileCoord(i * 2, i * 2),
            },
            pixel.repeat(256 * 256),
        );
    }
    Ok(RecoveryImage {
        head: RecoveryHead {
            document: 100,
            revision: 1,
            size: CanvasSize::new(8192, 8192)?,
            encoding: TileEncoding::GpuRgba16fPremultiplied,
            profile: DocumentProfile::native(),
        },
        manifest,
        tiles,
    })
}

pub fn run_dense_document_probe() -> Result<()> {
    let instance = Executor::dx12_instance();
    let adapter = await_native(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        force_fallback_adapter: false,
        compatible_surface: None,
        ..Default::default()
    }))?;
    let budget = RecoveryBudget {
        max_tiles: DOCUMENT_TILES,
        max_raw_bytes: DOCUMENT_TILES * TILE_BYTES,
    };
    let limits = Limits {
        max_tiles: DOCUMENT_TILES,
        ..Limits::default()
    };
    let residency = ResidentBudget::new(RESIDENT_TILES).ok_or("invalid dense residency")?;
    // Never use card capacity as an allocation promise. The opt-in fixture
    // requires 1 GiB beyond its entire logical cap before allocating anything.
    require(
        budget_sample(&adapter, "before device")?
            >= DRIVER_HEADROOM + RESIDENT_TILES as u64 * TILE_BYTES as u64,
        "insufficient DXGI headroom for dense probe",
    )?;
    let gpu = Executor::for_adapter(&adapter, residency.clone())?;
    println!("adapter={:?} logical_document_tiles={DOCUMENT_TILES} resident_cap={RESIDENT_TILES} recovery_raw_cap={}", gpu.info, budget.max_raw_bytes);
    require(
        budget_sample(&adapter, "device ready")?
            >= DRIVER_HEADROOM + RESIDENT_TILES as u64 * TILE_BYTES as u64,
        "insufficient DXGI headroom after device creation",
    )?;
    let source = fixture()?;
    require(
        source.tiles.len() == DOCUMENT_TILES && source.validate(RecoveryBudget::default()).is_err(),
        "dense fixture did not exceed original recovery cap",
    )?;
    let start = Instant::now();
    let root = restore(&gpu, &source, 101, budget)?;
    let restore_ms = start.elapsed().as_secs_f64() * 1000.;
    require(
        residency.stats().live_tiles == DOCUMENT_TILES && root.total_tile_count() == DOCUMENT_TILES,
        "dense restore lost tiles or unique permits",
    )?;
    budget_sample(&adapter, "dense restored")?;
    let start = Instant::now();
    let first = capture(&gpu, &root, budget)?;
    let full_ms = start.elapsed().as_secs_f64() * 1000.;
    require(
        first.tiles == source.tiles && first.manifest == source.manifest,
        "dense source GPU roundtrip mismatch",
    )?;
    drop(source);

    let scratch = crate::recovery_proof::Scratch::new()?;
    let path = scratch.file();
    let mut writer = RecoveryWriter::create(&path, budget)?;
    let start = Instant::now();
    require(
        writer.checkpoint(None, &first)? == first.head,
        "dense initial checkpoint receipt mismatch",
    )?;
    let checkpoint_ms = start.elapsed().as_secs_f64() * 1000.;
    let index = RecoveryTileIndex::new(&root);
    let baseline = root.clone();
    let mut engine = Engine::<GpuTile>::from_recovered_root(root, limits)?;
    let old_revision = engine.snapshot().revision();
    let stroke = Stroke {
        points: vec![Point {
            x: 255,
            y: 128,
            pressure: u16::MAX,
        }],
        diameter: 18,
        color: [200, 12, 60, 255],
    };
    engine.submit(1, old_revision, Source::Human, stroke)?;
    let job = engine.job(1)?;
    require(
        engine.complete(job.ticket(), execute(&gpu, &job)) == Complete::Published(old_revision + 1),
        "dense edit failed",
    )?;
    drop(job);
    require(
        residency.stats().live_tiles == DOCUMENT_TILES + 2,
        "dense cross-tile history not retained",
    )?;
    budget_sample(&adapter, "cross-tile edit and history")?;
    let next = engine.snapshot();
    let request = index.patch_request(1, next.clone(), budget)?;
    require(
        request.changed_count() == 2 && request.removed_count() == 0,
        "dense edit changed more than two tiles",
    )?;
    let start = Instant::now();
    let mut task = CaptureTask::from_work(&gpu, CaptureWork::Patch(request))?;
    let patch = loop {
        if let Some(product) = task.step_product(&gpu)? {
            let CaptureProduct::Patch(patch) = product else {
                return Err("expected patch".into());
            };
            break patch;
        }
        require(
            start.elapsed() < Duration::from_secs(30),
            "dense patch timeout",
        )?;
        std::thread::sleep(Duration::from_millis(1));
    };
    let patch_bytes = patch
        .delta
        .changes
        .values()
        .filter_map(Option::as_ref)
        .map(Vec::len)
        .sum::<usize>();
    require(
        patch_bytes == 2 * TILE_BYTES,
        "dense patch byte count mismatch",
    )?;
    let head = writer.apply_patch(&patch)?;
    require(
        head.revision == next.revision(),
        "dense checkpoint revision mismatch",
    )?;
    let patch_ms = start.elapsed().as_secs_f64() * 1000.;
    drop(writer);
    let independent = capture(&gpu, &next, budget)?;
    let reopened = read_recovery(&path, budget)?.ok_or("dense persisted image missing")?;
    require(
        reopened == independent,
        "dense SQLite differs from independent complete F16 capture",
    )?;
    require(
        first
            .tiles
            .iter()
            .filter(|(key, bytes)| independent.tiles.get(key) != Some(*bytes))
            .count()
            == 2,
        "dense independent reference changed more than two tiles",
    )?;
    drop(first);
    drop(independent);
    engine.undo()?;
    require(
        engine.snapshot().revision() == old_revision + 2
            && engine
                .snapshot()
                .document_tiles()
                .eq(baseline.document_tiles()),
        "dense undo root mismatch",
    )?;
    engine.redo()?;
    require(
        engine.snapshot().revision() == old_revision + 3
            && engine.snapshot().document_tiles().eq(next.document_tiles()),
        "dense redo root mismatch",
    )?;
    drop(baseline);
    drop(next);
    drop(engine);
    drop(task);
    drop(gpu);
    let stats = residency.stats();
    println!("First device logical permits after drop: {stats:?}");
    require(
        stats.live_tiles == 0 && stats.denied_allocations == 0,
        "dense permit leak or unexpected allocation denial",
    )?;
    budget_sample(&adapter, "first device released")?;

    let fresh_residency = ResidentBudget::new(RESIDENT_TILES).ok_or("invalid dense residency")?;
    require(
        budget_sample(&adapter, "before fresh device")?
            >= DRIVER_HEADROOM + RESIDENT_TILES as u64 * TILE_BYTES as u64,
        "insufficient DXGI headroom for fresh device",
    )?;
    let fresh = Executor::for_adapter(&adapter, fresh_residency.clone())?;
    require(
        budget_sample(&adapter, "fresh device ready")?
            >= DRIVER_HEADROOM + RESIDENT_TILES as u64 * TILE_BYTES as u64,
        "insufficient DXGI headroom after fresh device creation",
    )?;
    let restored = restore(&fresh, &reopened, 102, budget)?;
    let roundtrip = capture(&fresh, &restored, budget)?;
    require(
        roundtrip.tiles == reopened.tiles
            && roundtrip.manifest == reopened.manifest
            && roundtrip.head.document == 102
            && roundtrip.head.revision == reopened.head.revision,
        "dense independent device exact reopen mismatch",
    )?;
    budget_sample(&adapter, "fresh device restored")?;
    drop(restored);
    drop(fresh);
    require(
        fresh_residency.stats().live_tiles == 0,
        "fresh dense permit leak",
    )?;
    println!("PASS dense 8192x8192 base 1024 tiles + sparse upper 16: exact {} bytes, restore_ms={restore_ms:.1}, cold_capture_ms={full_ms:.1}, initial_sqlite_ms={checkpoint_ms:.1}, patch_bytes={patch_bytes}, patch_and_sqlite_ms={patch_ms:.1}, peak_logical_tiles={}, peak_logical_bytes={}; independent device, undo/redo, SQLite exact. Opt-in diagnostic, no eviction/physical Present/human input.",
        budget.max_raw_bytes, stats.peak_tiles, stats.logical_peak_bytes());
    Ok(())
}
