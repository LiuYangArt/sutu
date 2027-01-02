//! Actual hidden application opening a dense SUTR. Same source immutability,
//! UI owner, GPU surface and recovery path as ordinary restored documents.
use super::{
    lifetime::run as run_application, startup::StartupSource, NativeBrushMode, NativeInputBackend,
    NativePaintMode, Result,
};
use std::{
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::LayerId;
use sutu_native_gpu::RecoveryGpuCapacity;
use sutu_native_storage::recovery::{read_recovery, RecoveryWriter};
struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let dir =
            std::env::temp_dir().join(format!("sutu-dense-window-{}-{nonce}", std::process::id()));
        std::fs::create_dir(&dir)?;
        Ok(Self(dir))
    }
    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        for name in [
            "source.sqlite",
            "new.sqlite",
            "occupied.sqlite",
            "default.sqlite",
            "snapshot.sutr",
            "reopened.sqlite",
        ] {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                let _ = std::fs::remove_file(self.0.join(format!("{name}{suffix}")));
            }
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}
fn same_bytes(path: &Path, reference: &[u8]) -> Result<bool> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    if file.metadata()?.len() != reference.len() as u64 {
        return Ok(false);
    }
    let mut block = vec![0; 1024 * 1024];
    for expected in reference.chunks(block.len()) {
        file.read_exact(&mut block[..expected.len()])?;
        if &block[..expected.len()] != expected {
            return Ok(false);
        }
    }
    Ok(true)
}
fn require(ok: bool, reason: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(reason.into())
    }
}
pub(super) fn run() -> Result<()> {
    run_mode(false)
}
#[cfg(all(test, feature = "gpu-psd-copy"))]
#[test]
#[ignore = "actual dense 8K generated F16 GPU hidden window"]
fn automatic_dense_native_open() {
    run_mode(true).unwrap();
}
fn run_mode(_automatic: bool) -> Result<()> {
    let capacity = RecoveryGpuCapacity::new(1040, 1152).ok_or("invalid dense capacity")?;
    let budget = capacity.recovery_budget();
    let image = sutu_native_gpu::dense_fixture_for_validation()?;
    let scratch = Scratch::new()?;
    let source = scratch.path("source.sqlite");
    let target = scratch.path("new.sqlite");
    let occupied = scratch.path("occupied.sqlite");
    let default_target = scratch.path("default.sqlite");
    let mut writer = RecoveryWriter::create(&source, budget)?;
    writer.checkpoint(None, &image)?;
    drop(writer);
    let source_bytes = std::fs::read(&source)?;
    let mode = NativePaintMode {
        input: NativeInputBackend::Pointer,
        brush: NativeBrushMode::Round,
    };
    std::fs::write(&occupied, b"existing target")?;
    require(
        run_application(
            occupied.clone(),
            true,
            None,
            None,
            Some(StartupSource::Recovery(source.clone(), Some(capacity))),
            None,
            mode.clone(),
        )
        .is_err()
            && std::fs::read(&occupied)? == b"existing target",
        "dense occupied target changed",
    )?;
    let failure = run_application(
        default_target.clone(),
        true,
        None,
        None,
        Some(StartupSource::Recovery(source.clone(), None)),
        None,
        mode.clone(),
    )
    .expect_err("default budget accepted dense source");
    require(
        failure.to_string().contains("Budget") && !default_target.exists(),
        "default open did not specifically reject the recovery budget before destination creation",
    )?;
    println!("PASS default dense open explicitly rejected: {failure}");
    let start = std::time::Instant::now();
    let selected = StartupSource::Recovery(source.clone(), Some(capacity));
    #[cfg(feature = "gpu-psd-copy")]
    let selected = if _automatic {
        StartupSource::RecoveryAuto(source.clone())
    } else {
        selected
    };
    run_application(target.clone(), true, None, None, Some(selected), None, mode)?;
    let elapsed = start.elapsed().as_secs_f64() * 1000.;
    let saved = read_recovery(&target, budget)?.ok_or("dense recovery missing")?;
    require(
        saved.head.document != image.head.document
            && saved.head.revision == image.head.revision + 2
            && saved.head.size == image.head.size
            && saved.head.profile == image.head.profile
            && saved.manifest == image.manifest
            && saved.tiles.len() == image.tiles.len(),
        "dense recovered root identity/geometry/manifest mismatch",
    )?;
    let mut changed = 0;
    for (key, bytes) in &image.tiles {
        let after = saved.tiles.get(key).ok_or("dense tile lost")?;
        if after != bytes {
            require(
                key.layer == LayerId::BASE,
                "dense painting modified non-active layer",
            )?;
            changed += 1;
        }
    }
    require(
        changed > 0 && changed < 32,
        "dense painting did not stay within the expected local tiles",
    )?;
    require(
        same_bytes(&source, &source_bytes)?
            && read_recovery(&source, budget)?.as_ref() == Some(&image),
        "original dense SUTR changed",
    )?;
    println!("PASS dense SUTR hidden actual app: {} tiles, {} modified active tiles, {} unchanged, source byte exact, occupied/default paths protected, fresh document rev{}, elapsed_ms={elapsed:.1}; hidden surface submission not physical Present",saved.tiles.len(),changed,saved.tiles.len()-changed,saved.head.revision);
    Ok(())
}

#[cfg(all(test, feature = "gpu-psd-copy"))]
#[test]
#[ignore = "actual dense native Save As and independent GPU reopen; 520MiB synthetic F16 fixture"]
fn automatic_dense_native_save_and_reopen() {
    use sutu_native_storage::recovery::write_new_native_snapshot;
    let capacity = RecoveryGpuCapacity::new(1040, 1152).unwrap();
    let budget = capacity.recovery_budget();
    let image = sutu_native_gpu::dense_fixture_for_validation().unwrap();
    let scratch = Scratch::new().unwrap();
    let source = scratch.path("source.sqlite");
    let target = scratch.path("new.sqlite");
    let snapshot = scratch.path("snapshot.sutr");
    let reopened = scratch.path("reopened.sqlite");
    let mut writer = RecoveryWriter::create(&source, budget).unwrap();
    writer.checkpoint(None, &image).unwrap();
    drop(writer);
    let before = std::fs::read(&source).unwrap();
    let mode = NativePaintMode {
        input: NativeInputBackend::Pointer,
        brush: NativeBrushMode::Round,
    };
    let start = std::time::Instant::now();
    run_application(
        target.clone(),
        true,
        None,
        None,
        Some(StartupSource::RecoveryAuto(source.clone())),
        Some(snapshot.clone()),
        mode.clone(),
    )
    .unwrap();
    let save_ms = start.elapsed().as_secs_f64() * 1000.;
    let saved = read_recovery(&snapshot, budget).unwrap().unwrap();
    let live = read_recovery(&target, budget).unwrap().unwrap();
    assert_eq!((saved.head.revision, live.head.revision), (2, 3));
    assert_eq!(saved.head.document, live.head.document);
    assert_eq!(saved.head.profile, image.head.profile);
    assert_eq!(saved.head.size, image.head.size);
    assert_eq!(saved.manifest, image.manifest);
    assert_eq!(saved.tiles.len(), 1040);
    assert_eq!(live.tiles.len(), 1040);
    assert_ne!(saved.tiles, live.tiles);
    for (key, raw) in &image.tiles {
        if key.layer != LayerId::BASE {
            assert_eq!(saved.tiles.get(key), Some(raw));
            assert_eq!(live.tiles.get(key), Some(raw));
        }
    }
    assert!(same_bytes(&source, &before).unwrap());
    let snapshot_bytes = std::fs::read(&snapshot).unwrap();
    // Automatic normal Open consumes its own bounded exact user snapshot, not
    // the old internal recovery destination or a quantized format.
    let start = std::time::Instant::now();
    run_application(
        reopened.clone(),
        true,
        None,
        None,
        Some(StartupSource::RecoveryAuto(snapshot.clone())),
        None,
        mode,
    )
    .unwrap();
    let reopen_ms = start.elapsed().as_secs_f64() * 1000.;
    let after = read_recovery(&reopened, budget).unwrap().unwrap();
    assert_eq!(after.head.revision, 4);
    assert_ne!(after.head.document, saved.head.document);
    assert_eq!(after.head.profile, saved.head.profile);
    assert_eq!(after.manifest, saved.manifest);
    assert_eq!(after.tiles.len(), saved.tiles.len());
    for (key, raw) in &saved.tiles {
        if key.layer != LayerId::BASE {
            assert_eq!(after.tiles.get(key), Some(raw));
        }
    }
    assert!(same_bytes(&snapshot, &snapshot_bytes).unwrap());
    assert!(same_bytes(&source, &before).unwrap());
    for path in [&source, &snapshot] {
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut side = path.as_os_str().to_os_string();
            side.push(suffix);
            assert!(!Path::new(&side).exists());
        }
    }
    assert!(write_new_native_snapshot(&snapshot, &saved, budget).is_err());
    assert!(same_bytes(&snapshot, &snapshot_bytes).unwrap());
    println!("PASS dense actual auto Open -> exact SUTR Save As rev2, live rev3 newer unsaved, fresh auto Open rev4; 1040 tiles, both originals exact, save workflow ms={save_ms:.1}, reopen workflow ms={reopen_ms:.1}; diagnostic includes independent full oracle and synthetic input");
}
