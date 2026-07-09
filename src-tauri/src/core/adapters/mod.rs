//! Compatibility adapters between legacy IPC structs and core contracts.

use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use crate::file::{
    get_cached_layer, get_cached_thumbnail, LayerData as LegacyLayerData,
    ProjectData as LegacyProjectData,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

fn decode_base64_or_data_url_to_bytes(value: &str) -> Result<Vec<u8>, String> {
    let raw = if let Some(stripped) = value.strip_prefix("data:image/png;base64,") {
        stripped
    } else if value.starts_with("data:") {
        value
            .split(',')
            .nth(1)
            .ok_or_else(|| "Invalid data URL payload".to_string())?
    } else {
        value
    };

    BASE64
        .decode(raw)
        .map_err(|err| format!("Failed to decode base64 PNG: {}", err))
}

fn encode_png_bytes_as_data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", BASE64.encode(bytes))
}

pub fn layer_legacy_to_core(layer: &LegacyLayerData) -> Result<LayerDataCore, String> {
    let layer_png_bytes = layer
        .image_data
        .as_deref()
        .map(decode_base64_or_data_url_to_bytes)
        .transpose()?
        .or_else(|| {
            get_cached_layer(&layer.id)
                .filter(|cached| cached.mime_type == "image/png")
                .map(|cached| cached.data)
        });

    Ok(LayerDataCore {
        id: layer.id.clone(),
        name: layer.name.clone(),
        layer_type: layer.layer_type.clone(),
        visible: layer.visible,
        locked: layer.locked,
        opacity: layer.opacity,
        blend_mode: layer.blend_mode.clone(),
        is_background: layer.is_background,
        offset_x: layer.offset_x,
        offset_y: layer.offset_y,
        raster_payload: None,
        layer_png_bytes,
        legacy_image_data_base64: layer.image_data.clone(),
    })
}

pub fn layer_core_to_legacy(layer: &LayerDataCore) -> LegacyLayerData {
    let image_data = layer.legacy_image_data_base64.clone().or_else(|| {
        layer
            .layer_png_bytes
            .as_deref()
            .map(encode_png_bytes_as_data_url)
    });

    LegacyLayerData {
        id: layer.id.clone(),
        name: layer.name.clone(),
        layer_type: layer.layer_type.clone(),
        visible: layer.visible,
        locked: layer.locked,
        opacity: layer.opacity,
        blend_mode: layer.blend_mode.clone(),
        is_background: layer.is_background,
        image_data,
        offset_x: layer.offset_x,
        offset_y: layer.offset_y,
    }
}

pub fn project_legacy_to_core(project: &LegacyProjectData) -> Result<ProjectDataCore, String> {
    let layers = project
        .layers
        .iter()
        .map(layer_legacy_to_core)
        .collect::<Result<Vec<_>, _>>()?;

    let flattened_png_bytes = project
        .flattened_image
        .as_deref()
        .map(decode_base64_or_data_url_to_bytes)
        .transpose()?;
    let thumbnail_png_bytes = project
        .thumbnail
        .as_deref()
        .map(decode_base64_or_data_url_to_bytes)
        .transpose()?
        .or_else(|| {
            get_cached_thumbnail()
                .filter(|cached| cached.mime_type == "image/png")
                .map(|cached| cached.data)
        });

    Ok(ProjectDataCore {
        width: project.width,
        height: project.height,
        dpi: project.dpi,
        layers,
        flattened_png_bytes,
        flattened_raster_payload: None,
        thumbnail_png_bytes,
        legacy_flattened_image_base64: project.flattened_image.clone(),
        legacy_thumbnail_base64: project.thumbnail.clone(),
        benchmark: project.benchmark.clone(),
    })
}

pub fn project_core_to_legacy(project: &ProjectDataCore) -> LegacyProjectData {
    let layers = project.layers.iter().map(layer_core_to_legacy).collect();

    let flattened_image = project.legacy_flattened_image_base64.clone().or_else(|| {
        project
            .flattened_png_bytes
            .as_deref()
            .map(encode_png_bytes_as_data_url)
    });
    let thumbnail = project.legacy_thumbnail_base64.clone().or_else(|| {
        project
            .thumbnail_png_bytes
            .as_deref()
            .map(encode_png_bytes_as_data_url)
    });

    LegacyProjectData {
        width: project.width,
        height: project.height,
        dpi: project.dpi,
        layers,
        flattened_image,
        thumbnail,
        benchmark: project.benchmark.clone(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::{project_legacy_to_core, BASE64};
    use crate::file::{cache_layer_png, cache_thumbnail, clear_cache, LayerData, ProjectData};

    use base64::Engine;
    use std::sync::{Mutex, OnceLock};

    fn cache_test_lock() -> &'static Mutex<()> {
        static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| Mutex::new(()))
    }

    fn sample_legacy_layer(image_data: Option<String>) -> LayerData {
        LayerData {
            id: "layer_1".to_string(),
            name: "Layer 1".to_string(),
            layer_type: "raster".to_string(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend_mode: "normal".to_string(),
            is_background: Some(false),
            image_data,
            offset_x: 0,
            offset_y: 0,
        }
    }

    fn sample_legacy_project(layer: LayerData, thumbnail: Option<String>) -> ProjectData {
        ProjectData {
            width: 32,
            height: 32,
            dpi: 72,
            layers: vec![layer],
            flattened_image: None,
            thumbnail,
            benchmark: None,
        }
    }

    #[test]
    fn project_legacy_to_core_restores_layer_png_from_cache_when_image_data_is_missing() {
        let _guard = cache_test_lock().lock().unwrap();
        clear_cache();
        let expected_png = vec![0x89, 0x50, 0x4E, 0x47, 0xAA];
        cache_layer_png("layer_1".to_string(), expected_png.clone());

        let project = sample_legacy_project(sample_legacy_layer(None), None);
        let core = project_legacy_to_core(&project).expect("legacy project should convert");

        assert_eq!(core.layers.len(), 1);
        assert_eq!(core.layers[0].layer_png_bytes, Some(expected_png));
        clear_cache();
    }

    #[test]
    fn project_legacy_to_core_restores_thumbnail_png_from_cache_when_thumbnail_is_missing() {
        let _guard = cache_test_lock().lock().unwrap();
        clear_cache();
        let expected_png = vec![0x89, 0x50, 0x4E, 0x47, 0xBB];
        cache_thumbnail(expected_png.clone(), "image/png");

        let project = sample_legacy_project(sample_legacy_layer(None), None);
        let core = project_legacy_to_core(&project).expect("legacy project should convert");

        assert_eq!(core.thumbnail_png_bytes, Some(expected_png));
        clear_cache();
    }

    #[test]
    fn project_legacy_to_core_prefers_inline_legacy_payloads_over_cache() {
        let _guard = cache_test_lock().lock().unwrap();
        clear_cache();
        cache_layer_png("layer_1".to_string(), vec![1, 2, 3]);
        cache_thumbnail(vec![4, 5, 6], "image/png");

        let inline_layer_png = vec![0x89, 0x50, 0x4E, 0x47, 0xCC];
        let inline_thumbnail_png = vec![0x89, 0x50, 0x4E, 0x47, 0xDD];
        let project = sample_legacy_project(
            sample_legacy_layer(Some(format!(
                "data:image/png;base64,{}",
                BASE64.encode(&inline_layer_png)
            ))),
            Some(format!(
                "data:image/png;base64,{}",
                BASE64.encode(&inline_thumbnail_png)
            )),
        );

        let core = project_legacy_to_core(&project).expect("legacy project should convert");

        assert_eq!(core.layers[0].layer_png_bytes, Some(inline_layer_png));
        assert_eq!(core.thumbnail_png_bytes, Some(inline_thumbnail_png));
        clear_cache();
    }
}
