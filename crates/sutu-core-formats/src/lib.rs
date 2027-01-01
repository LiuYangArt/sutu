#[cfg(feature = "brush-assets")]
pub mod abr;
mod benchmark;
#[cfg(feature = "brush-assets")]
pub mod brush_library_contract;
#[cfg(feature = "brush-assets")]
pub mod brush_library_import;
mod contracts;
mod error;
mod ora;
#[cfg(not(target_arch = "wasm32"))]
mod ora_native;
#[cfg(feature = "brush-assets")]
pub mod pattern;
mod psd;
mod raster_payload;
mod timing;

pub use benchmark::{generate_session_id, BackendBenchmark};
pub use contracts::{
    LayerDataCore, LayerRasterPayloadCore, ProjectDataCore, ProjectFlattenedRasterPayloadCore,
};
pub use error::CoreError;
#[cfg(not(target_arch = "wasm32"))]
pub use ora_native::{
    read_native_raster_ora, write_native_raster_ora, NativeOraLayer, NativeRasterOra,
};
#[cfg(not(target_arch = "wasm32"))]
pub use psd::{
    native_raster_composite, read_native_raster_psd, read_native_single_layer_psd,
    NativeRasterLayer, NativeRasterPsd, NativeSingleLayerPsd,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileFormat {
    Ora,
    Tiff,
    Psd,
}

impl FileFormat {
    pub fn from_path(path: &str) -> Option<Self> {
        let path = path.to_ascii_lowercase();
        if path.ends_with(".ora") {
            Some(Self::Ora)
        } else if path.ends_with(".tiff") || path.ends_with(".tif") {
            Some(Self::Tiff)
        } else if path.ends_with(".psd") {
            Some(Self::Psd)
        } else {
            None
        }
    }

    pub fn from_extension(value: &str) -> Option<Self> {
        let normalized = value.trim().trim_start_matches('.').to_ascii_lowercase();
        match normalized.as_str() {
            "ora" => Some(Self::Ora),
            "psd" => Some(Self::Psd),
            "tif" | "tiff" => Some(Self::Tiff),
            _ => None,
        }
    }

    pub fn extension(&self) -> &'static str {
        match self {
            Self::Ora => "ora",
            Self::Tiff => "tiff",
            Self::Psd => "psd",
        }
    }
}

pub fn detect_project_format(
    bytes: &[u8],
    file_name_hint: Option<&str>,
) -> Result<FileFormat, CoreError> {
    if let Some(hint) = file_name_hint.and_then(FileFormat::from_path) {
        return Ok(hint);
    }
    if bytes.starts_with(b"8BPS") {
        return Ok(FileFormat::Psd);
    }
    if ora::looks_like_ora(bytes) {
        return Ok(FileFormat::Ora);
    }
    Err(CoreError::invalid_file(
        "Unable to detect project format from bytes or file name hint",
    ))
}

pub fn load_project_core_from_bytes(
    bytes: &[u8],
    file_name_hint: Option<&str>,
) -> Result<ProjectDataCore, CoreError> {
    match detect_project_format(bytes, file_name_hint)? {
        FileFormat::Ora => {
            ora::load_ora_project_from_bytes(bytes, file_name_hint.unwrap_or("memory.ora"))
        }
        FileFormat::Psd => {
            psd::load_psd_project_from_bytes(bytes, file_name_hint.unwrap_or("memory.psd"))
        }
        FileFormat::Tiff => Err(CoreError::unsupported_feature(
            "TIFF format is currently disabled",
        )),
    }
}

pub fn save_project_core_to_bytes(
    format: FileFormat,
    project: &ProjectDataCore,
) -> Result<Vec<u8>, CoreError> {
    match format {
        FileFormat::Ora => ora::save_ora_project_to_bytes(project),
        FileFormat::Psd => psd::save_psd_project_to_bytes(project),
        FileFormat::Tiff => Err(CoreError::unsupported_feature(
            "TIFF format is currently disabled",
        )),
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn load_project_core_from_path(path: &std::path::Path) -> Result<ProjectDataCore, CoreError> {
    let path_string = path.to_string_lossy().to_string();
    let bytes = std::fs::read(path)
        .map_err(|err| CoreError::invalid_file(format!("Failed to read project file: {err}")))?;
    let mut project = load_project_core_from_bytes(&bytes, Some(&path_string))?;
    if let Some(benchmark) = project.benchmark.as_mut() {
        benchmark.file_path = path_string;
    }
    Ok(project)
}

#[cfg(not(target_arch = "wasm32"))]
pub fn save_project_core_to_path(
    path: &std::path::Path,
    format: FileFormat,
    project: &ProjectDataCore,
) -> Result<(), CoreError> {
    if format == FileFormat::Psd {
        return psd::save_path(path, project);
    }
    let bytes = save_project_core_to_bytes(format, project)?;
    std::fs::write(path, bytes)
        .map_err(|err| CoreError::encode_failed(format!("Failed to write project file: {err}")))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::raster_payload::encode_raw_rgba_lz4_payload;
    use image::{ImageBuffer, ImageFormat, Rgba};
    use std::io::Cursor;

    fn make_png_bytes(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
        let image = ImageBuffer::from_pixel(2, 2, Rgba([r, g, b, a]));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut cursor, ImageFormat::Png)
            .unwrap();
        cursor.into_inner()
    }

    fn sample_project() -> ProjectDataCore {
        ProjectDataCore {
            width: 2,
            height: 2,
            dpi: 72,
            layers: vec![
                LayerDataCore {
                    id: "layer_bottom".to_string(),
                    name: "Bottom".to_string(),
                    layer_type: "raster".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend_mode: "normal".to_string(),
                    is_background: Some(true),
                    offset_x: 0,
                    offset_y: 0,
                    raster_payload: Some(
                        encode_raw_rgba_lz4_payload([255, 0, 0, 255].repeat(4), 2, 2, 0, 0)
                            .unwrap(),
                    ),
                    layer_png_bytes: Some(make_png_bytes(255, 0, 0, 255)),
                    legacy_image_data_base64: None,
                },
                LayerDataCore {
                    id: "layer_top".to_string(),
                    name: "Top".to_string(),
                    layer_type: "raster".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 0.5,
                    blend_mode: "multiply".to_string(),
                    is_background: Some(false),
                    offset_x: 0,
                    offset_y: 0,
                    raster_payload: Some(
                        encode_raw_rgba_lz4_payload([0, 255, 0, 200].repeat(4), 2, 2, 0, 0)
                            .unwrap(),
                    ),
                    layer_png_bytes: Some(make_png_bytes(0, 255, 0, 200)),
                    legacy_image_data_base64: None,
                },
            ],
            flattened_raster_payload: None,
            flattened_png_bytes: Some(make_png_bytes(200, 200, 200, 255)),
            thumbnail_png_bytes: Some(make_png_bytes(200, 200, 200, 255)),
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        }
    }

    fn assert_equivalent(actual: &ProjectDataCore, expected: &ProjectDataCore) {
        assert_eq!(actual.width, expected.width);
        assert_eq!(actual.height, expected.height);
        assert_eq!(actual.dpi, expected.dpi);
        assert_eq!(actual.layers.len(), expected.layers.len());
        for (actual_layer, expected_layer) in actual.layers.iter().zip(expected.layers.iter()) {
            assert_eq!(actual_layer.name, expected_layer.name);
            assert_eq!(actual_layer.visible, expected_layer.visible);
            assert_eq!(actual_layer.locked, expected_layer.locked);
            assert_eq!(actual_layer.blend_mode, expected_layer.blend_mode);
            assert_eq!(actual_layer.offset_x, expected_layer.offset_x);
            assert_eq!(actual_layer.offset_y, expected_layer.offset_y);
            assert!(
                actual_layer.layer_png_bytes.is_none(),
                "open path should not return layer PNG bytes for {}",
                actual_layer.name
            );
            assert!(
                actual_layer
                    .raster_payload
                    .as_ref()
                    .is_some_and(|payload| payload.rgba_codec == "raw_rgba_lz4"
                        && !payload.rgba_bytes.is_empty()),
                "missing raw_rgba_lz4 raster payload for {}",
                actual_layer.name
            );
        }
    }

    #[test]
    fn detects_psd_magic_without_file_name_hint() {
        let bytes = save_project_core_to_bytes(FileFormat::Psd, &sample_project()).unwrap();
        assert_eq!(
            detect_project_format(&bytes, None).unwrap(),
            FileFormat::Psd
        );
    }

    #[test]
    fn ora_bytes_roundtrip_keeps_core_shape() {
        let project = sample_project();
        let bytes = save_project_core_to_bytes(FileFormat::Ora, &project).unwrap();
        let loaded = load_project_core_from_bytes(&bytes, Some("sample.ora")).unwrap();
        assert_equivalent(&loaded, &project);
    }

    #[test]
    fn psd_bytes_roundtrip_keeps_core_shape() {
        let project = sample_project();
        let bytes = save_project_core_to_bytes(FileFormat::Psd, &project).unwrap();
        let loaded = load_project_core_from_bytes(&bytes, Some("sample.psd")).unwrap();
        assert_equivalent(&loaded, &project);
    }

    #[test]
    fn psd_sparse_and_blank_layers_keep_pixels_and_offsets() {
        let mut doc = sample_project();
        doc.width = 9;
        doc.height = 5;
        doc.flattened_png_bytes = None;
        let mut pixels = vec![0; 9 * 5 * 4];
        pixels[104..108].copy_from_slice(&[12, 0, 78, 255]);
        pixels[176..180].copy_from_slice(&[9, 8, 7, 88]);
        doc.layers[0].raster_payload =
            Some(encode_raw_rgba_lz4_payload(pixels, 9, 5, 0, 0).unwrap());
        doc.layers[1].raster_payload =
            Some(encode_raw_rgba_lz4_payload(vec![0; 180], 9, 5, 0, 0).unwrap());
        for _ in 0..2 {
            let bytes = save_project_core_to_bytes(FileFormat::Psd, &doc).unwrap();
            doc = load_project_core_from_bytes(&bytes, Some("local.psd")).unwrap();
            let p = doc.layers[0].raster_payload.as_ref().unwrap();
            assert_eq!(
                (p.offset_x, p.offset_y, p.rgba_width, p.rgba_height),
                (8, 2, 1, 3)
            );
            assert_eq!(
                lz4_flex::decompress_size_prepended(&p.rgba_bytes).unwrap(),
                [12, 0, 78, 255, 0, 0, 0, 0, 9, 8, 7, 88]
            );
            let empty = doc.layers[1].raster_payload.as_ref().unwrap();
            assert_eq!((empty.rgba_width, empty.rgba_height), (1, 1));
            assert_eq!(
                lz4_flex::decompress_size_prepended(&empty.rgba_bytes).unwrap(),
                [0; 4]
            );
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn psd_replaces_plain_files_but_preserves_unknown_structures_and_failed_saves() {
        let dir = std::env::temp_dir().join(format!("sutu_psd_guard_{}", generate_session_id()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("document.psd");
        let mut doc = sample_project();
        let save = |doc: &ProjectDataCore| save_project_core_to_path(&path, FileFormat::Psd, doc);
        save(&doc).unwrap();
        doc.layers[0].name = "Updated".into();
        doc.dpi = 300;
        save(&doc).unwrap();
        assert_eq!(load_project_core_from_path(&path).unwrap().dpi, 300);
        assert_eq!(
            load_project_core_from_path(&path).unwrap().layers[0].name,
            "Updated"
        );
        let last = std::fs::read(&path).unwrap();
        doc.width = 30001;
        assert!(save(&doc).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), last);
        doc.width = 2;
        let mut original = last.clone();
        original[22..24].copy_from_slice(&16u16.to_be_bytes());
        for input in [original.as_slice(), &last[..30]] {
            std::fs::write(&path, input).unwrap();
            assert!(save(&doc)
                .unwrap_err()
                .message()
                .contains("PSD_ORIGINAL_PROTECTED"));
            assert_eq!(std::fs::read(&path).unwrap(), input);
        }
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn ora_path_and_bytes_loaders_match() {
        let project = sample_project();
        let path =
            std::env::temp_dir().join(format!("sutu_core_formats_{}.ora", generate_session_id()));
        save_project_core_to_path(&path, FileFormat::Ora, &project).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let from_path = load_project_core_from_path(&path).unwrap();
        let from_bytes = load_project_core_from_bytes(&bytes, Some("sample.ora")).unwrap();
        assert_equivalent(&from_path, &from_bytes);
        let _ = std::fs::remove_file(path);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn psd_path_and_bytes_loaders_match() {
        let project = sample_project();
        let path =
            std::env::temp_dir().join(format!("sutu_core_formats_{}.psd", generate_session_id()));
        save_project_core_to_path(&path, FileFormat::Psd, &project).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let from_path = load_project_core_from_path(&path).unwrap();
        let from_bytes = load_project_core_from_bytes(&bytes, Some("sample.psd")).unwrap();
        assert_equivalent(&from_path, &from_bytes);
        let _ = std::fs::remove_file(path);
    }
}
