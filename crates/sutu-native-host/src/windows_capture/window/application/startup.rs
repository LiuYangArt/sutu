//! Distinguish user-opened PSD from a read-only SUTR recovery source.
use super::{Context, Event, PathBuf, Result};
use std::{
    sync::{
        atomic::Ordering,
        mpsc::{self, Receiver},
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{LayerManifest, Snapshot};
use sutu_native_gpu::{GpuTile, RecoveryGpuCapacity};
use sutu_native_storage::recovery::{
    read_recovery, RecoveryBudget, RecoveryHead, RecoveryImage, TileEncoding,
};
use windows::Win32::UI::WindowsAndMessaging::*;

pub(super) enum StartupSource {
    #[cfg(feature = "gpu-psd-copy")]
    NewPsd(sutu_native_protocol::NewPsdSpec),
    #[cfg(feature = "gpu-psd-copy")]
    NewNative(sutu_native_protocol::NewNativeSpec),
    #[cfg(feature = "gpu-psd-copy")]
    Psd(PathBuf),
    Recovery(PathBuf, Option<RecoveryGpuCapacity>),
    #[cfg(feature = "gpu-psd-copy")]
    RecoveryAuto(PathBuf),
    #[cfg(feature = "gpu-ora-import")]
    Ora(PathBuf),
    #[cfg(feature = "gpu-legacy-sutu")]
    LegacySutu {
        path: PathBuf,
        item: LegacyItem,
    },
}
#[cfg(feature = "gpu-legacy-sutu")]
#[derive(Clone)]
pub(super) enum LegacyItem {
    Explicit(String),
    #[cfg(feature = "gpu-psd-copy")]
    Bound(sutu_native_storage::legacy_sutu::LegacyCanvasSelection),
}
#[cfg(feature = "gpu-legacy-sutu")]
impl LegacyItem {
    pub(super) fn item_id(&self) -> &str {
        match self {
            Self::Explicit(id) => id,
            #[cfg(feature = "gpu-psd-copy")]
            Self::Bound(selection) => selection.item_id(),
        }
    }
}

#[derive(Clone)]
pub(super) struct RecoveryOrigin {
    pub kind: OriginKind,
    pub path: PathBuf,
    pub head: RecoveryHead,
    pub manifest: LayerManifest,
    pub document: u64,
    pub capacity: Option<RecoveryGpuCapacity>,
    pub source_tiles: usize,
}
#[derive(Clone)]
pub(super) enum OriginKind {
    Recovery,
    #[cfg(feature = "gpu-ora-import")]
    Ora,
    #[cfg(feature = "gpu-legacy-sutu")]
    LegacySutu {
        item: String,
        commit: String,
    },
}
impl RecoveryOrigin {
    pub fn label(&self) -> String {
        match &self.kind {
            OriginKind::Recovery => format!("Recovered SUTR rev{}", self.head.revision),
            #[cfg(feature = "gpu-ora-import")]
            OriginKind::Ora => "Imported ORA editable copy".into(),
            #[cfg(feature = "gpu-legacy-sutu")]
            OriginKind::LegacySutu { item, commit } => {
                format!("Imported legacy .sutu canvas {item} · commit {commit}")
            }
        }
    }
    pub fn validate_root(&self, root: &Snapshot<GpuTile>) -> Result<()> {
        if root.document() != self.document
            || root.revision() != self.head.revision
            || root.size() != self.head.size
            || root.profile() != self.head.profile
            || root.manifest() != self.manifest
        {
            return Err("Recovered GPU startup root differs from validated source identity/profile/manifest".into());
        }
        Ok(())
    }
}
/// Create an empty sparse root without forcing allocation of the raster.
/// Format and capacity are independent of the validated canvas extent.
pub(super) fn blank_engine(
    psd: Option<sutu_native_protocol::NewPsdSpec>,
    native: Option<sutu_native_protocol::NewNativeSpec>,
    legacy_psd_target: bool,
    limits: sutu_native_engine::Limits,
) -> Result<sutu_native_engine::Engine<GpuTile>> {
    use sutu_native_engine::{CanvasSize, DocumentFormat, DocumentProfile, Engine};
    let (size, profile) = if let Some(spec) = psd {
        spec.validate()?;
        (
            CanvasSize::new(spec.width, spec.height)?,
            DocumentProfile::psd8(spec.dpi)?,
        )
    } else if let Some(spec) = native {
        spec.validate()?;
        (
            CanvasSize::new(spec.width, spec.height)?,
            DocumentProfile::new(DocumentFormat::NativeWorking, spec.dpi)?,
        )
    } else if legacy_psd_target {
        (CanvasSize::new(1024, 768)?, DocumentProfile::psd8(72)?)
    } else {
        (CanvasSize::new(1024, 768)?, DocumentProfile::native())
    };
    Ok(Engine::new_with_profile(7, size, limits, profile))
}

pub(super) struct LoadedRecovery {
    pub origin: RecoveryOrigin,
    pub image: RecoveryImage,
}
fn load(path: PathBuf, capacity: Option<RecoveryGpuCapacity>) -> Result<LoadedRecovery> {
    if !path.is_absolute() || !path.is_file() {
        return Err("Explicit absolute SUTR source file required".into());
    }
    let budget = capacity.map_or_else(
        RecoveryBudget::default,
        RecoveryGpuCapacity::recovery_budget,
    );
    let image = read_recovery(&path, budget)?.ok_or("SUTR source has no durable checkpoint")?;
    finish_loaded(path, image, capacity)
}
#[cfg(feature = "gpu-psd-copy")]
fn load_auto(path: PathBuf) -> Result<LoadedRecovery> {
    use sutu_native_storage::recovery::{read_recovery_admitted, RecoveryError};
    if !path.is_absolute() || !path.is_file() {
        return Err("Explicit absolute SUTR source file required".into());
    }
    let mut selected = None;
    let image = read_recovery_admitted(&path, |head, count| {
        if head.encoding != TileEncoding::GpuRgba16fPremultiplied
            || head.revision >= i64::MAX as u64
        {
            return Err(RecoveryError::Unsupported);
        }
        selected = super::native_capacity::admit(head.size, count)?;
        Ok(selected.map_or_else(
            RecoveryBudget::default,
            RecoveryGpuCapacity::recovery_budget,
        ))
    })?
    .ok_or("SUTR source has no durable checkpoint")?;
    finish_loaded(path, image, selected)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn prepare_auto(
    path: PathBuf,
    ctx: &Context,
    events: &Receiver<Event>,
) -> Result<LoadedRecovery> {
    read_on_worker("native-open", ctx, events, move || load_auto(path))
}
fn finish_loaded(
    path: PathBuf,
    image: RecoveryImage,
    capacity: Option<RecoveryGpuCapacity>,
) -> Result<LoadedRecovery> {
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
        || image.head.revision >= i64::MAX as u64
    {
        return Err(
            "SUTR source requires editable exact GPU F16 recovery and a non-exhausted revision"
                .into(),
        );
    }
    // Fresh independent owner, never reuse the source document ID.
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let mut doc = ((now ^ (u128::from(std::process::id()) << 32)) & (i64::MAX as u128)) as u64;
    if doc == 0 || doc == image.head.document {
        doc = if image.head.document == 1 { 2 } else { 1 };
    }
    let origin = RecoveryOrigin {
        kind: OriginKind::Recovery,
        path,
        head: image.head,
        manifest: image.manifest.clone(),
        document: doc,
        capacity,
        source_tiles: image.tiles.len(),
    };
    Ok(LoadedRecovery { origin, image })
}
/// One blank-surface path, with an optional cold preflight capacity.
#[cfg(feature = "gpu-psd-copy")]
pub(super) unsafe fn start_blank_surface(
    hwnd: std::num::NonZeroIsize,
    extent: [u32; 2],
    interactive: bool,
    capacity: Option<RecoveryGpuCapacity>,
    wakeup: impl Fn() -> bool + Send + 'static,
) -> Result<sutu_native_gpu::GpuWorker> {
    use sutu_native_gpu::GpuWorker;
    if let Some(capacity) = capacity {
        unsafe {
            GpuWorker::start_surface_blank_with_capacity_async(hwnd, extent, interactive, capacity, wakeup)
        }
    } else {
        unsafe { GpuWorker::start_surface_async(hwnd, extent, interactive, wakeup) }
    }
}

/// One surface startup implementation for explicit and automatically admitted
/// recovery roots. The caller owns and pumps the HWND until shutdown.
pub(super) unsafe fn start_restored_surface(
    loaded: LoadedRecovery,
    hwnd: std::num::NonZeroIsize,
    extent: [u32; 2],
    interactive: bool,
    wakeup: impl Fn() -> bool + Send + 'static,
) -> Result<(sutu_native_gpu::GpuWorker, RecoveryOrigin)> {
    use sutu_native_gpu::GpuWorker;
    let doc = loaded.origin.document;
    let worker = if let Some(capacity) = loaded.origin.capacity {
        unsafe {
            GpuWorker::start_surface_restore_with_capacity_async(
                hwnd,
                extent,
                interactive,
                loaded.image,
                doc,
                capacity,
                wakeup,
            )?
        }
    } else {
        unsafe {
            GpuWorker::start_surface_restore_async(
                hwnd,
                extent,
                interactive,
                loaded.image,
                doc,
                RecoveryBudget::default(),
                wakeup,
            )?
        }
    };
    Ok((worker, loaded.origin))
}

pub(super) fn prepare(
    path: PathBuf,
    capacity: Option<RecoveryGpuCapacity>,
    ctx: &Context,
    events: &Receiver<Event>,
) -> Result<LoadedRecovery> {
    read_on_worker("recovery", ctx, events, move || load(path, capacity))
}
/// Startup sources do bounded cold IO off the window-owner thread. This
/// common pump allows cancellation and does not admit document commands.
pub(super) fn read_on_worker<T: Send + 'static>(
    label: &'static str,
    ctx: &Context,
    events: &Receiver<Event>,
    load: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    let (tx, rx) = mpsc::sync_channel(1);
    let handle = thread::Builder::new()
        .name(format!("sutu-{label}-open"))
        .spawn(move || {
            let _ = tx.send(load().map_err(|e| e.to_string()));
        })?;
    loop {
        match rx.try_recv() {
            Ok(result) => {
                handle
                    .join()
                    .map_err(|_| format!("{label} read worker panic"))?;
                return result.map_err(Into::into);
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err(format!("{label} read worker disconnected").into())
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let mut msg = MSG::default();
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        if ctx.overflow.load(Ordering::Acquire) != 0 {
            return Err(format!("{label} startup event overflow").into());
        }
        while let Some(event) = ctx.recv(events) {
            match event {
                Event::Close => {
                    return Err(format!("{label} startup cancelled; source retained").into())
                }
                Event::Timeout => return Err(format!("{label} startup watchdog").into()),
                _ => {}
            }
        }
        thread::sleep(Duration::from_millis(2));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sutu_native_engine::{CanvasSize, DocumentProfile};
    use sutu_native_storage::recovery::RecoveryWriter;
    #[test]
    fn strict_recovery_source_rejects_unrelated_empty_reference_and_exhausted() {
        let mut path = std::env::temp_dir();
        path.push(format!(
            "sutu-recovery-source-tests-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&path).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                for name in ["foreign", "empty", "cpu", "exhausted"] {
                    for suffix in ["", "-wal", "-shm", "-journal"] {
                        let _ = std::fs::remove_file(self.0.join(format!("{name}{suffix}")));
                    }
                }
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let scratch = Scratch(path);
        assert!(load(scratch.0.join("missing"), None).is_err());
        let foreign = scratch.0.join("foreign");
        std::fs::write(&foreign, b"8BPS not a recovery").unwrap();
        assert!(load(foreign.clone(), None).is_err());
        assert_eq!(std::fs::read(&foreign).unwrap(), b"8BPS not a recovery");
        let budget = RecoveryBudget::default();
        let empty = scratch.0.join("empty");
        drop(RecoveryWriter::create(&empty, budget).unwrap());
        let before = std::fs::read(&empty).unwrap();
        assert!(load(empty.clone(), None).is_err());
        assert_eq!(std::fs::read(&empty).unwrap(), before);
        for (name, encoding, revision) in [
            ("cpu", TileEncoding::ReferenceRgba8, 2),
            (
                "exhausted",
                TileEncoding::GpuRgba16fPremultiplied,
                i64::MAX as u64,
            ),
        ] {
            let source = scratch.0.join(name);
            let image = RecoveryImage {
                head: RecoveryHead {
                    document: 17,
                    revision,
                    size: CanvasSize::new(10, 10).unwrap(),
                    encoding,
                    profile: DocumentProfile::native(),
                },
                manifest: LayerManifest::plain(),
                tiles: Default::default(),
            };
            let mut writer = RecoveryWriter::create(&source, budget).unwrap();
            writer.checkpoint(None, &image).unwrap();
            drop(writer);
            let before = std::fs::read(&source).unwrap();
            assert!(load(source.clone(), None).is_err());
            assert_eq!(std::fs::read(&source).unwrap(), before);
            assert_eq!(read_recovery(&source, budget).unwrap(), Some(image));
        }
    }
}
