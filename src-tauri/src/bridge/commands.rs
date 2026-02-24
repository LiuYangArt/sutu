use crate::bridge::runtime::{
    global_bridge_runtime, BridgeCachedFrameInfo, BridgeConfigUpdate, BridgeStatus,
};

fn to_tauri_error(error: crate::bridge::errors::BridgeRuntimeErrorInfo) -> String {
    format!("{}: {}", error.code, error.message)
}

#[tauri::command]
pub fn bridge_get_status() -> Result<BridgeStatus, String> {
    Ok(global_bridge_runtime().get_status())
}

#[tauri::command]
pub fn bridge_set_config(config: BridgeConfigUpdate) -> Result<BridgeStatus, String> {
    global_bridge_runtime()
        .set_config(config)
        .map_err(to_tauri_error)
}

#[tauri::command]
pub fn bridge_enable_connection() -> Result<BridgeStatus, String> {
    global_bridge_runtime()
        .enable_connection()
        .map_err(to_tauri_error)
}

#[tauri::command]
pub fn bridge_disable_connection() -> Result<BridgeStatus, String> {
    global_bridge_runtime()
        .disable_connection()
        .map_err(to_tauri_error)
}

#[tauri::command]
pub fn bridge_manual_connect() -> Result<BridgeStatus, String> {
    global_bridge_runtime()
        .manual_connect()
        .map_err(to_tauri_error)
}

#[tauri::command]
pub fn bridge_cache_latest_frame_for_layer(
    layer_id: String,
    preferred_width: Option<u32>,
    preferred_height: Option<u32>,
) -> Result<BridgeCachedFrameInfo, String> {
    global_bridge_runtime()
        .cache_latest_frame_for_layer(layer_id, preferred_width, preferred_height)
        .map_err(to_tauri_error)
}

#[tauri::command]
pub fn bridge_set_stream_target_size(
    target_width: Option<u32>,
    target_height: Option<u32>,
) -> Result<BridgeStatus, String> {
    Ok(global_bridge_runtime().set_stream_target_size(target_width, target_height))
}
