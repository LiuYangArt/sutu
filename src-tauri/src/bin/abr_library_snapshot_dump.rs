use serde::Serialize;
use sutu_lib::abr::import_shared::import_abr_from_path_with_assets;
use sutu_lib::brush::library_contract::BrushLibrarySnapshot;
use sutu_lib::brush::library_import::{
    canonicalize_brush_library_snapshot, merge_abr_import_into_library_snapshot,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrushLibraryParityGroup {
    name: String,
    preset_ids: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrushLibraryParityPreset {
    id: String,
    name: String,
    source_uuid: Option<String>,
    tip_id: Option<String>,
    group: Option<String>,
    has_texture: bool,
    content_hash: String,
    dual_brush_id: Option<String>,
    dual_brush_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrushLibraryParityTip {
    id: String,
    name: String,
    source_uuid: Option<String>,
    has_texture: bool,
    content_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrushLibraryParitySnapshot {
    groups: Vec<BrushLibraryParityGroup>,
    presets: Vec<BrushLibraryParityPreset>,
    tips: Vec<BrushLibraryParityTip>,
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let path = std::env::args()
        .nth(1)
        .ok_or_else(|| "Usage: abr_library_snapshot_dump <abr-path>".to_string())?;

    let shared = import_abr_from_path_with_assets(&path, None)?;
    let import_plan = merge_abr_import_into_library_snapshot(
        &BrushLibrarySnapshot::default(),
        &path,
        shared.presets,
        shared.tips,
    );
    let snapshot = canonicalize_brush_library_snapshot(import_plan.result.snapshot);
    let parity_snapshot = to_parity_snapshot(snapshot);

    serde_json::to_writer(std::io::stdout(), &parity_snapshot)
        .map_err(|error| format!("Failed to serialize parity snapshot: {error}"))?;
    Ok(())
}

fn to_parity_snapshot(snapshot: BrushLibrarySnapshot) -> BrushLibraryParitySnapshot {
    BrushLibraryParitySnapshot {
        groups: snapshot
            .groups
            .into_iter()
            .map(|group| BrushLibraryParityGroup {
                name: group.name,
                preset_ids: group.preset_ids,
            })
            .collect(),
        presets: snapshot
            .presets
            .into_iter()
            .map(|preset| BrushLibraryParityPreset {
                id: preset.preset.id,
                name: preset.preset.name,
                source_uuid: preset.preset.source_uuid,
                tip_id: preset.tip_id,
                group: preset.group,
                has_texture: preset.preset.has_texture,
                content_hash: preset.content_hash,
                dual_brush_id: preset
                    .preset
                    .dual_brush_settings
                    .as_ref()
                    .and_then(|dual| dual.brush_id.clone()),
                dual_brush_name: preset
                    .preset
                    .dual_brush_settings
                    .as_ref()
                    .and_then(|dual| dual.brush_name.clone()),
            })
            .collect(),
        tips: snapshot
            .tips
            .into_iter()
            .map(|tip| BrushLibraryParityTip {
                id: tip.tip.id,
                name: tip.tip.name,
                source_uuid: tip.tip.source_uuid,
                has_texture: tip.tip.has_texture,
                content_hash: tip.content_hash,
            })
            .collect(),
    }
}
