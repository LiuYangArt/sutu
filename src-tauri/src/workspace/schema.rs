use crate::file::FileFormat;
use serde::{Deserialize, Serialize};
use sutu_core_formats::ProjectDataCore;

pub const WORKSPACE_SCHEMA_VERSION: i64 = 1;
pub const AUTOSAVE_CHECKPOINT_KEEP_COUNT: usize = 8;
pub const HEAD_ACTIVE: &str = "active";
pub const HEAD_RECOVERABLE: &str = "recoverable";
pub const HEAD_LAST_MANUAL_SYNC: &str = "last_manual_sync";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceCheckpointReason {
    Autosave,
    ManualSaveSync,
    CrashRecovery,
    ImportedFile,
}

impl WorkspaceCheckpointReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Autosave => "autosave",
            Self::ManualSaveSync => "manual-save-sync",
            Self::CrashRecovery => "crash-recovery",
            Self::ImportedFile => "imported-file",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "autosave" => Some(Self::Autosave),
            "manual-save-sync" => Some(Self::ManualSaveSync),
            "crash-recovery" => Some(Self::CrashRecovery),
            "imported-file" => Some(Self::ImportedFile),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCheckpointSaveRequest {
    pub project: ProjectDataCore,
    pub reason: WorkspaceCheckpointReason,
    pub source_file_path: Option<String>,
    pub source_format_hint: Option<FileFormat>,
    #[serde(default)]
    pub clear_recoverable: bool,
    #[serde(default)]
    pub keep_autosave_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCheckpointSaveResult {
    pub checkpoint_id: String,
    pub workspace_db_path: String,
    pub recoverable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecoveryPayload {
    #[serde(default)]
    pub journal_degraded: bool,
    #[serde(default)]
    pub journal_revision: u64,
    pub checkpoint_id: String,
    pub reason: WorkspaceCheckpointReason,
    pub created_at_ms: i64,
    pub source_file_path: Option<String>,
    pub source_format_hint: Option<FileFormat>,
    pub project: ProjectDataCore,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCheckpointSummary {
    pub checkpoint_id: String,
    pub reason: WorkspaceCheckpointReason,
    pub created_at_ms: i64,
    pub source_file_path: Option<String>,
    pub source_format_hint: Option<FileFormat>,
    pub is_recoverable_head: bool,
    pub is_active_head: bool,
    pub is_last_manual_sync_head: bool,
}
