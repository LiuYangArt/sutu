//! Explicit selected legacy canvas copy. It shares the existing startup
//! reader/GPU upload/SUTR baseline gate; original board is never saved over.
use super::{
    startup::{self, LegacyItem, LoadedRecovery, OriginKind, RecoveryOrigin},
    Context, Event, PathBuf, Result,
};
use std::{
    sync::mpsc::Receiver,
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{DocumentFormat, DocumentProfile};
use sutu_native_storage::{
    legacy_sutu::{extract_canvas, LegacyBudget},
    recovery::{read_recovery, RecoveryBudget},
};

fn load(path: PathBuf, item: LegacyItem) -> Result<LoadedRecovery> {
    let canvas = match item {
        LegacyItem::Explicit(item) => extract_canvas(&path, &item, LegacyBudget::default())?,
        #[cfg(feature = "gpu-psd-copy")]
        LegacyItem::Bound(selection) => sutu_native_storage::legacy_sutu::extract_selected_canvas(
            &path,
            &selection,
            LegacyBudget::default(),
        )?,
    };
    let manifest = canvas.native_manifest()?;
    let pixels = canvas
        .layers
        .iter()
        .map(|l| l.rgba8.as_slice())
        .collect::<Vec<_>>();
    let image = sutu_native_gpu::import_rgba8_layered_working(
        0,
        canvas.size,
        DocumentProfile::new(DocumentFormat::NativeWorking, canvas.dpi)?,
        manifest,
        &pixels,
        RecoveryBudget::default(),
        LegacyBudget::default().max_raster_bytes,
    )?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let doc = (((now ^ (u128::from(std::process::id()) << 32)) & (i64::MAX as u128)) as u64).max(1);
    let origin = RecoveryOrigin {
        kind: OriginKind::LegacySutu {
            item: canvas.item_id,
            commit: canvas.source_commit,
        },
        path,
        head: image.head,
        manifest: image.manifest.clone(),
        document: doc,
        capacity: None,
        source_tiles: image.tiles.len(),
    };
    Ok(LoadedRecovery { origin, image })
}

pub(super) fn prepare(
    path: PathBuf,
    item: LegacyItem,
    ctx: &Context,
    events: &Receiver<Event>,
) -> Result<LoadedRecovery> {
    startup::read_on_worker("legacy-sutu", ctx, events, move || load(path, item))
}

pub(super) fn probe(source: PathBuf, item: String, target: PathBuf) -> Result<()> {
    probe_item(source, LegacyItem::Explicit(item), target)
}
pub(super) fn probe_item(source: PathBuf, item: LegacyItem, target: PathBuf) -> Result<()> {
    use super::{lifetime::run, startup::StartupSource};
    use crate::windows_capture::{NativeBrushMode, NativeInputBackend, NativePaintMode};
    // Explicit caller-owned new recovery destination. The source is
    // validated and compared again after the authoritative shutdown.
    let before = extract_canvas(&source, item.item_id(), LegacyBudget::default())?;
    let baseline = load(source.clone(), item.clone())?.image;
    let active = baseline.manifest.active;
    run(
        target.clone(),
        true,
        None,
        None,
        Some(StartupSource::LegacySutu {
            path: source.clone(),
            item: item.clone(),
        }),
        None,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )?;
    let after = extract_canvas(&source, item.item_id(), LegacyBudget::default())?;
    if before.source_sha256 != after.source_sha256 || before.source_commit != after.source_commit {
        return Err("legacy source changed during actual application probe".into());
    }
    let next = read_recovery(&target, RecoveryBudget::default())?.ok_or("missing new recovery")?;
    if next.head.document == 0
        || next.head.revision != 2
        || next.head.size != baseline.head.size
        || next.head.profile != baseline.head.profile
        || next.manifest != baseline.manifest
    {
        return Err("legacy copy lost size/profile/manifest or two edits".into());
    }
    for (key, raw) in &baseline.tiles {
        if key.layer != active && next.tiles.get(key) != Some(raw) {
            return Err("legacy copy changed untouched layer bits".into());
        }
    }
    if baseline.tiles == next.tiles
        || next
            .tiles
            .iter()
            .any(|(key, raw)| key.layer != active && baseline.tiles.get(key) != Some(raw))
    {
        return Err("active edit missing or untouched layer gained pixels".into());
    }
    println!("PASS legacy .sutu native canvas copy: item={} source_commit={} source retained sha256 exact, fresh doc{} rev{}, {}dpi {} layers, unchanged inactive tiles, new SUTR {} raw bytes; synthetic pen only",before.item_id,before.source_commit,next.head.document,next.head.revision,next.head.profile.dpi(),next.manifest.layers.len(),next.tiles.values().map(Vec::len).sum::<usize>());
    Ok(())
}
