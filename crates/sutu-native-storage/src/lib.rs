//! First native cold-path adapter. This supports generated, simple one-layer
//! RGBA8 ORA documents only; it does not implement .sutu recovery or overwrite.

use std::{error::Error, fmt, fs, io::Write, path::Path};
use sutu_core_formats::{
    load_project_core_from_bytes, save_project_core_to_bytes, FileFormat, LayerDataCore,
    LayerRasterPayloadCore, ProjectDataCore, ProjectFlattenedRasterPayloadCore,
};
use sutu_native_engine::{CanvasSize, Snapshot};

#[derive(Debug)]
pub enum StorageError {
    Format(sutu_core_formats::CoreError),
    Engine(sutu_native_engine::EngineError),
    Unsupported,
    Budget,
    Io(std::io::Error),
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl Error for StorageError {}
impl From<sutu_core_formats::CoreError> for StorageError {
    fn from(value: sutu_core_formats::CoreError) -> Self {
        Self::Format(value)
    }
}
impl From<sutu_native_engine::EngineError> for StorageError {
    fn from(value: sutu_native_engine::EngineError) -> Self {
        Self::Engine(value)
    }
}
impl From<std::io::Error> for StorageError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

/// Encode only a frozen root, not mutable engine state.
pub fn encode_ora(snapshot: &Snapshot, byte_budget: usize) -> Result<Vec<u8>, StorageError> {
    let size = snapshot.size();
    let pixels = snapshot.rgba8(byte_budget)?;
    let raster = lz4_flex::compress_prepend_size(&pixels);
    let project = ProjectDataCore {
        width: size.width(),
        height: size.height(),
        dpi: 72,
        layers: vec![LayerDataCore {
            id: "raster-1".into(),
            name: "Layer 1".into(),
            layer_type: "raster".into(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".into(),
            is_background: Some(false),
            offset_x: 0,
            offset_y: 0,
            raster_payload: Some(LayerRasterPayloadCore {
                rgba_bytes: raster.clone(),
                rgba_width: size.width(),
                rgba_height: size.height(),
                rgba_codec: "raw_rgba_lz4".into(),
                offset_x: 0,
                offset_y: 0,
            }),
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        }],
        flattened_raster_payload: Some(ProjectFlattenedRasterPayloadCore {
            rgba_bytes: raster,
            rgba_width: size.width(),
            rgba_height: size.height(),
            rgba_codec: "raw_rgba_lz4".into(),
        }),
        flattened_png_bytes: None,
        thumbnail_png_bytes: None,
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: None,
    };
    Ok(save_project_core_to_bytes(FileFormat::Ora, &project)?)
}

/// This initial adapter deliberately refuses unsupported layer semantics.
/// The shared format parser runs before this check; do not expose untrusted
/// arbitrary archives through this reference path until decode budgeting exists.
pub fn decode_ora(
    document: u64,
    bytes: &[u8],
    byte_budget: usize,
    tile_budget: usize,
) -> Result<Snapshot, StorageError> {
    if bytes.len() > byte_budget {
        return Err(StorageError::Budget);
    }
    let project = load_project_core_from_bytes(bytes, Some("native.ora"))?;
    let size = CanvasSize::new(project.width, project.height)?;
    let expected = (size.width() as usize)
        .checked_mul(size.height() as usize)
        .and_then(|n| n.checked_mul(4))
        .filter(|n| *n <= byte_budget)
        .ok_or(StorageError::Budget)?;
    let [layer] = project.layers.as_slice() else {
        return Err(StorageError::Unsupported);
    };
    if layer.layer_type != "raster"
        || !layer.visible
        || layer.locked
        || layer.opacity != 1.0
        || layer.blend_mode != "normal"
    {
        return Err(StorageError::Unsupported);
    }
    let data = layer
        .raster_payload
        .as_ref()
        .ok_or(StorageError::Unsupported)?;
    if layer.offset_x != 0
        || layer.offset_y != 0
        || data.offset_x != 0
        || data.offset_y != 0
        || data.rgba_width != size.width()
        || data.rgba_height != size.height()
    {
        return Err(StorageError::Unsupported);
    }
    let pixels = match data.rgba_codec.as_str() {
        "raw_rgba" if data.rgba_bytes.len() == expected => data.rgba_bytes.clone(),
        "raw_rgba_lz4" => {
            let size = data
                .rgba_bytes
                .get(..4)
                .and_then(|b| b.try_into().ok())
                .map(u32::from_le_bytes)
                .ok_or(StorageError::Unsupported)? as usize;
            if size != expected {
                return Err(StorageError::Unsupported);
            }
            lz4_flex::decompress_size_prepended(&data.rgba_bytes)
                .map_err(|_| StorageError::Unsupported)?
        }
        _ => return Err(StorageError::Unsupported),
    };
    Ok(Snapshot::from_rgba8(document, size, &pixels, tile_budget)?)
}

/// A non-destructive fixture write. Never replace an existing file. This is
/// not a production save protocol or a crash-safe .sutu implementation.
pub fn write_new_ora(
    path: &Path,
    snapshot: &Snapshot,
    byte_budget: usize,
) -> Result<(), StorageError> {
    let data = encode_ora(snapshot, byte_budget)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(&data)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(feature = "recovery")]
pub mod recovery;
