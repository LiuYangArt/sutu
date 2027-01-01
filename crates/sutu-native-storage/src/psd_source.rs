//! A read-only one-layer PSD source. The original path is never written.
//! Its exact byte fingerprint is carried forward to a future guarded Save.
use sha2::{Digest, Sha256};
use std::{
    fmt,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use sutu_core_formats::{read_native_single_layer_psd, CoreError};
use sutu_native_engine::CanvasSize;

#[derive(Debug)]
pub enum PsdOpenError {
    Budget,
    Io(io::Error),
    Format(CoreError),
    InvalidSource,
    SourceChanged,
}
impl fmt::Display for PsdOpenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for PsdOpenError {}
impl From<io::Error> for PsdOpenError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PsdSource {
    path: PathBuf,
    bytes: usize,
    digest: [u8; 32],
}
impl PsdSource {
    pub(crate) fn from_written(
        path: &Path,
        encoded: &[u8],
        budget: usize,
    ) -> Result<Self, PsdOpenError> {
        let source = Self {
            path: path.to_path_buf(),
            bytes: encoded.len(),
            digest: digest(encoded),
        };
        source.revalidate_original(budget)?;
        Ok(source)
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn revalidate_original(&self, file_budget: usize) -> Result<(), PsdOpenError> {
        let bytes = read_regular_file(&self.path, file_budget)?;
        if self.bytes != bytes.len() || self.digest != digest(&bytes) {
            return Err(PsdOpenError::SourceChanged);
        }
        Ok(())
    }
}
#[derive(Debug)]
pub struct ImportedPsd {
    pub source: PsdSource,
    pub size: CanvasSize,
    pub dpi: u32,
    pub layer_name: String,
    pub rgba8: Vec<u8>,
}
fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
fn read_regular_file(path: &Path, budget: usize) -> Result<Vec<u8>, PsdOpenError> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("psd"))
    {
        return Err(PsdOpenError::InvalidSource);
    }
    let entry = fs::symlink_metadata(path)?;
    if !entry.is_file() || entry.file_type().is_symlink() {
        return Err(PsdOpenError::InvalidSource);
    }
    let file = File::open(path)?;
    let before = file.metadata()?;
    if before.len() > budget as u64 {
        return Err(PsdOpenError::Budget);
    }
    let mut bytes = Vec::new();
    file.take((budget as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > budget {
        return Err(PsdOpenError::Budget);
    }
    let after = fs::symlink_metadata(path)?;
    if before.len() != bytes.len() as u64
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || after.file_type().is_symlink()
    {
        return Err(PsdOpenError::SourceChanged);
    }
    Ok(bytes)
}
/// Conservative editable import for the known single-layer 8-bit writer
/// subset. A different file format, extra metadata, unsupported layer or
/// mismatched composite is an explicit failure; there is no flatten fallback.
pub fn open_native_single_layer_psd(
    path: &Path,
    file_budget: usize,
    rgba_budget: usize,
) -> Result<ImportedPsd, PsdOpenError> {
    let bytes = read_regular_file(path, file_budget)?;
    let parsed = read_native_single_layer_psd(&bytes, rgba_budget).map_err(PsdOpenError::Format)?;
    let size = CanvasSize::new(parsed.width, parsed.height).map_err(|_| PsdOpenError::Budget)?;
    let source = PsdSource {
        path: path.to_path_buf(),
        bytes: bytes.len(),
        digest: digest(&bytes),
    };
    drop(bytes);
    source.revalidate_original(file_budget)?;
    Ok(ImportedPsd {
        source,
        size,
        dpi: parsed.dpi,
        layer_name: parsed.layer_name,
        rgba8: parsed.rgba8,
    })
}

/// Strict native editable normal raster PSD read. The caller receives bottom to
/// top layers, not a flattened image. Unknown semantics fail before GPU import.
#[derive(Debug)]
pub struct ImportedRasterPsd {
    pub source: PsdSource,
    pub size: CanvasSize,
    pub dpi: u32,
    pub layers: Vec<sutu_core_formats::NativeRasterLayer>,
}
pub fn open_native_raster_psd(
    path: &Path,
    file_budget: usize,
    rgba_budget: usize,
) -> Result<ImportedRasterPsd, PsdOpenError> {
    let bytes = read_regular_file(path, file_budget)?;
    let parsed = sutu_core_formats::read_native_raster_psd(&bytes, rgba_budget)
        .map_err(PsdOpenError::Format)?;
    let size = CanvasSize::new(parsed.width, parsed.height).map_err(|_| PsdOpenError::Budget)?;
    let source = PsdSource {
        path: path.to_path_buf(),
        bytes: bytes.len(),
        digest: digest(&bytes),
    };
    drop(bytes);
    source.revalidate_original(file_budget)?;
    Ok(ImportedRasterPsd {
        source,
        size,
        dpi: parsed.dpi,
        layers: parsed.layers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write_new_psd_rgba8_copy;
    use std::time::{SystemTime, UNIX_EPOCH};
    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "sutu-native-psd-source-{}-{now}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            for f in [
                "source.psd",
                "multi.psd",
                "mismatch.psd",
                "depth.psd",
                "named.psd",
            ] {
                let _ = fs::remove_file(self.0.join(f));
            }
            let _ = fs::remove_dir(&self.0);
        }
    }
    #[test]
    fn generated_psd_read_only_roundtrip_rejects_external_change_and_unsupported_documents() {
        let temp = Scratch::new();
        let path = temp.0.join("source.psd");
        let size = CanvasSize::new(9, 5).unwrap();
        let mut pixels = vec![0; 9 * 5 * 4];
        pixels[104..108].copy_from_slice(&[17, 35, 230, 128]);
        pixels[176..180].copy_from_slice(&[99, 12, 3, 255]);
        write_new_psd_rgba8_copy(&path, size, &pixels, 65536).unwrap();
        let original = fs::read(&path).unwrap();
        let doc = open_native_single_layer_psd(&path, 65536, 180).unwrap();
        assert_eq!(doc.size, size);
        assert_eq!(doc.rgba8, pixels);
        assert_eq!(doc.dpi, 72);
        assert_eq!(doc.layer_name, "Layer 1");
        assert_eq!(fs::read(&path).unwrap(), original);
        doc.source.revalidate_original(65536).unwrap();
        let mut changed = original.clone();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(&path, &changed).unwrap();
        assert!(matches!(
            doc.source.revalidate_original(65536),
            Err(PsdOpenError::SourceChanged)
        ));
        assert_eq!(fs::read(&path).unwrap(), changed);
        let mut project = crate::flat_project::one_layer(size, &pixels, 65536).unwrap();
        project.dpi = 180;
        project.layers[0].name = "Brush 试画".into();
        let encoded = sutu_core_formats::save_project_core_to_bytes(
            sutu_core_formats::FileFormat::Psd,
            &project,
        )
        .unwrap();
        let named = temp.0.join("named.psd");
        fs::write(&named, &encoded).unwrap();
        let doc = open_native_single_layer_psd(&named, 65536, 180).unwrap();
        assert_eq!((doc.dpi, doc.layer_name.as_str()), (180, "Brush 试画"));
        assert_eq!(doc.rgba8, pixels);
        assert!(open_native_single_layer_psd(&named, 65536, 179).is_err());
        let mut depth = encoded.clone();
        depth[23] = 16;
        let path = temp.0.join("depth.psd");
        fs::write(&path, &depth).unwrap();
        assert!(open_native_single_layer_psd(&path, 65536, 180).is_err());
        assert_eq!(fs::read(&path).unwrap(), depth);
        project.layers.push(project.layers[0].clone());
        let path = temp.0.join("multi.psd");
        let multi = sutu_core_formats::save_project_core_to_bytes(
            sutu_core_formats::FileFormat::Psd,
            &project,
        )
        .unwrap();
        fs::write(&path, &multi).unwrap();
        assert!(open_native_single_layer_psd(&path, 65536, 180).is_err());
        assert_eq!(fs::read(&path).unwrap(), multi);
        project.layers.pop();
        project.flattened_raster_payload =
            Some(sutu_core_formats::ProjectFlattenedRasterPayloadCore {
                rgba_bytes: vec![0; 180],
                rgba_width: 9,
                rgba_height: 5,
                rgba_codec: "raw_rgba".into(),
            });
        let mismatch = sutu_core_formats::save_project_core_to_bytes(
            sutu_core_formats::FileFormat::Psd,
            &project,
        )
        .unwrap();
        let path = temp.0.join("mismatch.psd");
        fs::write(&path, &mismatch).unwrap();
        assert!(open_native_single_layer_psd(&path, 65536, 180).is_err());
        assert_eq!(fs::read(&path).unwrap(), mismatch);
    }
}

#[cfg(test)]
mod save_race_tests;
