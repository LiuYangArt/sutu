//! Read-only exact native ORA source. Legacy permissive decode is not used.
use crate::StorageError;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};
use sutu_core_formats::NativeOraLayer;
use sutu_native_engine::{CanvasSize, LayerId, LayerInfo, LayerManifest};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OraSource {
    path: PathBuf,
    bytes: usize,
    digest: [u8; 32],
}
impl OraSource {
    pub fn revalidate_original(&self, file_budget: usize) -> Result<(), StorageError> {
        let bytes = read_regular(&self.path, file_budget)?;
        if bytes.len() != self.bytes || digest(&bytes) != self.digest {
            return Err(StorageError::Unsupported);
        }
        Ok(())
    }
}
fn digest(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}
fn read_regular(path: &Path, budget: usize) -> Result<Vec<u8>, StorageError> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("ora"))
    {
        return Err(StorageError::Unsupported);
    }
    let entry = fs::symlink_metadata(path)?;
    if !entry.is_file() || entry.file_type().is_symlink() {
        return Err(StorageError::Unsupported);
    }
    let file = File::open(path)?;
    let before = file.metadata()?;
    if before.len() > budget as u64 {
        return Err(StorageError::Budget);
    }
    let mut bytes = Vec::new();
    file.take((budget as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    let after = fs::symlink_metadata(path)?;
    if bytes.len() > budget
        || before.len() != bytes.len() as u64
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || !after.is_file()
        || after.file_type().is_symlink()
    {
        return Err(StorageError::Unsupported);
    }
    Ok(bytes)
}
#[derive(Debug)]
pub struct ImportedRasterOra {
    pub source: OraSource,
    pub size: CanvasSize,
    pub dpi: u32,
    pub layers: Vec<NativeOraLayer>,
}
impl ImportedRasterOra {
    pub fn native_manifest(&self) -> Result<LayerManifest, StorageError> {
        let layers = self
            .layers
            .iter()
            .enumerate()
            .map(|(i, l)| {
                Ok(LayerInfo {
                    blend: sutu_native_engine::LayerBlend::Normal,
                    id: LayerId::from_raw(i as u64 + 1)?,
                    name: l.name.clone(),
                    opacity: l.opacity,
                    visible: l.visible,
                    locked: l.locked,
                })
            })
            .collect::<Result<Vec<_>, StorageError>>()?;
        let active = layers
            .iter()
            .rev()
            .find(|l| l.visible && !l.locked)
            .or_else(|| layers.last())
            .ok_or(StorageError::Unsupported)?
            .id;
        let manifest = LayerManifest {
            pixel_selection: Default::default(),
            next_layer: layers.len() as u64 + 1,
            active,
            layers,
        };
        manifest.validate()?;
        Ok(manifest)
    }
}
pub fn open_native_raster_ora(
    path: &Path,
    file_budget: usize,
    rgba_budget: usize,
) -> Result<ImportedRasterOra, StorageError> {
    let bytes = read_regular(path, file_budget)?;
    let parsed = sutu_core_formats::read_native_raster_ora(&bytes, rgba_budget)?;
    let source = OraSource {
        path: path.to_owned(),
        bytes: bytes.len(),
        digest: digest(&bytes),
    };
    drop(bytes);
    source.revalidate_original(file_budget)?;
    let opened = ImportedRasterOra {
        source,
        size: CanvasSize::new(parsed.width, parsed.height)?,
        dpi: parsed.dpi,
        layers: parsed.layers,
    };
    opened.native_manifest()?;
    Ok(opened)
}

/// Explicit new 8-bit compatibility copy. Never marks a native F16
/// document saved, replaces a source, or accepts a relative destination.
pub fn write_new_ora_raster_copy(
    path: &Path,
    ora: &sutu_core_formats::NativeRasterOra,
    file_budget: usize,
    rgba_budget: usize,
) -> Result<crate::RasterCopyReceipt, StorageError> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("ora"))
    {
        return Err(StorageError::Unsupported);
    }
    if path.symlink_metadata().is_ok() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "ORA target already exists",
        )
        .into());
    }
    let bytes = sutu_core_formats::write_native_raster_ora(ora, file_budget, rgba_budget)?;
    Ok(crate::copy_publish::publish_new_raster(path, &bytes)?)
}
