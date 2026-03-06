use crate::abr::BrushPreset;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushTipResource {
    #[serde(flatten)]
    pub tip: BrushPreset,
    pub source: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushLibraryPreset {
    #[serde(flatten)]
    pub preset: BrushPreset,
    pub tip_id: Option<String>,
    pub group: Option<String>,
    pub source: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushLibraryPresetPayload {
    pub preset: BrushPreset,
    pub tip_id: Option<String>,
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushLibraryGroup {
    pub name: String,
    pub preset_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrushLibrarySnapshot {
    pub presets: Vec<BrushLibraryPreset>,
    pub tips: Vec<BrushTipResource>,
    pub groups: Vec<BrushLibraryGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrushLibraryImportResult {
    pub imported_preset_count: usize,
    pub skipped_preset_count: usize,
    pub imported_tip_count: usize,
    pub skipped_tip_count: usize,
    pub snapshot: BrushLibrarySnapshot,
}
