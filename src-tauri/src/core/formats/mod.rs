//! Shared file format APIs for desktop and future native adapters.

use crate::core::contracts::ProjectDataCore;
use crate::core::errors::CoreError;
use crate::file::FileFormat;
use std::path::Path;
use sutu_core_formats as shared_formats;

fn tiff_disabled_error() -> CoreError {
    CoreError::InvalidInput("TIFF format is currently disabled".to_string())
}

pub fn save_project_core(
    path: &Path,
    format: FileFormat,
    project: &ProjectDataCore,
) -> Result<(), CoreError> {
    if format == FileFormat::Tiff {
        return Err(tiff_disabled_error());
    }
    shared_formats::save_project_core_to_path(path, format, project).map_err(CoreError::from)
}

pub fn load_project_core(path: &Path) -> Result<ProjectDataCore, CoreError> {
    let path_str = path.to_string_lossy().to_string();
    let format = FileFormat::from_path(&path_str).ok_or_else(|| {
        CoreError::InvalidInput(format!("Unknown file format for path: {}", path_str))
    })?;

    match format {
        FileFormat::Ora | FileFormat::Psd => {
            shared_formats::load_project_core_from_path(path).map_err(CoreError::from)
        }
        FileFormat::Tiff => Err(tiff_disabled_error()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::core::contracts::{LayerDataCore, ProjectDataCore};
    use image::{ImageBuffer, ImageFormat, Rgba};
    use std::fs;

    fn make_png_bytes(r: u8, g: u8, b: u8, a: u8) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(1, 1, Rgba([r, g, b, a]));
        let mut cursor = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .expect("png encode should succeed");
        cursor.into_inner()
    }

    fn sample_project_core() -> ProjectDataCore {
        ProjectDataCore {
            metadata: None,
            width: 1,
            height: 1,
            dpi: 72,
            layers: vec![LayerDataCore {
                id: "layer_1".to_string(),
                name: "Layer 1".to_string(),
                layer_type: "raster".to_string(),
                visible: true,
                locked: false,
                opacity: 1.0,
                blend_mode: "normal".to_string(),
                is_background: Some(true),
                offset_x: 0,
                offset_y: 0,
                raster_payload: None,
                layer_png_bytes: Some(make_png_bytes(255, 0, 0, 255)),
                legacy_image_data_base64: None,
            }],
            flattened_raster_payload: None,
            flattened_png_bytes: Some(make_png_bytes(255, 0, 0, 255)),
            thumbnail_png_bytes: Some(make_png_bytes(255, 0, 0, 255)),
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        }
    }

    fn temp_file_path(ext: &str) -> std::path::PathBuf {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!("sutu_core_roundtrip_{}.{}", ts, ext))
    }

    fn assert_equivalent(actual: &ProjectDataCore, expected: &ProjectDataCore) {
        assert_eq!(actual.width, expected.width);
        assert_eq!(actual.height, expected.height);
        assert_eq!(actual.dpi, expected.dpi);
        assert_eq!(actual.layers.len(), expected.layers.len());

        for (actual_layer, expected_layer) in actual.layers.iter().zip(expected.layers.iter()) {
            assert_eq!(actual_layer.name, expected_layer.name);
            assert_eq!(actual_layer.layer_type, expected_layer.layer_type);
            assert_eq!(actual_layer.visible, expected_layer.visible);
            assert_eq!(actual_layer.locked, expected_layer.locked);
            assert_eq!(actual_layer.blend_mode, expected_layer.blend_mode);
            assert_eq!(actual_layer.is_background, expected_layer.is_background);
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
            assert!(
                (actual_layer.opacity - expected_layer.opacity).abs() < 0.0001,
                "opacity mismatch: actual={}, expected={}",
                actual_layer.opacity,
                expected_layer.opacity
            );
        }
    }

    #[test]
    fn icc_project_roundtrip() {
        let mut project = sample_project_core();
        let bytes = moxcms::ColorProfile::new_srgb()
            .encode()
            .expect("generated RGB");
        let original = hex::encode(bytes);
        project.metadata = Some(shared_formats::ProjectMetadataCore {
            document_kind: None,
            source_icc_hex: Some(original.clone()),
        });
        for format in [FileFormat::Ora, FileFormat::Psd] {
            let path = temp_file_path(format.extension());
            save_project_core(&path, format, &project).expect("save");
            let encoded = fs::read(&path).expect("read");
            let memory =
                shared_formats::load_project_core_from_bytes(&encoded, None).expect("decode");
            let disk = load_project_core(&path).expect("open");
            for loaded in [memory, disk] {
                assert_eq!(
                    loaded.metadata.and_then(|m| m.source_icc_hex).as_ref(),
                    Some(&original)
                );
            }
            let mut bad = project.clone();
            bad.metadata.as_mut().expect("meta").source_icc_hex = Some("00".into());
            assert!(save_project_core(&path, format, &bad).is_err());
            assert_eq!(fs::read(&path).expect("unchanged"), encoded);
            fs::remove_file(path).expect("cleanup");
        }
    }
    #[test]
    fn ora_roundtrip_keeps_document_shape() {
        let path = temp_file_path("ora");
        let project = sample_project_core();

        save_project_core(&path, FileFormat::Ora, &project).unwrap();
        let loaded = load_project_core(&path).unwrap();

        assert_equivalent(&loaded, &project);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn psd_roundtrip_keeps_document_shape() {
        let path = temp_file_path("psd");
        let project = sample_project_core();

        save_project_core(&path, FileFormat::Psd, &project).unwrap();
        let loaded = load_project_core(&path).unwrap();

        assert_equivalent(&loaded, &project);

        let _ = std::fs::remove_file(path);
    }

    fn assert_legacy_path_loader_matches_shared_bytes_loader(
        format: FileFormat,
        extension: &str,
        file_name_hint: &str,
    ) {
        let path = temp_file_path(extension);
        let project = sample_project_core();
        let bytes = shared_formats::save_project_core_to_bytes(format, &project).unwrap();
        fs::write(&path, &bytes).unwrap();

        let legacy_loaded = load_project_core(&path).unwrap();
        let shared_loaded =
            shared_formats::load_project_core_from_bytes(&bytes, Some(file_name_hint)).unwrap();
        assert_equivalent(&legacy_loaded, &shared_loaded);

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn ora_legacy_path_loader_matches_shared_bytes_loader() {
        assert_legacy_path_loader_matches_shared_bytes_loader(FileFormat::Ora, "ora", "sample.ora");
    }

    #[test]
    fn psd_legacy_path_loader_matches_shared_bytes_loader() {
        assert_legacy_path_loader_matches_shared_bytes_loader(FileFormat::Psd, "psd", "sample.psd");
    }
}
