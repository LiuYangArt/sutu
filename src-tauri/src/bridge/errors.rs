use serde::{Deserialize, Serialize};

pub const E_PORT_IN_USE: &str = "E_PORT_IN_USE";
pub const E_PORT_INVALID: &str = "E_PORT_INVALID";
pub const E_PROTO_MISMATCH: &str = "E_PROTO_MISMATCH";
pub const E_MSG_TOO_LARGE: &str = "E_MSG_TOO_LARGE";
pub const E_SHM_ATTACH_FAIL: &str = "E_SHM_ATTACH_FAIL";
pub const E_LAUNCH_FAILED: &str = "E_LAUNCH_FAILED";
pub const E_SOCKET_IO: &str = "E_SOCKET_IO";
pub const E_HEARTBEAT_TIMEOUT: &str = "E_HEARTBEAT_TIMEOUT";
pub const E_STOP_REQUESTED: &str = "E_STOP_REQUESTED";
pub const E_FRAME_UNAVAILABLE: &str = "E_FRAME_UNAVAILABLE";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRuntimeErrorInfo {
    pub code: String,
    pub message: String,
}

impl BridgeRuntimeErrorInfo {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}
