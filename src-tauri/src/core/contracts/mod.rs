use serde::{Deserialize, Serialize};
pub mod pressure_v1;
pub use pressure_v1::{
    DabRequestV1, GateArtifactV1, GateCaseResultV1, GateEnvV1, GatePresetResultV1, GateRunMetaV1,
    GateSummaryV1, PaintInfoV1, RawInputSampleV1,
};
pub use sutu_core_formats::{LayerDataCore, ProjectDataCore};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushPresetCore {
    pub id: String,
    pub source_uuid: Option<String>,
    pub name: String,
    pub diameter: f32,
    pub spacing: f32,
    pub hardness: f32,
    pub angle: f32,
    pub roundness: f32,
    pub has_texture: bool,
    pub is_computed: bool,
    pub texture_width: Option<u32>,
    pub texture_height: Option<u32>,
    pub size_pressure: bool,
    pub opacity_pressure: bool,
    pub base_opacity: Option<f32>,
    pub base_flow: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternResourceCore {
    pub id: String,
    pub name: String,
    pub content_hash: String,
    pub width: u32,
    pub height: u32,
    pub mode: String,
    pub source: String,
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DabParamsCore {
    pub x: f32,
    pub y: f32,
    pub size: f32,
    pub flow: f32,
    pub hardness: f32,
    pub color: String,
    pub dab_opacity: Option<f32>,
    pub roundness: Option<f32>,
    pub angle: Option<f32>,
}
