#![allow(clippy::expect_used)]

#[path = "../../../src-tauri/src/abr/mod.rs"]
mod abr;
#[path = "../../../src-tauri/src/abr/import_shared.rs"]
mod abr_import_shared;
#[path = "../../../src-tauri/src/brush/library_contract.rs"]
mod brush_library_contract;
#[path = "../../../src-tauri/src/brush/library_import.rs"]
mod brush_library_import;

use abr_import_shared::{
    import_abr_from_bytes_with_assets, AbrBenchmark, AbrImportWarning, ImportAbrOptions,
    ImportAbrWithAssetsResult, PatternInfo, PatternPayload, TipTexturePayload,
};
use brush_library_contract::{BrushLibraryPreset, BrushLibrarySnapshot, BrushTipResource};
use brush_library_import::merge_abr_import_into_library_snapshot;
use js_sys::{Array, Object, Reflect};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

#[derive(Debug, Clone)]
struct ImportAbrToLibraryWebResult {
    imported_preset_count: usize,
    skipped_preset_count: usize,
    imported_tip_count: usize,
    skipped_tip_count: usize,
    snapshot: BrushLibrarySnapshot,
    patterns: Vec<PatternInfo>,
    tip_textures: Vec<TipTexturePayload>,
    pattern_payloads: Vec<PatternPayload>,
    warnings: Vec<AbrImportWarning>,
    benchmark: AbrBenchmark,
}

fn serialize_to_js_value<T: serde::Serialize>(value: &T, label: &str) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|err| {
        JsValue::from_str(&format!("Failed to serialize {label} for Web ABR import: {err}"))
    })
}

fn serialize_json_object_to_js<T: serde::Serialize>(
    value: &T,
    label: &str,
) -> Result<Object, JsValue> {
    let json = serde_json::to_string(value).map_err(|err| {
        JsValue::from_str(&format!(
            "Failed to encode {label} as JSON for Web ABR import: {err}"
        ))
    })?;
    let parsed = js_sys::JSON::parse(&json).map_err(|err| {
        let detail = err
            .as_string()
            .unwrap_or_else(|| "unknown JSON parse error".to_string());
        JsValue::from_str(&format!(
            "Failed to parse {label} JSON for Web ABR import: {detail}"
        ))
    })?;
    Ok(Object::from(parsed))
}

fn set_object_property(target: &Object, key: &str, value: JsValue) -> Result<(), JsValue> {
    Reflect::set(target, &JsValue::from_str(key), &value)
        .map(|_| ())
        .map_err(|err| {
            let detail = err
                .as_string()
                .unwrap_or_else(|| "unknown JS interop error".to_string());
            JsValue::from_str(&format!(
                "Failed to set Web ABR import property \"{key}\": {detail}"
            ))
        })
}

fn option_string_to_js_value(value: Option<String>) -> JsValue {
    value.map(JsValue::from).unwrap_or(JsValue::NULL)
}

fn brush_library_preset_to_js_value(value: BrushLibraryPreset) -> Result<JsValue, JsValue> {
    let target = serialize_json_object_to_js(&value.preset, "brush library preset")?;
    set_object_property(&target, "tipId", option_string_to_js_value(value.tip_id))?;
    set_object_property(&target, "group", option_string_to_js_value(value.group))?;
    set_object_property(&target, "source", JsValue::from_str(&value.source))?;
    set_object_property(&target, "contentHash", JsValue::from_str(&value.content_hash))?;
    Ok(target.into())
}

fn brush_tip_resource_to_js_value(value: BrushTipResource) -> Result<JsValue, JsValue> {
    let target = serialize_json_object_to_js(&value.tip, "brush tip resource")?;
    set_object_property(&target, "source", JsValue::from_str(&value.source))?;
    set_object_property(&target, "contentHash", JsValue::from_str(&value.content_hash))?;
    Ok(target.into())
}

fn brush_library_snapshot_to_js_value(value: BrushLibrarySnapshot) -> Result<JsValue, JsValue> {
    let presets = Array::new();
    for preset in value.presets {
        presets.push(&brush_library_preset_to_js_value(preset)?);
    }

    let tips = Array::new();
    for tip in value.tips {
        tips.push(&brush_tip_resource_to_js_value(tip)?);
    }

    let target = Object::new();
    set_object_property(&target, "presets", presets.into())?;
    set_object_property(&target, "tips", tips.into())?;
    set_object_property(
        &target,
        "groups",
        serialize_to_js_value(&value.groups, "brush library groups")?,
    )?;
    Ok(target.into())
}

fn library_import_result_to_js_value(value: ImportAbrToLibraryWebResult) -> Result<JsValue, JsValue> {
    let target = Object::new();
    set_object_property(
        &target,
        "importedPresetCount",
        JsValue::from_f64(value.imported_preset_count as f64),
    )?;
    set_object_property(
        &target,
        "skippedPresetCount",
        JsValue::from_f64(value.skipped_preset_count as f64),
    )?;
    set_object_property(
        &target,
        "importedTipCount",
        JsValue::from_f64(value.imported_tip_count as f64),
    )?;
    set_object_property(
        &target,
        "skippedTipCount",
        JsValue::from_f64(value.skipped_tip_count as f64),
    )?;
    set_object_property(
        &target,
        "snapshot",
        brush_library_snapshot_to_js_value(value.snapshot)?,
    )?;
    set_object_property(
        &target,
        "patterns",
        serialize_to_js_value(&value.patterns, "pattern metadata")?,
    )?;
    set_object_property(
        &target,
        "tipTextures",
        serialize_to_js_value(&value.tip_textures, "tip textures")?,
    )?;
    set_object_property(
        &target,
        "patternPayloads",
        serialize_to_js_value(&value.pattern_payloads, "pattern payloads")?,
    )?;
    set_object_property(
        &target,
        "warnings",
        serialize_to_js_value(&value.warnings, "import warnings")?,
    )?;
    set_object_property(
        &target,
        "benchmark",
        serialize_to_js_value(&value.benchmark, "import benchmark")?,
    )?;
    Ok(target.into())
}

fn parse_options(value: JsValue) -> Result<Option<ImportAbrOptions>, JsValue> {
    if value.is_undefined() || value.is_null() {
        return Ok(None);
    }

    serde_wasm_bindgen::from_value(value)
        .map(Some)
        .map_err(|err| JsValue::from_str(&format!("Invalid ABR import options: {err}")))
}

fn parse_snapshot(value: JsValue) -> Result<BrushLibrarySnapshot, JsValue> {
    if value.is_undefined() || value.is_null() {
        return Ok(BrushLibrarySnapshot::default());
    }

    serde_wasm_bindgen::from_value(value)
        .map_err(|err| JsValue::from_str(&format!("Invalid brush library snapshot: {err}")))
}

fn build_library_import_result(
    shared: ImportAbrWithAssetsResult,
    current_snapshot: BrushLibrarySnapshot,
    source_label: String,
) -> ImportAbrToLibraryWebResult {
    let import_plan = merge_abr_import_into_library_snapshot(
        &current_snapshot,
        &source_label,
        shared.presets,
        shared.tips,
    );

    let tip_texture_by_id: HashMap<String, TipTexturePayload> = shared
        .tip_textures
        .into_iter()
        .map(|texture| (texture.id.clone(), texture))
        .collect();

    let tip_textures = import_plan
        .tip_asset_plans
        .iter()
        .filter(|asset_plan| asset_plan.should_store_asset)
        .filter_map(|asset_plan| {
            tip_texture_by_id
                .get(&asset_plan.incoming_id)
                .cloned()
                .map(|mut texture| {
                    texture.id = asset_plan.resolved_id.clone();
                    texture
                })
        })
        .collect();

    ImportAbrToLibraryWebResult {
        imported_preset_count: import_plan.result.imported_preset_count,
        skipped_preset_count: import_plan.result.skipped_preset_count,
        imported_tip_count: import_plan.result.imported_tip_count,
        skipped_tip_count: import_plan.result.skipped_tip_count,
        snapshot: import_plan.result.snapshot,
        patterns: shared.patterns,
        tip_textures,
        pattern_payloads: shared.pattern_payloads,
        warnings: shared.warnings,
        benchmark: shared.benchmark,
    }
}

#[wasm_bindgen]
pub fn import_abr_from_bytes(data: &[u8], options: JsValue) -> Result<JsValue, JsValue> {
    let parsed_options = parse_options(options)?;
    let result = import_abr_from_bytes_with_assets(data, parsed_options.as_ref())
        .map_err(|err| JsValue::from_str(&err))?;

    serde_wasm_bindgen::to_value(&result)
        .map_err(|err| JsValue::from_str(&format!("Failed to serialize ABR import result: {err}")))
}

#[wasm_bindgen]
pub fn import_abr_to_library_from_bytes(
    data: &[u8],
    current_snapshot: JsValue,
    source_label: String,
    options: JsValue,
) -> Result<JsValue, JsValue> {
    let parsed_snapshot = parse_snapshot(current_snapshot)?;
    let parsed_options = parse_options(options)?;
    let shared = import_abr_from_bytes_with_assets(data, parsed_options.as_ref())
        .map_err(|err| JsValue::from_str(&err))?;
    let result = build_library_import_result(shared, parsed_snapshot, source_label);

    library_import_result_to_js_value(result)
}
