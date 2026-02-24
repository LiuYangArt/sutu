use crate::bridge::errors::{BridgeRuntimeErrorInfo, E_MSG_TOO_LARGE, E_PROTO_MISMATCH};

#[derive(Debug, Clone)]
pub struct FrameDecoder {
    max_payload_len: usize,
    buffer: Vec<u8>,
}

impl FrameDecoder {
    pub fn new(max_payload_len: usize) -> Self {
        Self {
            max_payload_len,
            buffer: Vec::new(),
        }
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, BridgeRuntimeErrorInfo> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();

        loop {
            if self.buffer.len() < 4 {
                break;
            }

            let len = u32::from_be_bytes([
                self.buffer[0],
                self.buffer[1],
                self.buffer[2],
                self.buffer[3],
            ]) as usize;
            if len > self.max_payload_len {
                return Err(BridgeRuntimeErrorInfo::new(
                    E_MSG_TOO_LARGE,
                    format!("framed message too large: {len} > {}", self.max_payload_len),
                ));
            }

            let frame_len = 4usize.saturating_add(len);
            if self.buffer.len() < frame_len {
                break;
            }

            let payload = self.buffer[4..frame_len].to_vec();
            self.buffer.drain(0..frame_len);
            frames.push(payload);
        }

        Ok(frames)
    }
}

pub fn encode_frame(payload: &[u8]) -> Result<Vec<u8>, BridgeRuntimeErrorInfo> {
    let payload_len = payload.len();
    if payload_len > u32::MAX as usize {
        return Err(BridgeRuntimeErrorInfo::new(
            E_MSG_TOO_LARGE,
            format!("payload exceeds u32 frame limit: {payload_len}"),
        ));
    }

    let mut framed = Vec::with_capacity(4 + payload_len);
    framed.extend_from_slice(&(payload_len as u32).to_be_bytes());
    framed.extend_from_slice(payload);
    Ok(framed)
}

pub fn decode_single_frame(
    bytes: &[u8],
    max_payload_len: usize,
) -> Result<Vec<u8>, BridgeRuntimeErrorInfo> {
    if bytes.len() < 4 {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            "frame is too short to contain length prefix",
        ));
    }
    let len = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if len > max_payload_len {
        return Err(BridgeRuntimeErrorInfo::new(
            E_MSG_TOO_LARGE,
            format!("framed message too large: {len} > {max_payload_len}"),
        ));
    }
    if bytes.len() != len + 4 {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!(
                "frame length mismatch: expected {}, got {}",
                len + 4,
                bytes.len()
            ),
        ));
    }
    Ok(bytes[4..].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_framing_supports_half_packets() {
        let payload = b"hello-bridge";
        let framed = encode_frame(payload).expect("framing should succeed");
        let split = 5usize;
        let mut decoder = FrameDecoder::new(1024);

        let first = decoder
            .push_bytes(&framed[..split])
            .expect("first chunk decode should succeed");
        assert!(first.is_empty());

        let second = decoder
            .push_bytes(&framed[split..])
            .expect("second chunk decode should succeed");
        assert_eq!(second, vec![payload.to_vec()]);
    }

    #[test]
    fn bridge_framing_supports_sticky_packets() {
        let frame_a = encode_frame(b"alpha").expect("frame a should encode");
        let frame_b = encode_frame(b"beta").expect("frame b should encode");
        let mut decoder = FrameDecoder::new(1024);

        let merged = [frame_a, frame_b].concat();
        let decoded = decoder.push_bytes(&merged).expect("decode should succeed");
        assert_eq!(decoded, vec![b"alpha".to_vec(), b"beta".to_vec()]);
    }

    #[test]
    fn bridge_framing_rejects_oversized_payload() {
        let mut decoder = FrameDecoder::new(8);
        let oversized_len = 9u32.to_be_bytes();
        let oversized_payload = [oversized_len.as_slice(), b"012345678"].concat();

        let error = decoder
            .push_bytes(&oversized_payload)
            .expect_err("oversized frame should fail");
        assert_eq!(error.code, E_MSG_TOO_LARGE);
    }
}
