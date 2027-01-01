//! Same-directory staged no-replace interchange publication.
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

#[derive(Debug, Eq, PartialEq)]
pub struct RasterCopyReceipt {
    pub bytes: usize,
    /// Once the link succeeds, report success even if staging cleanup fails.
    pub retained_staging: Option<PathBuf>,
}
static NEXT: AtomicU64 = AtomicU64::new(0);
pub(crate) fn publish_staged(tmp: &Path, path: &Path) -> io::Result<()> {
    fs::hard_link(tmp, path)
}
pub(crate) fn publish_new_raster(path: &Path, bytes: &[u8]) -> io::Result<RasterCopyReceipt> {
    match path.symlink_metadata() {
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "compatibility destination already exists",
            ))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".sutu-raster-copy-{}-{id}.tmp", std::process::id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let stage = (|| -> io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        publish_staged(&tmp, path)
    })();
    if let Err(error) = stage {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    let retained_staging = fs::remove_file(&tmp).err().map(|_| tmp);
    Ok(RasterCopyReceipt {
        bytes: bytes.len(),
        retained_staging,
    })
}
