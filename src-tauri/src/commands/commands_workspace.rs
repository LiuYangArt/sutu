use crate::workspace::{
    list_workspace_checkpoints as list_workspace_checkpoints_impl,
    load_sutu_board as load_sutu_board_impl,
    load_workspace_checkpoint as load_workspace_checkpoint_impl,
    load_workspace_recovery as load_workspace_recovery_impl,
    save_sutu_board as save_sutu_board_impl,
    save_workspace_checkpoint as save_workspace_checkpoint_impl, SutuBoardLoadResult,
    SutuBoardSaveRequest, SutuBoardSaveResult, WorkspaceCheckpointSaveRequest,
    WorkspaceCheckpointSaveResult, WorkspaceCheckpointSummary, WorkspaceRecoveryPayload,
};

#[tauri::command]
pub async fn save_workspace_checkpoint(
    request: WorkspaceCheckpointSaveRequest,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    save_workspace_checkpoint_impl(request)
}

#[tauri::command]
pub async fn load_workspace_recovery() -> Result<Option<WorkspaceRecoveryPayload>, String> {
    load_workspace_recovery_impl()
}

#[tauri::command]
pub async fn list_workspace_checkpoints() -> Result<Vec<WorkspaceCheckpointSummary>, String> {
    list_workspace_checkpoints_impl()
}

#[tauri::command]
pub async fn load_workspace_checkpoint(
    checkpoint_id: String,
) -> Result<Option<WorkspaceRecoveryPayload>, String> {
    load_workspace_checkpoint_impl(&checkpoint_id)
}

#[tauri::command]
pub async fn save_sutu_board(request: SutuBoardSaveRequest) -> Result<SutuBoardSaveResult, String> {
    save_sutu_board_impl(request)
}

#[tauri::command]
pub async fn load_sutu_board(
    path: String,
    include_managed_snapshots: bool,
) -> Result<SutuBoardLoadResult, String> {
    load_sutu_board_impl(&path, include_managed_snapshots)
}
