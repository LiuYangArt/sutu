//! Explicit one-layer RGBA8 PSD compatibility copy. This path must not
//! advertise arbitrary source PSD preservation or a full-precision document save.
use std::{
    fmt,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use sutu_core_formats::{
    load_project_core_from_bytes, save_project_core_to_bytes, CoreError, FileFormat,
};
use sutu_native_engine::{CanvasSize, Snapshot};
#[derive(Debug)]
pub enum PsdCopyError {
    Budget,
    Format(CoreError),
    Engine(sutu_native_engine::EngineError),
    Io(io::Error),
    InvalidExtension,
    Verification,
}
impl fmt::Display for PsdCopyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for PsdCopyError {}
impl From<io::Error> for PsdCopyError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}
pub fn encode_psd_rgba8_copy(
    size: CanvasSize,
    rgba: &[u8],
    byte_budget: usize,
) -> Result<Vec<u8>, PsdCopyError> {
    let project =
        crate::flat_project::one_layer(size, rgba, byte_budget).ok_or(PsdCopyError::Budget)?;
    let bytes =
        save_project_core_to_bytes(FileFormat::Psd, &project).map_err(PsdCopyError::Format)?;
    if bytes.len() > byte_budget {
        return Err(PsdCopyError::Budget);
    }
    // The data was generated locally by our codec, not an arbitrary user PSD.
    // Verify the staged byte representation before publishing a new file.
    let check = load_project_core_from_bytes(&bytes, Some("compatibility.psd"))
        .map_err(PsdCopyError::Format)?;
    if check.width != size.width() || check.height != size.height() || check.layers.len() != 1 {
        return Err(PsdCopyError::Verification);
    }
    let layer_meta = &check.layers[0];
    if layer_meta.layer_type != "raster"
        || layer_meta.opacity != 1.0
        || !layer_meta.visible
        || layer_meta.locked
        || layer_meta.blend_mode != "normal"
    {
        return Err(PsdCopyError::Verification);
    }
    let layer = layer_meta
        .raster_payload
        .as_ref()
        .ok_or(PsdCopyError::Verification)?;
    // The shared PSD codec may crop sparse layers or encode an empty layer
    // as a single transparent pixel. Reconstruct coordinates, not dimensions.
    let x = u32::try_from(layer.offset_x).map_err(|_| PsdCopyError::Verification)?;
    let y = u32::try_from(layer.offset_y).map_err(|_| PsdCopyError::Verification)?;
    let right = x
        .checked_add(layer.rgba_width)
        .filter(|&v| v <= size.width())
        .ok_or(PsdCopyError::Verification)?;
    let bottom = y
        .checked_add(layer.rgba_height)
        .filter(|&v| v <= size.height())
        .ok_or(PsdCopyError::Verification)?;
    let cropped_len = (layer.rgba_width as usize)
        .checked_mul(layer.rgba_height as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|&n| n <= rgba.len())
        .ok_or(PsdCopyError::Verification)?;
    let decoded = match layer.rgba_codec.as_str() {
        "raw_rgba" if layer.rgba_bytes.len() == cropped_len => layer.rgba_bytes.clone(),
        "raw_rgba_lz4" => {
            let n = layer
                .rgba_bytes
                .get(..4)
                .and_then(|v| v.try_into().ok())
                .map(u32::from_le_bytes)
                .ok_or(PsdCopyError::Verification)? as usize;
            if n != cropped_len {
                return Err(PsdCopyError::Verification);
            }
            lz4_flex::decompress_size_prepended(&layer.rgba_bytes)
                .map_err(|_| PsdCopyError::Verification)?
        }
        _ => return Err(PsdCopyError::Verification),
    };
    if decoded.len() != cropped_len {
        return Err(PsdCopyError::Verification);
    }
    for row in 0..size.height() {
        for col in 0..size.width() {
            let i = (row as usize * size.width() as usize + col as usize) * 4;
            let expected = &rgba[i..i + 4];
            if (x..right).contains(&col) && (y..bottom).contains(&row) {
                let j = ((row - y) as usize * layer.rgba_width as usize + (col - x) as usize) * 4;
                if &decoded[j..j + 4] != expected {
                    return Err(PsdCopyError::Verification);
                }
            } else if expected != [0; 4] {
                return Err(PsdCopyError::Verification);
            }
        }
    }
    Ok(bytes)
}
#[derive(Debug, Eq, PartialEq)]
pub struct PsdCopyReceipt {
    pub bytes: usize,
    /// A successful link must not be reported as failure solely because the
    /// staging name could not be removed. The full written copy is available.
    pub retained_staging: Option<PathBuf>,
}
static NEXT: AtomicU64 = AtomicU64::new(0);
fn publish_staged(tmp: &Path, path: &Path) -> io::Result<()> {
    fs::hard_link(tmp, path)
}
fn publish_new(path: &Path, bytes: &[u8]) -> Result<PsdCopyReceipt, PsdCopyError> {
    if !path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("psd"))
    {
        return Err(PsdCopyError::InvalidExtension);
    }
    if path.symlink_metadata().is_ok() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "PSD compatibility destination already exists",
        )
        .into());
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".sutu-psd-copy-{}-{id}.tmp", std::process::id()));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let stage = (|| -> io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // Same-directory atomic no-replace publication. If hard links are not
        // supported (some volumes), fail closed rather than overwrite a file.
        publish_staged(&tmp, path)
    })();
    if let Err(error) = stage {
        let _ = fs::remove_file(&tmp);
        return Err(error.into());
    }
    let retained_staging = fs::remove_file(&tmp).err().map(|_| tmp);
    Ok(PsdCopyReceipt {
        bytes: bytes.len(),
        retained_staging,
    })
}
/// Only an explicit compatibility file, not a durable exact root or Save receipt.
pub fn write_new_psd_rgba8_copy(
    path: &Path,
    size: CanvasSize,
    rgba: &[u8],
    byte_budget: usize,
) -> Result<PsdCopyReceipt, PsdCopyError> {
    let bytes = encode_psd_rgba8_copy(size, rgba, byte_budget)?;
    publish_new(path, &bytes)
}
pub fn write_new_psd_reference_copy(
    path: &Path,
    snapshot: &Snapshot,
    byte_budget: usize,
) -> Result<PsdCopyReceipt, PsdCopyError> {
    let rgba = snapshot.rgba8(byte_budget).map_err(PsdCopyError::Engine)?;
    write_new_psd_rgba8_copy(path, snapshot.size(), &rgba, byte_budget)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};
    use sutu_core_formats::load_project_core_from_path;
    #[test]
    fn compatibility_psd_has_editable_layer_and_never_overwrites_existing_target() {
        let dir = std::env::temp_dir().join(format!(
            "sutu-native-psd-copy-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("art.psd");
        let size = CanvasSize::new(2, 2).unwrap();
        let pixels = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 0, 0, 0, 0];
        assert!(matches!(
            encode_psd_rgba8_copy(size, &pixels, 15),
            Err(PsdCopyError::Budget)
        ));
        assert!(matches!(
            encode_psd_rgba8_copy(size, &pixels[..12], 4096),
            Err(PsdCopyError::Budget)
        ));
        assert!(encode_psd_rgba8_copy(size, &[0; 16], 4096).is_ok());
        let mut sparse = [0; 16];
        sparse[12..].copy_from_slice(&[17, 29, 31, 128]);
        assert!(encode_psd_rgba8_copy(size, &sparse, 4096).is_ok());
        let receipt = write_new_psd_rgba8_copy(&path, size, &pixels, 4096).unwrap();
        assert_eq!(receipt.retained_staging, None);
        assert_eq!(receipt.bytes as u64, fs::metadata(&path).unwrap().len());
        let project = load_project_core_from_path(&path).unwrap();
        assert_eq!((project.width, project.height), (2, 2));
        assert_eq!(project.layers.len(), 1);
        let layer = project.layers[0].raster_payload.as_ref().unwrap();
        let decoded = match layer.rgba_codec.as_str() {
            "raw_rgba" => layer.rgba_bytes.clone(),
            "raw_rgba_lz4" => lz4_flex::decompress_size_prepended(&layer.rgba_bytes).unwrap(),
            other => panic!("unexpected {other}"),
        };
        assert_eq!(decoded, pixels);
        let before = fs::read(&path).unwrap();
        assert!(
            matches!(write_new_psd_rgba8_copy(&path,size,&[0;16],4096),Err(PsdCopyError::Io(error)) if error.kind()==io::ErrorKind::AlreadyExists)
        );
        assert_eq!(fs::read(&path).unwrap(), before);
        // Hard-link publication itself must refuse another process's destination.
        let collision = dir.join("collision.psd");
        fs::write(&collision, b"external").unwrap();
        let staged = dir.join("staged.tmp");
        fs::write(&staged, b"replacement").unwrap();
        assert!(publish_staged(&staged, &collision).is_err());
        assert_eq!(fs::read(&staged).unwrap(), b"replacement");
        fs::remove_file(&staged).unwrap();
        assert!(publish_new(&collision, b"replacement").is_err());
        assert_eq!(fs::read(&collision).unwrap(), b"external");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_file(&path).unwrap();
        fs::remove_file(&collision).unwrap();
        fs::remove_dir(&dir).unwrap();
    }
}
