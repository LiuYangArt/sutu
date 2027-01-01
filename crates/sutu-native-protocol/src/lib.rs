//! Stable panel protocol. No engine or GUI dependency.
mod framing;
pub use framing::{read_frame, write_frame};
use serde::{Deserialize, Serialize};

pub const MAX_PANEL_FRAME: usize = 4096;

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
