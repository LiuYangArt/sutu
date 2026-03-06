use crate::abr::BrushPreset;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;

#[cfg(feature = "desktop-crate")]
use crate::brush::library_contract::{
    BrushLibraryGroup, BrushLibraryImportResult, BrushLibraryPreset, BrushLibrarySnapshot,
    BrushTipResource,
};
#[cfg(not(feature = "desktop-crate"))]
use crate::brush_library_contract::{
    BrushLibraryGroup, BrushLibraryImportResult, BrushLibraryPreset, BrushLibrarySnapshot,
    BrushTipResource,
};

#[derive(Debug, Clone)]
pub struct BrushTipAssetPlan {
    pub incoming_id: String,
    pub resolved_id: String,
    pub should_store_asset: bool,
}

#[derive(Debug, Clone)]
pub struct BrushLibraryImportPlan {
    pub result: BrushLibraryImportResult,
    pub tip_asset_plans: Vec<BrushTipAssetPlan>,
}

pub fn canonicalize_brush_library_snapshot(
    mut snapshot: BrushLibrarySnapshot,
) -> BrushLibrarySnapshot {
    snapshot.presets.sort_by(|left, right| {
        left.group
            .as_deref()
            .unwrap_or("")
            .cmp(right.group.as_deref().unwrap_or(""))
            .then_with(|| left.preset.name.cmp(&right.preset.name))
            .then_with(|| left.preset.id.cmp(&right.preset.id))
    });
    snapshot.tips.sort_by(|left, right| {
        left.tip
            .name
            .cmp(&right.tip.name)
            .then_with(|| left.tip.id.cmp(&right.tip.id))
    });
    snapshot.groups.retain(|group| !group.preset_ids.is_empty());
    snapshot
        .groups
        .sort_by(|left, right| left.name.cmp(&right.name));
    snapshot
}

pub fn merge_abr_import_into_library_snapshot(
    current_snapshot: &BrushLibrarySnapshot,
    source_path: &str,
    presets: Vec<BrushPreset>,
    tips: Vec<BrushPreset>,
) -> BrushLibraryImportPlan {
    let source = source_path.to_string();
    let group_name = Path::new(source_path)
        .file_stem()
        .and_then(|segment| segment.to_str())
        .filter(|segment| !segment.trim().is_empty())
        .unwrap_or("Imported")
        .to_string();

    let mut tips_by_id = HashMap::new();
    for mut tip in current_snapshot.tips.iter().cloned() {
        tip.content_hash = hash_tip(&tip.tip);
        tips_by_id.insert(tip.tip.id.clone(), tip);
    }

    let mut presets_by_id = HashMap::new();
    for mut preset in current_snapshot.presets.iter().cloned() {
        preset.content_hash = hash_preset(&preset.preset, preset.tip_id.as_deref());
        presets_by_id.insert(preset.preset.id.clone(), preset);
    }

    let mut groups_by_name = build_groups_map(current_snapshot, &presets_by_id);
    let mut tip_aliases: HashMap<String, String> = HashMap::new();
    let mut tip_asset_plans: Vec<BrushTipAssetPlan> = Vec::with_capacity(tips.len());

    let mut imported_tip_count = 0usize;
    let mut skipped_tip_count = 0usize;
    for mut tip in tips {
        let incoming_tip_id = tip.id.clone();
        let source_uuid = sanitize_optional_id(tip.source_uuid.as_deref());
        let content_hash = hash_tip(&tip);

        let existing_tip_id = source_uuid
            .as_deref()
            .and_then(|uuid| find_tip_id_by_source_uuid(&tips_by_id, uuid))
            .or_else(|| find_tip_id_by_content_hash(&tips_by_id, &content_hash));

        let (resolved_tip_id, should_store_asset) = if let Some(existing_id) = existing_tip_id {
            skipped_tip_count += 1;
            (existing_id, false)
        } else {
            let unique_tip_id = ensure_unique_id(&incoming_tip_id, |candidate| {
                tips_by_id.contains_key(candidate)
            });
            tip.id = unique_tip_id.clone();
            let resource = BrushTipResource {
                tip,
                source: source.clone(),
                content_hash,
            };
            tips_by_id.insert(unique_tip_id.clone(), resource);
            imported_tip_count += 1;
            (unique_tip_id, true)
        };

        tip_asset_plans.push(BrushTipAssetPlan {
            incoming_id: incoming_tip_id.clone(),
            resolved_id: resolved_tip_id.clone(),
            should_store_asset,
        });

        tip_aliases.insert(incoming_tip_id, resolved_tip_id.clone());
        if let Some(uuid) = source_uuid {
            tip_aliases.insert(uuid, resolved_tip_id);
        }
    }

    let mut imported_preset_count = 0usize;
    let mut skipped_preset_count = 0usize;
    for mut preset in presets {
        let primary_tip_id = resolve_primary_tip_id(&preset, &tip_aliases, &tips_by_id);
        let mapped_dual = preset
            .dual_brush_settings
            .as_ref()
            .and_then(|dual| dual.brush_id.as_ref())
            .and_then(|candidate| tip_aliases.get(candidate).cloned())
            .or_else(|| {
                preset
                    .dual_brush_settings
                    .as_ref()
                    .and_then(|dual| dual.brush_id.as_deref())
                    .and_then(|candidate| resolve_tip_candidate(&tips_by_id, candidate))
            });

        if let Some(dual) = preset.dual_brush_settings.as_mut() {
            dual.brush_id = mapped_dual;
        }

        let source_uuid = sanitize_optional_id(preset.source_uuid.as_deref());
        let content_hash = hash_preset(&preset, primary_tip_id.as_deref());
        let duplicate_preset_id = source_uuid
            .as_deref()
            .and_then(|uuid| find_preset_id_by_source_uuid(&presets_by_id, uuid))
            .or_else(|| find_preset_id_by_content_hash(&presets_by_id, &content_hash));

        if duplicate_preset_id.is_some() {
            skipped_preset_count += 1;
            continue;
        }

        let incoming_id = preset.id.clone();
        let unique_id = ensure_unique_id(&incoming_id, |candidate| {
            presets_by_id.contains_key(candidate)
        });
        preset.id = unique_id.clone();

        let entry = BrushLibraryPreset {
            preset,
            tip_id: primary_tip_id,
            group: Some(group_name.clone()),
            source: source.clone(),
            content_hash,
        };

        presets_by_id.insert(unique_id.clone(), entry);
        groups_by_name
            .entry(group_name.clone())
            .or_default()
            .push(unique_id);
        imported_preset_count += 1;
    }

    let snapshot_groups: Vec<BrushLibraryGroup> = groups_by_name
        .into_iter()
        .filter_map(|(name, preset_ids)| {
            if preset_ids.is_empty() {
                None
            } else {
                Some(BrushLibraryGroup { name, preset_ids })
            }
        })
        .collect();

    let snapshot = canonicalize_brush_library_snapshot(BrushLibrarySnapshot {
        presets: presets_by_id.into_values().collect(),
        tips: tips_by_id.into_values().collect(),
        groups: snapshot_groups,
    });

    BrushLibraryImportPlan {
        result: BrushLibraryImportResult {
            imported_preset_count,
            skipped_preset_count,
            imported_tip_count,
            skipped_tip_count,
            snapshot,
        },
        tip_asset_plans,
    }
}

fn build_groups_map(
    current_snapshot: &BrushLibrarySnapshot,
    presets_by_id: &HashMap<String, BrushLibraryPreset>,
) -> HashMap<String, Vec<String>> {
    let mut groups_by_name: HashMap<String, Vec<String>> = HashMap::new();

    for group in &current_snapshot.groups {
        let ids = groups_by_name.entry(group.name.clone()).or_default();
        for preset_id in &group.preset_ids {
            if let Some(preset) = presets_by_id.get(preset_id) {
                if preset.group.as_deref() == Some(group.name.as_str()) && !ids.contains(preset_id)
                {
                    ids.push(preset_id.clone());
                }
            }
        }
    }

    for preset in &current_snapshot.presets {
        let Some(group_name) = preset.group.as_ref() else {
            continue;
        };
        let ids = groups_by_name.entry(group_name.to_string()).or_default();
        if !ids.contains(&preset.preset.id) {
            ids.push(preset.preset.id.clone());
        }
    }

    groups_by_name
}

fn resolve_primary_tip_id(
    preset: &BrushPreset,
    tip_aliases: &HashMap<String, String>,
    tips_by_id: &HashMap<String, BrushTipResource>,
) -> Option<String> {
    if !preset.has_texture {
        return None;
    }

    tip_aliases
        .get(&preset.id)
        .cloned()
        .or_else(|| {
            preset
                .source_uuid
                .as_deref()
                .and_then(|uuid| tip_aliases.get(uuid))
                .cloned()
        })
        .or_else(|| resolve_tip_candidate(tips_by_id, &preset.id))
        .or_else(|| {
            preset
                .source_uuid
                .as_deref()
                .and_then(|uuid| find_tip_id_by_source_uuid(tips_by_id, uuid))
        })
}

fn resolve_tip_candidate(
    tips_by_id: &HashMap<String, BrushTipResource>,
    candidate: &str,
) -> Option<String> {
    if tips_by_id.contains_key(candidate) {
        return Some(candidate.to_string());
    }

    find_tip_id_by_source_uuid(tips_by_id, candidate)
}

fn find_tip_id_by_source_uuid(
    tips_by_id: &HashMap<String, BrushTipResource>,
    source_uuid: &str,
) -> Option<String> {
    tips_by_id
        .values()
        .find(|tip| tip.tip.source_uuid.as_deref() == Some(source_uuid))
        .map(|tip| tip.tip.id.clone())
}

fn find_tip_id_by_content_hash(
    tips_by_id: &HashMap<String, BrushTipResource>,
    content_hash: &str,
) -> Option<String> {
    tips_by_id
        .values()
        .find(|tip| hash_tip(&tip.tip) == content_hash)
        .map(|tip| tip.tip.id.clone())
}

fn find_preset_id_by_source_uuid(
    presets_by_id: &HashMap<String, BrushLibraryPreset>,
    source_uuid: &str,
) -> Option<String> {
    presets_by_id
        .values()
        .find(|preset| preset.preset.source_uuid.as_deref() == Some(source_uuid))
        .map(|preset| preset.preset.id.clone())
}

fn find_preset_id_by_content_hash(
    presets_by_id: &HashMap<String, BrushLibraryPreset>,
    content_hash: &str,
) -> Option<String> {
    presets_by_id
        .values()
        .find(|preset| hash_preset(&preset.preset, preset.tip_id.as_deref()) == content_hash)
        .map(|preset| preset.preset.id.clone())
}

fn ensure_unique_id<F>(preferred: &str, exists: F) -> String
where
    F: Fn(&str) -> bool,
{
    let trimmed = preferred.trim();
    let base = if trimmed.is_empty() {
        unique_id_token()
    } else {
        trimmed.to_string()
    };

    if !exists(&base) {
        return base;
    }

    let mut suffix = 1usize;
    loop {
        let candidate = format!("{}-{}", base, suffix);
        if !exists(&candidate) {
            return candidate;
        }
        suffix += 1;
    }
}

fn sanitize_optional_id(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

pub fn hash_tip(tip: &BrushPreset) -> String {
    let mut normalized = tip.clone();
    normalized.id.clear();
    normalized.name.clear();
    hash_serde(&("tip", normalized))
}

pub fn hash_preset(preset: &BrushPreset, tip_id: Option<&str>) -> String {
    let mut normalized = preset.clone();
    normalized.id.clear();
    normalized.name.clear();
    hash_serde(&("preset", normalized, tip_id))
}

fn hash_serde<T: Serialize>(value: &T) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn unique_id_token() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("{:x}{:x}", now.as_secs(), now.subsec_nanos())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::abr::import_shared::import_abr_from_bytes_with_assets;

    fn make_tip(id: &str, source_uuid: Option<&str>, name: &str) -> BrushPreset {
        BrushPreset {
            id: id.to_string(),
            source_uuid: source_uuid.map(ToString::to_string),
            name: name.to_string(),
            diameter: 32.0,
            spacing: 25.0,
            hardness: 80.0,
            angle: 0.0,
            roundness: 100.0,
            has_texture: true,
            is_computed: false,
            texture_width: Some(2),
            texture_height: Some(2),
            size_pressure: true,
            opacity_pressure: true,
            cursor_path: None,
            cursor_bounds: None,
            cursor_path_lod0: None,
            cursor_path_lod1: None,
            cursor_path_lod2: None,
            cursor_complexity_lod0: None,
            cursor_complexity_lod1: None,
            cursor_complexity_lod2: None,
            texture_settings: None,
            dual_brush_settings: None,
            shape_dynamics_enabled: None,
            shape_dynamics: None,
            scatter_enabled: None,
            scatter: None,
            color_dynamics_enabled: None,
            color_dynamics: None,
            transfer_enabled: None,
            transfer: None,
            wet_edge_enabled: None,
            buildup_enabled: None,
            noise_enabled: None,
            base_opacity: None,
            base_flow: None,
        }
    }

    fn make_preset(
        id: &str,
        source_uuid: Option<&str>,
        name: &str,
        dual_brush_id: Option<&str>,
    ) -> BrushPreset {
        let mut preset = make_tip(id, source_uuid, name);
        preset.dual_brush_settings = dual_brush_id.map(|brush_id| crate::abr::DualBrushSettings {
            enabled: true,
            brush_id: Some(brush_id.to_string()),
            brush_name: Some("Secondary".to_string()),
            mode: crate::abr::DualBlendMode::Darken,
            flip: false,
            size: 32.0,
            roundness: 100.0,
            size_ratio: 1.0,
            spacing: 0.25,
            scatter: 0.0,
            both_axes: false,
            count: 1,
        });
        preset
    }

    #[test]
    fn dedupes_tips_and_presets_by_source_uuid() {
        let current_snapshot = BrushLibrarySnapshot::default();
        let tip_a = make_tip("tip-a", Some("shared-tip"), "Tip A");
        let tip_b = make_tip("tip-b", Some("shared-tip"), "Tip B");
        let preset_a = make_preset("preset-a", Some("shared-preset"), "Preset A", None);
        let preset_b = make_preset("preset-b", Some("shared-preset"), "Preset B", None);

        let plan = merge_abr_import_into_library_snapshot(
            &current_snapshot,
            "C:/brushes/Test.abr",
            vec![preset_a, preset_b],
            vec![tip_a, tip_b],
        );

        assert_eq!(plan.result.imported_tip_count, 1);
        assert_eq!(plan.result.skipped_tip_count, 1);
        assert_eq!(plan.result.imported_preset_count, 1);
        assert_eq!(plan.result.skipped_preset_count, 1);
        assert_eq!(plan.result.snapshot.groups[0].preset_ids.len(), 1);
    }

    #[test]
    fn remaps_dual_brush_to_resolved_tip_id() {
        let current_snapshot = BrushLibrarySnapshot::default();
        let main_tip = make_tip("main-tip", Some("main-source"), "Main Tip");
        let secondary_tip = make_tip(
            "secondary-tip-generated",
            Some("secondary-source"),
            "Secondary Tip",
        );
        let secondary_duplicate = make_tip(
            "secondary-tip-duplicate",
            Some("secondary-source"),
            "Secondary Tip Copy",
        );
        let preset = make_preset(
            "main-tip",
            Some("main-source"),
            "Preset",
            Some("secondary-source"),
        );

        let plan = merge_abr_import_into_library_snapshot(
            &current_snapshot,
            "C:/brushes/Test.abr",
            vec![preset],
            vec![main_tip, secondary_tip.clone(), secondary_duplicate],
        );

        let imported = &plan.result.snapshot.presets[0];
        assert_eq!(imported.tip_id.as_deref(), Some("main-tip"));
        assert_eq!(
            imported
                .preset
                .dual_brush_settings
                .as_ref()
                .and_then(|dual| dual.brush_id.as_deref()),
            Some("secondary-tip-generated")
        );
    }

    #[test]
    fn liuyang_dual_brush_secondary_tip_is_present_after_merge() {
        let repo_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("workspace root should exist")
            .to_path_buf();
        let path = repo_root.join("abr").join("liuyang_paintbrushes.abr");
        if !path.exists() {
            return;
        }

        let data = std::fs::read(&path).expect("failed to read liuyang test abr");
        let imported =
            import_abr_from_bytes_with_assets(&data, None).expect("abr import should succeed");
        let plan = merge_abr_import_into_library_snapshot(
            &BrushLibrarySnapshot::default(),
            path.to_str().expect("path should be utf8"),
            imported.presets,
            imported.tips,
        );

        let preset = plan
            .result
            .snapshot
            .presets
            .iter()
            .find(|item| item.preset.name == "Sampled Brush 5 4")
            .expect("Sampled Brush 5 4 should exist after merge");
        let dual_brush_id = preset
            .preset
            .dual_brush_settings
            .as_ref()
            .and_then(|dual| dual.brush_id.as_deref())
            .expect("dual brush id should be remapped");

        assert!(
            plan.result
                .snapshot
                .tips
                .iter()
                .any(|tip| tip.tip.id == dual_brush_id),
            "remapped dual brush id should resolve to an existing tip"
        );
    }

    #[test]
    fn canonicalize_snapshot_uses_stable_id_tiebreakers() {
        let group = Some("Group".to_string());
        let left_preset = BrushLibraryPreset {
            preset: make_preset("preset-b", Some("preset-b"), "Same Name", None),
            tip_id: None,
            group: group.clone(),
            source: "source".to_string(),
            content_hash: "hash-b".to_string(),
        };
        let right_preset = BrushLibraryPreset {
            preset: make_preset("preset-a", Some("preset-a"), "Same Name", None),
            tip_id: None,
            group,
            source: "source".to_string(),
            content_hash: "hash-a".to_string(),
        };
        let left_tip = BrushTipResource {
            tip: make_tip("tip-b", Some("tip-b"), "Same Tip"),
            source: "source".to_string(),
            content_hash: "tip-hash-b".to_string(),
        };
        let right_tip = BrushTipResource {
            tip: make_tip("tip-a", Some("tip-a"), "Same Tip"),
            source: "source".to_string(),
            content_hash: "tip-hash-a".to_string(),
        };

        let snapshot = canonicalize_brush_library_snapshot(BrushLibrarySnapshot {
            presets: vec![left_preset, right_preset],
            tips: vec![left_tip, right_tip],
            groups: vec![BrushLibraryGroup {
                name: "Group".to_string(),
                preset_ids: vec!["preset-b".to_string(), "preset-a".to_string()],
            }],
        });

        assert_eq!(snapshot.presets[0].preset.id, "preset-a");
        assert_eq!(snapshot.presets[1].preset.id, "preset-b");
        assert_eq!(snapshot.tips[0].tip.id, "tip-a");
        assert_eq!(snapshot.tips[1].tip.id, "tip-b");
    }
}
