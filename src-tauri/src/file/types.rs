//! File operation IPC types.

use serde::{Deserialize, Serialize};
pub use sutu_core_formats::FileFormat;

/// Result of file save/load operations
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileOperationResult {
    pub success: bool,
    pub path: Option<String>,
    pub error: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        rename = "workspaceSynced"
    )]
    pub workspace_synced: Option<bool>,
}

impl FileOperationResult {
    pub fn success(path: String) -> Self {
        Self::success_with_workspace_sync(path, None)
    }

    pub fn success_with_workspace_sync(path: String, workspace_synced: Option<bool>) -> Self {
        Self {
            success: true,
            path: Some(path),
            error: None,
            workspace_synced,
        }
    }

    pub fn error(message: String) -> Self {
        Self {
            success: false,
            path: None,
            error: Some(message),
            workspace_synced: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::FileOperationResult;

    #[test]
    fn serializes_workspace_synced_when_present_and_omits_when_none() {
        let plain = serde_json::to_value(FileOperationResult::success("a.ora".to_string()))
            .expect("serialize plain result");
        assert!(plain.get("workspaceSynced").is_none());

        let synced = serde_json::to_value(FileOperationResult::success_with_workspace_sync(
            "a.ora".to_string(),
            Some(true),
        ))
        .expect("serialize synced result");
        assert_eq!(
            synced.get("workspaceSynced"),
            Some(&serde_json::json!(true))
        );

        let unsynced = serde_json::to_value(FileOperationResult::success_with_workspace_sync(
            "a.ora".to_string(),
            Some(false),
        ))
        .expect("serialize unsynced result");
        assert_eq!(
            unsynced.get("workspaceSynced"),
            Some(&serde_json::json!(false))
        );
    }
}
