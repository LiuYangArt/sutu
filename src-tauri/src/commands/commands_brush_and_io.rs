use super::get_tablet_state;
use crate::abr::import_shared::{
    import_abr_from_path_with_assets, ImportAbrOptions, ImportAbrResult,
};
use crate::brush::library as brush_library;
use crate::brush::library::{
    BrushLibraryImportResult, BrushLibraryPreset, BrushLibraryPresetPayload, BrushLibrarySnapshot,
};
use crate::brush::soft_dab::{render_soft_dab, GaussParams};
use crate::brush::{cache_brush_gray_ref, cache_pattern_rgba};
use crate::core::adapters::{project_core_to_legacy, project_legacy_to_core};
use crate::core::contracts::ProjectDataCore;
use crate::file::{FileFormat, FileOperationResult, ProjectData};
use crate::input::InputPhase;
use crate::pattern::{
    self, AddPatternFromBrushResult, ImportResult as PatternImportResult, PatternMode,
    PatternResource,
};
use crate::workspace::{
    save_workspace_checkpoint as save_workspace_checkpoint_impl, WorkspaceCheckpointReason,
    WorkspaceCheckpointSaveRequest,
};
use serde::Deserialize;
use std::fs;
use std::path::Path;

/// Push pointer event from frontend (for PointerEvent backend)
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointerEventPayload {
    pub x: f32,
    pub y: f32,
    pub pressure: f32,
    pub tilt_x: f32,
    pub tilt_y: f32,
    pub rotation: Option<f32>,
    pub pointer_id: Option<u32>,
    pub phase: Option<InputPhase>,
    pub device_time_us: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCheckpointOptions {
    pub reason: WorkspaceCheckpointReason,
    pub source_file_path: Option<String>,
    pub source_format_hint: Option<FileFormat>,
    #[serde(default)]
    pub clear_recoverable: bool,
    #[serde(default)]
    pub keep_autosave_count: Option<u32>,
}

pub(crate) fn build_workspace_checkpoint_request(
    project: ProjectDataCore,
    options: WorkspaceCheckpointOptions,
) -> WorkspaceCheckpointSaveRequest {
    WorkspaceCheckpointSaveRequest {
        project,
        reason: options.reason,
        source_file_path: options.source_file_path,
        source_format_hint: options.source_format_hint,
        clear_recoverable: options.clear_recoverable,
        keep_autosave_count: options.keep_autosave_count,
    }
}

#[tauri::command]
pub fn push_pointer_event(payload: PointerEventPayload) -> Result<(), String> {
    let state = get_tablet_state();
    let state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

    if let Some(pointer) = &state.pointer {
        pointer.push_input(
            payload.x,
            payload.y,
            payload.pressure,
            payload.tilt_x,
            payload.tilt_y,
            payload.rotation.unwrap_or(0.0),
            payload.pointer_id.unwrap_or(0),
            payload.phase.unwrap_or(InputPhase::Move),
            payload.device_time_us,
        );
    }

    Ok(())
}

/// Dirty rectangle from soft dab rendering
pub type SoftDabResult = (Vec<u8>, (usize, usize, usize, usize));

/// Stamp a soft brush dab using SIMD-optimized Gaussian mask
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn stamp_soft_dab(
    buffer: Vec<u8>,
    buffer_width: usize,
    buffer_height: usize,
    cx: f32,
    cy: f32,
    radius: f32,
    hardness: f32,
    roundness: f32,
    color: (u8, u8, u8),
    flow: f32,
    dab_opacity: f32,
) -> Result<SoftDabResult, String> {
    let expected_size = buffer_width * buffer_height * 4;
    if buffer.len() != expected_size {
        return Err(format!(
            "Buffer size mismatch: expected {}, got {}",
            expected_size,
            buffer.len()
        ));
    }

    let mut buffer = buffer;
    let params = GaussParams::new(hardness, radius, roundness);

    let dirty_rect = render_soft_dab(
        &mut buffer,
        buffer_width,
        buffer_height,
        cx,
        cy,
        radius,
        &params,
        color,
        flow,
        dab_opacity,
    );

    Ok((buffer, dirty_rect))
}

#[tauri::command]
pub async fn import_abr_file(
    path: String,
    options: Option<ImportAbrOptions>,
) -> Result<ImportAbrResult, String> {
    import_abr_file_internal(&path, options.as_ref())
}

#[tauri::command]
pub async fn import_abr_to_brush_library(
    path: String,
    options: Option<ImportAbrOptions>,
) -> Result<BrushLibraryImportResult, String> {
    let shared = import_abr_from_path_with_assets(&path, options.as_ref())?;

    for pattern in &shared.pattern_payloads {
        let metadata = shared
            .patterns
            .iter()
            .find(|item| item.id == pattern.id)
            .cloned()
            .ok_or_else(|| format!("Pattern metadata missing for {}", pattern.id))?;
        cache_pattern_rgba(
            pattern.id.clone(),
            pattern.rgba_bytes.clone(),
            pattern.width,
            pattern.height,
            metadata.name,
            metadata.mode,
        );
    }

    for texture in &shared.tip_textures {
        cache_brush_gray_ref(
            texture.id.clone(),
            &texture.gray_bytes,
            texture.width,
            texture.height,
            String::new(),
        );
    }

    brush_library::import_from_abr(&path, shared.presets, shared.tips)
}

fn import_abr_file_internal(
    path: &str,
    options: Option<&ImportAbrOptions>,
) -> Result<ImportAbrResult, String> {
    let mut shared = import_abr_from_path_with_assets(path, options)?;

    for pattern in &shared.pattern_payloads {
        let metadata = shared
            .patterns
            .iter()
            .find(|item| item.id == pattern.id)
            .cloned()
            .ok_or_else(|| format!("Pattern metadata missing for {}", pattern.id))?;
        cache_pattern_rgba(
            pattern.id.clone(),
            pattern.rgba_bytes.clone(),
            pattern.width,
            pattern.height,
            metadata.name,
            metadata.mode,
        );
    }

    for texture in &shared.tip_textures {
        cache_brush_gray_ref(
            texture.id.clone(),
            &texture.gray_bytes,
            texture.width,
            texture.height,
            String::new(),
        );
    }

    let (_, compressed_bytes) = crate::brush::get_brush_cache_stats();
    shared.benchmark.compressed_bytes = compressed_bytes;
    Ok(shared.metadata_only())
}

#[tauri::command]
pub async fn save_project(
    path: String,
    format: FileFormat,
    project: ProjectData,
) -> Result<FileOperationResult, String> {
    let project_core = project_legacy_to_core(&project)?;
    save_project_v2(path, format, project_core, None).await
}

#[tauri::command]
pub async fn save_project_v2(
    path: String,
    format: FileFormat,
    project: ProjectDataCore,
    workspace_checkpoint: Option<WorkspaceCheckpointOptions>,
) -> Result<FileOperationResult, String> {
    tracing::info!("Saving project to: {} (format: {:?})", path, format);

    let save_path = path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let path_ref = Path::new(&save_path);
        crate::core::formats::save_project_core(path_ref, format, &project)?;
        if let Some(options) = workspace_checkpoint {
            let request = build_workspace_checkpoint_request(project, options);
            if let Err(error) = save_workspace_checkpoint_impl(request) {
                tracing::warn!(
                    "Failed to sync desktop workspace after manual save: {}",
                    error
                );
            }
        }
        Ok::<(), crate::core::errors::CoreError>(())
    })
    .await
    .map_err(|error| error.to_string())?;

    match result {
        Ok(()) => {
            tracing::info!("Project saved successfully: {}", path);
            Ok(FileOperationResult::success(path))
        }
        Err(e) => {
            tracing::error!("Failed to save project: {}", e);
            Ok(FileOperationResult::error(e.to_string()))
        }
    }
}

#[tauri::command]
pub async fn load_project(path: String) -> Result<ProjectData, String> {
    let project_core = load_project_v2(path).await?;
    Ok(project_core_to_legacy(&project_core))
}

#[tauri::command]
pub async fn load_project_v2(path: String) -> Result<ProjectDataCore, String> {
    tracing::info!("Loading project from: {}", path);

    let load_path = path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let path_ref = Path::new(&load_path);
        crate::core::formats::load_project_core(path_ref)
    })
    .await
    .map_err(|error| error.to_string())?;

    match result {
        Ok(project) => {
            tracing::info!(
                "Project loaded: {}x{}, {} layers",
                project.width,
                project.height,
                project.layers.len()
            );

            if let Some(ref benchmark) = project.benchmark {
                crate::benchmark::start_session(benchmark.clone());
            }

            Ok(project)
        }
        Err(e) => {
            tracing::error!("Failed to load project: {}", e);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub fn report_benchmark(session_id: String, phase: String, duration_ms: f64) -> Option<String> {
    crate::benchmark::report_phase(&session_id, &phase, duration_ms)
}

#[tauri::command]
pub fn detect_file_format(path: String) -> Option<FileFormat> {
    FileFormat::from_path(&path)
}

#[tauri::command]
pub fn delete_file_if_exists(path: String) -> Result<(), String> {
    let path_ref = Path::new(&path);
    if !path_ref.exists() {
        return Ok(());
    }
    std::fs::remove_file(path_ref).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn write_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("path cannot be empty".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let path_ref = Path::new(&path);
        if let Some(parent) = path_ref
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent).map_err(|error| {
                format!(
                    "Failed to create export directory {}: {}",
                    parent.display(),
                    error
                )
            })?;
        }
        fs::write(path_ref, bytes).map_err(|error| format!("Failed to write {}: {}", path, error))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn reveal_in_explorer(path: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("path cannot be empty".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = path;
        Err("reveal_in_explorer is only supported on Windows".to_string())
    }
}

#[tauri::command]
pub fn get_brush_library() -> BrushLibrarySnapshot {
    brush_library::get_library_snapshot()
}

#[tauri::command]
pub fn rename_brush_preset(id: String, new_name: String) -> Result<(), String> {
    brush_library::rename_preset(&id, new_name)
}

#[tauri::command]
pub fn delete_brush_preset(id: String) -> Result<(), String> {
    brush_library::delete_preset(&id)
}

#[tauri::command]
pub fn move_brush_preset_to_group(id: String, group: String) -> Result<(), String> {
    brush_library::move_preset_to_group(&id, group)
}

#[tauri::command]
pub fn rename_brush_group(old_name: String, new_name: String) -> Result<(), String> {
    brush_library::rename_group(&old_name, new_name)
}

#[tauri::command]
pub fn delete_brush_group(group_name: String) -> Result<(), String> {
    brush_library::delete_group(&group_name)
}

#[tauri::command]
pub fn save_brush_preset(payload: BrushLibraryPresetPayload) -> Result<BrushLibraryPreset, String> {
    brush_library::save_preset(payload)
}

#[tauri::command]
pub fn save_brush_preset_as(
    payload: BrushLibraryPresetPayload,
    new_name: String,
    target_group: Option<String>,
) -> Result<BrushLibraryPreset, String> {
    brush_library::save_preset_as(payload, new_name, target_group)
}

#[tauri::command]
pub fn get_patterns() -> Vec<PatternResource> {
    pattern::library::get_all_patterns()
}

#[tauri::command]
pub async fn import_pat_file(path: String) -> Result<PatternImportResult, String> {
    let path_ref = Path::new(&path);
    pattern::library::import_pat_file(path_ref)
}

#[tauri::command]
pub fn add_pattern_from_brush(
    pattern_id: String,
    name: Option<String>,
) -> Result<AddPatternFromBrushResult, String> {
    let cached = crate::brush::get_cached_pattern(&pattern_id)
        .ok_or_else(|| format!("Pattern not found in cache: {}", pattern_id))?;

    let rgba_data = lz4_flex::decompress_size_prepended(&cached.data)
        .map_err(|e| format!("Failed to decompress pattern {}: {}", pattern_id, e))?;

    let mode = match cached.mode.as_str() {
        "Grayscale" => PatternMode::Grayscale,
        "RGB" => PatternMode::RGB,
        "Indexed" => PatternMode::Indexed,
        other => return Err(format!("Unsupported pattern mode '{}'", other)),
    };

    let resolved_name = name
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if cached.name.trim().is_empty() {
                format!("Brush Pattern {}", pattern_id)
            } else {
                cached.name.clone()
            }
        });

    pattern::library::add_from_brush(
        &pattern_id,
        resolved_name,
        rgba_data,
        cached.width,
        cached.height,
        mode,
    )
}

#[tauri::command]
pub fn delete_pattern(id: String) -> Result<(), String> {
    pattern::library::delete_pattern(&id)
}

#[tauri::command]
pub fn rename_pattern(id: String, new_name: String) -> Result<(), String> {
    pattern::library::rename_pattern(&id, new_name)
}

#[tauri::command]
pub fn move_pattern_to_group(id: String, group: String) -> Result<(), String> {
    pattern::library::move_to_group(&id, group)
}

#[tauri::command]
pub fn rename_pattern_group(old_name: String, new_name: String) -> Result<(), String> {
    pattern::library::rename_group(&old_name, new_name)
}
