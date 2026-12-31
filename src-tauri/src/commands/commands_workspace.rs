use super::commands_workspace_raw::workspace_recovery_response;
use crate::app_meta::APP_LOG_TARGET;
use crate::core::contracts::ProjectDataCore;
use crate::workspace::{
    close_sutu_session as close_sutu_session_impl,
    list_sutu_checkpoints as list_sutu_checkpoints_impl,
    list_workspace_checkpoints as list_workspace_checkpoints_impl,
    load_sutu_board as load_sutu_board_impl,
    load_sutu_canvas_snapshot as load_sutu_canvas_snapshot_impl,
    load_sutu_canvas_snapshot_transport as load_sutu_canvas_snapshot_transport_impl,
    load_sutu_checkpoint as load_sutu_checkpoint_impl,
    load_workspace_checkpoint as load_workspace_checkpoint_impl,
    load_workspace_recovery as load_workspace_recovery_impl,
    save_sutu_board as save_sutu_board_impl, save_sutu_checkpoint as save_sutu_checkpoint_impl,
    save_workspace_checkpoint_with_metrics, touch_sutu_session as touch_sutu_session_impl,
    SutuBoardLoadResult, SutuBoardSaveRequest, SutuBoardSaveResult, SutuCanvasLoadPayloadV2,
    SutuCheckpointSaveRequest, SutuCheckpointSaveResult, SutuCheckpointSummary,
    WorkspaceCheckpointSaveRequest, WorkspaceCheckpointSaveResult, WorkspaceCheckpointSummary,
};
use std::time::{SystemTime, UNIX_EPOCH};

#[tauri::command]
pub async fn log_frontend_event(message: String) -> Result<(), String> {
    tracing::info!(target: APP_LOG_TARGET, "{}", message);
    Ok(())
}

#[tauri::command]
pub async fn save_workspace_checkpoint(
    request: WorkspaceCheckpointSaveRequest,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        tracing::info!(
            target: APP_LOG_TARGET,
            "[workspace] save_workspace_checkpoint received: reason={} size={}x{} layers={} clear_recoverable={}",
            request.reason.as_str(),
            request.project.width,
            request.project.height,
            request.project.layers.len(),
            request.clear_recoverable
        );
        save_workspace_checkpoint_with_metrics(request, "json", 0.0)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn dismiss_workspace_recovery(checkpoint_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace::sqlite_adapter::dismiss_workspace_recovery(&checkpoint_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_workspace_recovery() -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(|| {
        workspace_recovery_response(load_workspace_recovery_impl()?)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn list_workspace_checkpoints() -> Result<Vec<WorkspaceCheckpointSummary>, String> {
    list_workspace_checkpoints_impl()
}

#[tauri::command]
pub async fn load_workspace_checkpoint(
    checkpoint_id: String,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        workspace_recovery_response(load_workspace_checkpoint_impl(&checkpoint_id)?)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn save_sutu_checkpoint(
    request: SutuCheckpointSaveRequest,
) -> Result<SutuCheckpointSaveResult, String> {
    tauri::async_runtime::spawn_blocking(move || save_sutu_checkpoint_impl(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn list_sutu_checkpoints(path: String) -> Result<Vec<SutuCheckpointSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || list_sutu_checkpoints_impl(&path))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_sutu_checkpoint(
    path: String,
    checkpoint_id: String,
) -> Result<Option<SutuBoardLoadResult>, String> {
    tauri::async_runtime::spawn_blocking(move || load_sutu_checkpoint_impl(&path, &checkpoint_id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn save_sutu_board(request: SutuBoardSaveRequest) -> Result<SutuBoardSaveResult, String> {
    tauri::async_runtime::spawn_blocking(move || save_sutu_board_impl(request))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_sutu_board(
    path: String,
    include_managed_snapshots: bool,
    acquire_session: bool,
) -> Result<SutuBoardLoadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_sutu_board_impl(&path, include_managed_snapshots, acquire_session)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_sutu_canvas_snapshot(
    path: String,
    item_id: String,
) -> Result<Option<ProjectDataCore>, String> {
    tauri::async_runtime::spawn_blocking(move || load_sutu_canvas_snapshot_impl(&path, &item_id))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn load_sutu_canvas_snapshot_transport(
    path: String,
    item_id: String,
) -> Result<Option<SutuCanvasLoadPayloadV2>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_sutu_canvas_snapshot_transport_impl(&path, &item_id)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn touch_sutu_session(path: String, session_id: String) -> Result<bool, String> {
    touch_sutu_session_impl(&path, &session_id, unix_timestamp_ms())
}

#[tauri::command]
pub async fn close_sutu_session(path: String, session_id: String) -> Result<bool, String> {
    close_sutu_session_impl(&path, &session_id, unix_timestamp_ms())
}

fn unix_timestamp_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

#[tauri::command]
pub async fn append_layer_revision(
    request: crate::workspace::sqlite_adapter::LayerRevision,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace::sqlite_adapter::append_layer_revision(request)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_clear_undo(
    checkpoint_id: String,
) -> Result<Option<crate::workspace::sqlite_adapter::LayerRevision>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::workspace::sqlite_adapter::load_clear_undo(checkpoint_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
