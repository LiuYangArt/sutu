//! Stable panel protocol. No engine or GUI dependency.
mod framing;
pub use framing::{read_frame, write_frame};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub const MAX_PANEL_FRAME: usize = 4096;
pub const LAYER_PAGE_SIZE: usize = 8;
pub const LAYER_DISPLAY_NAME_BYTES: usize = 64;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelLayer {
    pub id: u64,
    pub display_name: String,
    pub opacity: u8,
    pub visible: bool,
    pub locked: bool,
}
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelLayerEdit {
    Rename { name: String },
    Opacity { value: u8 },
    Visible { value: bool },
    Locked { value: bool },
    MoveTo { index: usize },
    Delete,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelAction {
    Inspect,
    SetBrushSize {
        expected_config_revision: u64,
        diameter: u16,
    },
    Undo {
        expected_doc_revision: u64,
    },
    Redo {
        expected_doc_revision: u64,
    },
    LayerPage {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        start: usize,
    },
    LayerAdd {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        name: String,
    },
    LayerSelect {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        layer: u64,
    },
    LayerEdit {
        expected_doc_revision: u64,
        expected_layer_view_revision: u64,
        layer: u64,
        edit: PanelLayerEdit,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PanelRequest {
    pub panel_lease: u64,
    pub request_id: u64,
    pub document: u64,
    pub action: PanelAction,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PanelError {
    Malformed,
    FrameTooLarge,
    StalePanel,
    WrongDocument,
    RevisionConflict,
    Busy,
    RequestIdReused,
    Budget,
    Rejected,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct HostState {
    pub panel_lease: u64,
    pub document: u64,
    pub doc_revision: u64,
    pub config_revision: u64,
    pub brush_size: u16,
    pub undo: usize,
    pub redo: usize,
    pub drawing: bool,
    pub layer_view_revision: u64,
    pub layer_count: usize,
    pub layer_page_start: usize,
    #[serde(with = "shared_rows")]
    pub layer_rows: Arc<Vec<PanelLayer>>,
    pub active_layer: u64,
    pub layer_editable: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PanelReply {
    Accepted { state: HostState },
    Rejected { error: PanelError, state: HostState },
}

/// Stream mode sends current authoritative state independently of requests.
/// The associated reply may be an idempotent replay and must not roll back the
/// latest snapshot shown by the panel.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PanelUpdate {
    State {
        state: HostState,
        accepting_commands: bool,
    },
    Reply {
        request_id: u64,
        reply: PanelReply,
    },
}

/// Bounded command-plane frames only. Pixels never cross this interface.
pub fn parse_panel_request(frame: &[u8]) -> Result<PanelRequest, PanelError> {
    if frame.len() > MAX_PANEL_FRAME {
        return Err(PanelError::FrameTooLarge);
    }
    serde_json::from_slice(frame).map_err(|_| PanelError::Malformed)
}

// Share immutable panel rows without enabling serde's RC feature across the
// whole workspace and recompiling the independent Slint dependency graph.
mod shared_rows {
    use super::*;
    pub fn serialize<S: serde::Serializer>(
        rows: &Arc<Vec<PanelLayer>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        rows.as_ref().serialize(serializer)
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Arc<Vec<PanelLayer>>, D::Error> {
        let rows = Vec::<PanelLayer>::deserialize(deserializer)?;
        if rows.len() > LAYER_PAGE_SIZE
            || rows
                .iter()
                .any(|v| v.display_name.len() > LAYER_DISPLAY_NAME_BYTES)
        {
            return Err(serde::de::Error::custom("layer page budget exceeded"));
        }
        Ok(Arc::new(rows))
    }
}
