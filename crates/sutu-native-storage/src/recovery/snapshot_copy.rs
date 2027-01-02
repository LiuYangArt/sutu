//! Publish an explicit, exact editable SUTR snapshot to a fresh path. Never
//! replace a current file, adopt a foreign WAL, or export a quantized image.
use super::{
    read_recovery, RecoveryBudget, RecoveryError, RecoveryHead, RecoveryImage, RecoveryResult,
    RecoveryWriter, TileEncoding,
};
use std::{
    fs::{self, OpenOptions},
    io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
static NEXT: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Eq, PartialEq)]
pub struct NativeSnapshotReceipt {
    pub head: RecoveryHead,
    pub bytes: u64,
    pub retained_staging: Option<PathBuf>,
}

fn sidecars_absent(path: &Path) -> RecoveryResult<()> {
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut side = path.as_os_str().to_os_string();
        side.push(suffix);
        match fs::symlink_metadata(side) {
            Ok(_) => return Err(RecoveryError::Conflict),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
fn validate_target(path: &Path) -> RecoveryResult<()> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|x| x.to_str())
            .is_some_and(|x| x.eq_ignore_ascii_case("sutr"))
        || !path.parent().is_some_and(Path::is_dir)
    {
        return Err(RecoveryError::Invalid);
    }
    RecoveryWriter::validate_new_path(path)
}
fn retained_error(stage: &Path, error: RecoveryError) -> RecoveryError {
    RecoveryError::Io(io::Error::other(format!(
        "snapshot staging retained at {}: {error}",
        stage.display()
    )))
}

/// Only a declared native GPU root can be reopened by the native application.
/// All metadata, sparse tiles and their exact F16 bits are retained.
pub fn write_new_native_snapshot(
    path: &Path,
    image: &RecoveryImage,
    budget: RecoveryBudget,
) -> RecoveryResult<NativeSnapshotReceipt> {
    publish(path, image, budget, || Ok(()))
}
fn publish(
    path: &Path,
    image: &RecoveryImage,
    budget: RecoveryBudget,
    before_link: impl FnOnce() -> RecoveryResult<()>,
) -> RecoveryResult<NativeSnapshotReceipt> {
    validate_target(path)?;
    if image.head.encoding != TileEncoding::GpuRgba16fPremultiplied {
        return Err(RecoveryError::Unsupported);
    }
    image.validate(budget)?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let stage = path.with_file_name(format!(
        ".sutu-native-copy-{}-{nonce}-{id}.tmp",
        std::process::id()
    ));
    RecoveryWriter::validate_new_path(&stage)?;
    // Reserve the name atomically before owning anything there. On a
    // collision do not clean up somebody else's file.
    drop(
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&stage)?,
    );
    let publication = (|| -> RecoveryResult<(RecoveryHead, u64)> {
        let head = super::sqlite::write_closed_snapshot(&stage, budget, image)?;
        sidecars_absent(&stage)?;
        let reopened = read_recovery(&stage, budget)?.ok_or(RecoveryError::Corrupt)?;
        if reopened != *image || head != image.head {
            return Err(RecoveryError::Corrupt);
        }
        drop(reopened);
        sidecars_absent(&stage)?;
        let file = OpenOptions::new().write(true).open(&stage)?;
        file.sync_all()?;
        let bytes = file.metadata()?.len();
        drop(file);
        // Never a check-then-replace. The no-replace hard link is the
        // publication, with all SQLite work already closed and verified.
        validate_target(path)?;
        before_link()?;
        fs::hard_link(&stage, path)?;
        Ok((head, bytes))
    })();
    let (head, bytes) = match publication {
        Ok(receipt) => receipt,
        Err(error) => {
            if sidecars_absent(&stage).is_err() || fs::remove_file(&stage).is_err() {
                return Err(retained_error(&stage, error));
            }
            return Err(error);
        }
    };
    // A sidecar race cannot overwrite another file, but it can leave a
    // newly published snapshot alongside a foreign sidecar. Never open it
    // or report a saved receipt. A retained stage is only a hard-link alias,
    // not an independent backup.
    let sidecars = sidecars_absent(path);
    let retained_staging = fs::remove_file(&stage).err().map(|_| stage);
    if let Err(error) = sidecars {
        return Err(RecoveryError::Io(io::Error::other(format!(
            "snapshot published at {} but sidecar conflict; retained, not marked saved: {error}; residual staging alias {retained_staging:?}",path.display()
        ))));
    }
    Ok(NativeSnapshotReceipt {
        head,
        bytes,
        retained_staging,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use sutu_native_engine::{CanvasSize, DocumentProfile, LayerManifest, LayerTileKey, TileCoord};
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("sutu-native-copy-test-{}-{id}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn target(&self) -> PathBuf {
            self.0.join("user-copy.sutr")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            for name in [
                "user-copy.sutr",
                "user-copy.sutr-wal",
                "user-copy.sutr-shm",
                "user-copy.sutr-journal",
            ] {
                let _ = fs::remove_file(self.0.join(name));
            }
            let _ = fs::remove_dir(&self.0);
        }
    }
    fn image() -> RecoveryImage {
        let head = RecoveryHead {
            document: 24,
            revision: 18,
            size: CanvasSize::new(520, 260).unwrap(),
            encoding: TileEncoding::GpuRgba16fPremultiplied,
            profile: DocumentProfile::native(),
        };
        let mut tile = vec![0; head.encoding.tile_bytes()];
        // Distinct exact half-float bit patterns; no RGBA8 conversion.
        tile[..8].copy_from_slice(&[1, 0x34, 2, 0x38, 3, 0x3a, 0, 0x3c]);
        RecoveryImage {
            head,
            manifest: LayerManifest::plain(),
            tiles: BTreeMap::from([(LayerTileKey::base(TileCoord(0, 0)), tile)]),
        }
    }
    #[test]
    fn standalone_exact_snapshot_never_replaces_target() {
        let f = Fixture::new();
        let path = f.target();
        let image = image();
        let receipt = write_new_native_snapshot(&path, &image, RecoveryBudget::default()).unwrap();
        assert_eq!(receipt.head, image.head);
        assert_eq!(receipt.bytes, fs::metadata(&path).unwrap().len());
        assert!(receipt.retained_staging.is_none());
        assert_eq!(
            read_recovery(&path, RecoveryBudget::default())
                .unwrap()
                .unwrap(),
            image
        );
        sidecars_absent(&path).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(write_new_native_snapshot(&path, &image, RecoveryBudget::default()).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
    }
    #[test]
    fn competing_writer_child() {
        let Some(dir) = std::env::var_os("SUTU_SNAPSHOT_COPY_RACE_DIR") else {
            return;
        };
        let dir = PathBuf::from(dir);
        assert_eq!(dir.parent(), Some(std::env::temp_dir().as_path()));
        assert!(dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("sutu-native-copy-test-"));
        let suffix = std::env::var("SUTU_SNAPSHOT_COPY_RACE_SUFFIX").unwrap();
        assert!(matches!(suffix.as_str(), "" | "-wal" | "-shm" | "-journal"));
        fs::write(dir.join(format!("user-copy.sutr{suffix}")), b"external").unwrap();
    }
    #[test]
    fn late_target_and_sidecar_collisions_preserve_external_state() {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let f = Fixture::new();
            let path = f.target();
            let collision = f.0.join(format!("user-copy.sutr{suffix}"));
            let result = publish(&path, &image(), RecoveryBudget::default(), || {
                // Another process runs after the final path validation.
                let status = std::process::Command::new(std::env::current_exe()?)
                    .args([
                        "--exact",
                        "recovery::snapshot_copy::tests::competing_writer_child",
                        "--nocapture",
                    ])
                    .env("SUTU_SNAPSHOT_COPY_RACE_DIR", &f.0)
                    .env("SUTU_SNAPSHOT_COPY_RACE_SUFFIX", suffix)
                    .status()?;
                assert!(status.success());
                Ok(())
            });
            assert!(result.is_err());
            assert_eq!(fs::read(&collision).unwrap(), b"external");
            if suffix.is_empty() {
                assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
            } else {
                // The new file was linked, but never marked saved or
                // opened with an untrusted sidecar. Removing the test-owned
                // sentinel lets us independently verify the complete file.
                assert_eq!(fs::read_dir(&f.0).unwrap().count(), 2);
                fs::remove_file(&collision).unwrap();
                assert_eq!(
                    read_recovery(&path, RecoveryBudget::default())
                        .unwrap()
                        .unwrap(),
                    image()
                );
            }
        }
    }
    #[test]
    fn preexisting_sidecar_stops_before_staging() {
        let f = Fixture::new();
        let path = f.target();
        let conflict = f.0.join("user-copy.sutr-wal");
        fs::write(&conflict, b"other session").unwrap();
        assert!(write_new_native_snapshot(&path, &image(), RecoveryBudget::default()).is_err());
        assert!(!path.exists());
        assert_eq!(fs::read(&conflict).unwrap(), b"other session");
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 1);
    }

    #[test]
    fn invalid_budget_and_writer_failure_publish_no_file() {
        let f = Fixture::new();
        let path = f.target();
        assert!(write_new_native_snapshot(
            &path,
            &image(),
            RecoveryBudget {
                max_tiles: 0,
                max_raw_bytes: 0
            }
        )
        .is_err());
        assert!(publish(&path, &image(), RecoveryBudget::default(), || Err(
            RecoveryError::Conflict
        ))
        .is_err());
        assert_eq!(fs::read_dir(&f.0).unwrap().count(), 0);
    }
}
