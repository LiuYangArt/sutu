use crate::abr::{AbrBrush, AbrParser, BrushPreset, CursorLodPathLenLimits};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[cfg(all(feature = "parallel-import", not(target_arch = "wasm32")))]
use rayon::prelude::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternInfo {
    pub id: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbrBenchmark {
    pub total_ms: f64,
    pub read_ms: f64,
    pub parse_ms: f64,
    pub cache_ms: f64,
    pub brush_count: usize,
    pub pattern_count: usize,
    pub raw_bytes: usize,
    pub compressed_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAbrResult {
    pub presets: Vec<BrushPreset>,
    pub tips: Vec<BrushPreset>,
    pub patterns: Vec<PatternInfo>,
    pub benchmark: AbrBenchmark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipTexturePayload {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub gray_bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatternPayload {
    pub id: String,
    pub width: u32,
    pub height: u32,
    pub rgba_bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbrImportWarning {
    pub code: String,
    pub message_key: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportAbrWithAssetsResult {
    pub presets: Vec<BrushPreset>,
    pub tips: Vec<BrushPreset>,
    pub patterns: Vec<PatternInfo>,
    pub tip_textures: Vec<TipTexturePayload>,
    pub pattern_payloads: Vec<PatternPayload>,
    pub warnings: Vec<AbrImportWarning>,
    pub benchmark: AbrBenchmark,
}

#[derive(Debug)]
struct PendingPresetBuild {
    order: usize,
    is_tip_only: bool,
    brush: AbrBrush,
    id: String,
}

#[derive(Debug)]
struct BuiltPreset {
    order: usize,
    is_tip_only: bool,
    preset: BrushPreset,
    tip_texture: Option<TipTexturePayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportAbrOptions {
    pub cursor_lod: Option<ImportAbrCursorLodOptions>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImportAbrCursorLodOptions {
    pub lod0_path_len_soft_limit: Option<u32>,
    pub lod1_path_len_limit: Option<u32>,
    pub lod2_path_len_limit: Option<u32>,
}

fn normalize_cursor_path_len_limit(value: Option<u32>, default_value: usize) -> usize {
    const MIN_LIMIT: usize = 512;
    const MAX_LIMIT: usize = 2_000_000;
    let raw = value.map(|v| v as usize).unwrap_or(default_value);
    raw.clamp(MIN_LIMIT, MAX_LIMIT)
}

pub fn resolve_cursor_lod_path_len_limits(
    options: Option<&ImportAbrOptions>,
) -> CursorLodPathLenLimits {
    let cursor_lod = options.and_then(|opts| opts.cursor_lod.as_ref());
    CursorLodPathLenLimits {
        lod0_path_len_soft_limit: normalize_cursor_path_len_limit(
            cursor_lod.and_then(|value| value.lod0_path_len_soft_limit),
            CursorLodPathLenLimits::default().lod0_path_len_soft_limit,
        ),
        lod1_path_len_limit: normalize_cursor_path_len_limit(
            cursor_lod.and_then(|value| value.lod1_path_len_limit),
            CursorLodPathLenLimits::default().lod1_path_len_limit,
        ),
        lod2_path_len_limit: normalize_cursor_path_len_limit(
            cursor_lod.and_then(|value| value.lod2_path_len_limit),
            CursorLodPathLenLimits::default().lod2_path_len_limit,
        ),
    }
}

pub fn build_preset_with_id(
    brush: AbrBrush,
    id: String,
    cursor_lod_limits: CursorLodPathLenLimits,
) -> BrushPreset {
    let mut preset = BrushPreset::from_abr_with_cursor_lod(brush, cursor_lod_limits);
    preset.id = id;
    preset
}

fn build_warning(code: &str, message_key: &str, count: usize) -> Option<AbrImportWarning> {
    if count == 0 {
        return None;
    }

    Some(AbrImportWarning {
        code: code.to_string(),
        message_key: message_key.to_string(),
        count,
    })
}

fn now_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now()
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    }
}

fn build_import_result_with_assets(
    data: &[u8],
    read_ms: f64,
    options: Option<&ImportAbrOptions>,
) -> Result<ImportAbrWithAssetsResult, String> {
    let total_start_ms = now_ms();
    let cursor_lod_limits = resolve_cursor_lod_path_len_limits(options);

    let parse_start_ms = now_ms();
    let abr_file =
        AbrParser::parse(data).map_err(|err| format!("Failed to parse ABR file: {err}"))?;
    let parse_ms = (now_ms() - parse_start_ms).max(0.0);

    let cache_start_ms = now_ms();
    let mut raw_bytes: usize = 0;
    let mut pattern_decode_failures: usize = 0;
    let mut texture_pattern_resolved_by_name: usize = 0;
    let mut unresolved_texture_links: usize = 0;
    let mut duplicate_id_count: usize = 0;

    let mut pattern_infos: Vec<PatternInfo> = Vec::new();
    let mut pattern_payloads: Vec<PatternPayload> = Vec::new();
    let mut pattern_name_map: HashMap<String, String> = HashMap::new();

    for pattern in &abr_file.patterns {
        let (rgba_data, actual_width, actual_height) = match pattern.decode_image_with_dimensions()
        {
            Some(result) => result,
            None => {
                pattern_decode_failures += 1;
                continue;
            }
        };

        if pattern.id.is_empty() {
            pattern_decode_failures += 1;
            continue;
        }

        pattern_infos.push(PatternInfo {
            id: pattern.id.clone(),
            name: pattern.name.clone(),
            width: actual_width,
            height: actual_height,
            mode: pattern.mode_name().to_string(),
        });

        pattern_payloads.push(PatternPayload {
            id: pattern.id.clone(),
            width: actual_width,
            height: actual_height,
            rgba_bytes: rgba_data,
        });

        pattern_name_map.insert(pattern.name.clone(), pattern.id.clone());
        raw_bytes += pattern.data.len();
    }

    let mut pending_preset_builds: Vec<PendingPresetBuild> =
        Vec::with_capacity(abr_file.brushes.len());
    let mut id_counts: HashMap<String, usize> = HashMap::new();

    for (order, mut brush) in abr_file.brushes.into_iter().enumerate() {
        let is_tip_only = brush.is_tip_only;

        if let Some(ref mut tex) = brush.texture_settings {
            let mut resolved = false;

            if let Some(ref pid) = tex.pattern_id {
                if pattern_infos.iter().any(|p| p.id == *pid) {
                    resolved = true;
                }
            }

            if !resolved {
                if let Some(ref pname) = tex.pattern_name {
                    if let Some(mapped_id) = pattern_name_map.get(pname) {
                        tex.pattern_id = Some(mapped_id.clone());
                        texture_pattern_resolved_by_name += 1;
                        resolved = true;
                    }
                }
            }

            if !resolved && tex.enabled {
                unresolved_texture_links += 1;
            }
        }

        let base_id = brush
            .uuid
            .clone()
            .unwrap_or_else(|| format!("generated-{order}"));
        let count = id_counts.entry(base_id.clone()).or_insert(0);
        let id = if *count == 0 {
            base_id.clone()
        } else {
            format!("{}-{}", base_id, count)
        };
        *count += 1;

        if id != base_id {
            duplicate_id_count += 1;
        }

        if !brush.is_computed {
            if let Some(tip) = brush.tip_image.as_ref() {
                raw_bytes += tip.data.len();
            }
        }

        pending_preset_builds.push(PendingPresetBuild {
            order,
            is_tip_only,
            brush,
            id,
        });
    }

    #[cfg(all(feature = "parallel-import", not(target_arch = "wasm32")))]
    let mut built_presets: Vec<BuiltPreset> = pending_preset_builds
        .into_par_iter()
        .map(|pending| {
            let tip_texture = if !pending.brush.is_computed {
                pending
                    .brush
                    .tip_image
                    .as_ref()
                    .map(|tip| TipTexturePayload {
                        id: pending.id.clone(),
                        width: tip.width,
                        height: tip.height,
                        gray_bytes: tip.data.clone(),
                    })
            } else {
                None
            };

            let preset = build_preset_with_id(pending.brush, pending.id, cursor_lod_limits);
            BuiltPreset {
                order: pending.order,
                is_tip_only: pending.is_tip_only,
                preset,
                tip_texture,
            }
        })
        .collect();

    #[cfg(not(all(feature = "parallel-import", not(target_arch = "wasm32"))))]
    let mut built_presets: Vec<BuiltPreset> = pending_preset_builds
        .into_iter()
        .map(|pending| {
            let tip_texture = if !pending.brush.is_computed {
                pending
                    .brush
                    .tip_image
                    .as_ref()
                    .map(|tip| TipTexturePayload {
                        id: pending.id.clone(),
                        width: tip.width,
                        height: tip.height,
                        gray_bytes: tip.data.clone(),
                    })
            } else {
                None
            };

            let preset = build_preset_with_id(pending.brush, pending.id, cursor_lod_limits);
            BuiltPreset {
                order: pending.order,
                is_tip_only: pending.is_tip_only,
                preset,
                tip_texture,
            }
        })
        .collect();

    built_presets.sort_unstable_by_key(|item| item.order);

    let mut presets: Vec<BrushPreset> = Vec::with_capacity(built_presets.len());
    let mut tips: Vec<BrushPreset> = Vec::with_capacity(built_presets.len());
    let mut tip_textures: Vec<TipTexturePayload> = Vec::new();

    for item in built_presets {
        if let Some(texture) = item.tip_texture {
            tip_textures.push(texture);
        }

        if item.is_tip_only {
            tips.push(item.preset);
            continue;
        }

        presets.push(item.preset.clone());
        tips.push(item.preset);
    }

    let brush_count = presets.len();
    let pattern_count = pattern_infos.len();
    let cache_ms = (now_ms() - cache_start_ms).max(0.0);
    let total_ms = (now_ms() - total_start_ms).max(0.0);
    let warnings = [
        build_warning(
            "pattern_decode_failed",
            "abrImport.warning.patternDecodeFailed",
            pattern_decode_failures,
        ),
        build_warning(
            "pattern_resolved_by_name",
            "abrImport.warning.texturePatternResolvedByName",
            texture_pattern_resolved_by_name,
        ),
        build_warning(
            "unresolved_texture_link",
            "abrImport.warning.texturePatternUnresolved",
            unresolved_texture_links,
        ),
        build_warning(
            "duplicate_brush_id",
            "abrImport.warning.duplicateBrushId",
            duplicate_id_count,
        ),
    ]
    .into_iter()
    .flatten()
    .collect();

    Ok(ImportAbrWithAssetsResult {
        presets,
        tips,
        patterns: pattern_infos,
        tip_textures,
        pattern_payloads,
        warnings,
        benchmark: AbrBenchmark {
            total_ms,
            read_ms,
            parse_ms,
            cache_ms,
            brush_count,
            pattern_count,
            raw_bytes,
            compressed_bytes: 0,
        },
    })
}

pub fn import_abr_from_bytes_with_assets(
    data: &[u8],
    options: Option<&ImportAbrOptions>,
) -> Result<ImportAbrWithAssetsResult, String> {
    build_import_result_with_assets(data, 0.0, options)
}

pub fn import_abr_from_path_with_assets(
    path: &str,
    options: Option<&ImportAbrOptions>,
) -> Result<ImportAbrWithAssetsResult, String> {
    let read_start = now_ms();
    let data = std::fs::read(path).map_err(|err| format!("Failed to read file: {err}"))?;
    let read_ms = (now_ms() - read_start).max(0.0);
    build_import_result_with_assets(&data, read_ms, options)
}

impl ImportAbrWithAssetsResult {
    pub fn metadata_only(&self) -> ImportAbrResult {
        ImportAbrResult {
            presets: self.presets.clone(),
            tips: self.tips.clone(),
            patterns: self.patterns.clone(),
            benchmark: self.benchmark.clone(),
        }
    }
}
