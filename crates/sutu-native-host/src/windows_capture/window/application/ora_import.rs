//! Explicit read-only editable ORA copy; no source overwrite or saved receipt.
use super::{
    startup::{self, LoadedRecovery, OriginKind, RecoveryOrigin},
    Context, Event, PathBuf, Result,
};
use std::{
    sync::mpsc::Receiver,
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{DocumentFormat, DocumentProfile};
use sutu_native_storage::{
    open_native_raster_ora,
    recovery::{read_recovery, RecoveryBudget},
};
const FILE_BUDGET: usize = 256 * 1024 * 1024;
const RASTER_BUDGET: usize = 256 * 1024 * 1024;

fn load(path: PathBuf) -> Result<LoadedRecovery> {
    let canvas = open_native_raster_ora(&path, FILE_BUDGET, RASTER_BUDGET)?;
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
        RASTER_BUDGET,
    )?;
    canvas.source.revalidate_original(FILE_BUDGET)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let document =
        (((now ^ (u128::from(std::process::id()) << 32)) & (i64::MAX as u128)) as u64).max(1);
    let origin = RecoveryOrigin {
        kind: OriginKind::Ora,
        path,
        head: image.head,
        manifest: image.manifest.clone(),
        document,
    };
    Ok(LoadedRecovery { origin, image })
}
pub(super) fn prepare(
    path: PathBuf,
    ctx: &Context,
    events: &Receiver<Event>,
) -> Result<LoadedRecovery> {
    startup::read_on_worker("ora-import", ctx, events, move || load(path))
}
pub(super) fn probe(source: PathBuf, target: PathBuf) -> Result<()> {
    use super::{lifetime::run, startup::StartupSource};
    use crate::windows_capture::{NativeBrushMode, NativeInputBackend, NativePaintMode};
    let before = open_native_raster_ora(&source, FILE_BUDGET, RASTER_BUDGET)?;
    let baseline = load(source.clone())?.image;
    let active = baseline.manifest.active;
    run(
        target.clone(),
        true,
        None,
        None,
        Some(StartupSource::Ora(source)),
        None,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )?;
    before.source.revalidate_original(FILE_BUDGET)?;
    let next =
        read_recovery(&target, RecoveryBudget::default())?.ok_or("missing ORA copy recovery")?;
    if next.head.document == 0
        || next.head.revision != 2
        || next.head.size != baseline.head.size
        || next.head.profile != baseline.head.profile
        || next.manifest != baseline.manifest
        || baseline.tiles == next.tiles
    {
        return Err("ORA copy lost exact profile/manifest or two edits".into());
    }
    if baseline
        .tiles
        .iter()
        .any(|(key, raw)| key.layer != active && next.tiles.get(key) != Some(raw))
        || next
            .tiles
            .iter()
            .any(|(key, raw)| key.layer != active && baseline.tiles.get(key) != Some(raw))
    {
        return Err("ORA copy changed inactive layer bits".into());
    }
    println!("PASS native ORA editable copy: original SHA256 retained, fresh doc{} rev{}, {}dpi {} layers, inactive tiles exact, {} raw recovery bytes; synthetic input only",
        next.head.document,next.head.revision,next.head.profile.dpi(),next.manifest.layers.len(),next.tiles.values().map(Vec::len).sum::<usize>());
    Ok(())
}
