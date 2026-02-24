use crate::bridge::errors::{BridgeRuntimeErrorInfo, E_PROTO_MISMATCH};
use serde::{Deserialize, Serialize};

pub const PROTOCOL_MAGIC: &str = "SUTU_BRIDGE_V2";
pub const PROTOCOL_VERSION: u32 = 2;
pub const MAX_CONTROL_MESSAGE_BYTES: usize = 1024 * 1024;
pub const HEARTBEAT_INTERVAL_MS: u64 = 1000;
pub const HEARTBEAT_TIMEOUT_MS: u64 = 5000;
pub const MAX_INFLIGHT_FRAMES: usize = 3;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BridgeTransport {
    Shm,
    TcpLz4,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HelloMessage {
    pub magic: String,
    pub protocol_version: u32,
    pub capabilities: Vec<String>,
    pub client_name: String,
    pub client_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HelloAckMessage {
    pub accepted: bool,
    pub server_version: String,
    pub selected_transport: Option<BridgeTransport>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartStreamMessage {
    pub stream_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StopStreamMessage {
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FrameMetaMessage {
    pub frame_id: u64,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub pixel_format: String,
    pub transport: BridgeTransport,
    pub shm_slot: Option<u32>,
    pub chunk_size: Option<u32>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AckMessage {
    pub frame_id: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorMessage {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatMessage {
    pub timestamp_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", content = "payload", rename_all = "snake_case")]
pub enum BridgeControlMessage {
    Hello(HelloMessage),
    HelloAck(HelloAckMessage),
    StartStream(StartStreamMessage),
    StopStream(StopStreamMessage),
    FrameMeta(FrameMetaMessage),
    Ack(AckMessage),
    Error(ErrorMessage),
    Heartbeat(HeartbeatMessage),
}

pub fn encode_control_message(
    message: &BridgeControlMessage,
) -> Result<Vec<u8>, BridgeRuntimeErrorInfo> {
    rmp_serde::to_vec(message).map_err(|error| {
        BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!("failed to encode control message: {error}"),
        )
    })
}

pub fn decode_control_message(
    payload: &[u8],
) -> Result<BridgeControlMessage, BridgeRuntimeErrorInfo> {
    rmp_serde::from_slice(payload).map_err(|error| {
        BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!("failed to decode control message: {error}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_protocol_roundtrip_msgpack() {
        let message = BridgeControlMessage::Hello(HelloMessage {
            magic: PROTOCOL_MAGIC.to_string(),
            protocol_version: PROTOCOL_VERSION,
            capabilities: vec!["shm_ring".to_string(), "tcp_lz4".to_string()],
            client_name: "sutu_blender_bridge".to_string(),
            client_version: "0.1.0".to_string(),
        });

        let encoded = encode_control_message(&message).expect("encode should succeed");
        let decoded = decode_control_message(&encoded).expect("decode should succeed");

        assert_eq!(decoded, message);
    }

    #[test]
    fn bridge_protocol_roundtrip_frame_meta() {
        let message = BridgeControlMessage::FrameMeta(FrameMetaMessage {
            frame_id: 77,
            width: 1920,
            height: 1080,
            stride: 7680,
            pixel_format: "rgba8".to_string(),
            transport: BridgeTransport::TcpLz4,
            shm_slot: None,
            chunk_size: Some(256 * 1024),
            timestamp_ms: 123_456_789,
        });

        let encoded = encode_control_message(&message).expect("encode should succeed");
        let decoded = decode_control_message(&encoded).expect("decode should succeed");

        assert_eq!(decoded, message);
    }
}
