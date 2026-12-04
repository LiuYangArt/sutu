//! File operation IPC types.

use serde::{Deserialize, Serialize};
pub use sutu_core_formats::FileFormat;

/// Result of file save/load operations
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileOperationResult {
    pub success: bool,
    pub path: Option<String>,
    pub error: Option<String>,
}

impl FileOperationResult {
    pub fn success(path: String) -> Self {
        Self {
            success: true,
            path: Some(path),
            error: None,
        }
    }

    pub fn error(message: String) -> Self {
        Self {
            success: false,
            path: None,
            error: Some(message),
        }
    }
}
