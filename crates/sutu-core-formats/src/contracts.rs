use crate::benchmark::BackendBenchmark;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerRasterPayloadCore {
    pub rgba_bytes: Vec<u8>,
    pub rgba_width: u32,
    pub rgba_height: u32,
    pub rgba_codec: String,
    pub offset_x: i32,
    pub offset_y: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerDataCore {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub layer_type: String,
    pub visible: bool,
    pub locked: bool,
    pub opacity: f32,
    pub blend_mode: String,
    pub is_background: Option<bool>,
    pub offset_x: i32,
    pub offset_y: i32,
    pub raster_payload: Option<LayerRasterPayloadCore>,
    pub layer_png_bytes: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_image_data_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFlattenedRasterPayloadCore {
    pub rgba_bytes: Vec<u8>,
    pub rgba_width: u32,
    pub rgba_height: u32,
    pub rgba_codec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetadataCore {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_icc_hex: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDataCore {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<ProjectMetadataCore>,
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    pub layers: Vec<LayerDataCore>,
    pub flattened_png_bytes: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flattened_raster_payload: Option<ProjectFlattenedRasterPayloadCore>,
    pub thumbnail_png_bytes: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_flattened_image_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_thumbnail_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub benchmark: Option<BackendBenchmark>,
}
