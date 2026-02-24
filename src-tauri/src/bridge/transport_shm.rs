use shared_memory::{Shmem, ShmemConf};
use thiserror::Error;

pub const SHM_HEADER_BYTES: usize = 24;
pub const SHM_RING_SLOT_COUNT: usize = 4;

const SHM_READ_RETRY: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShmReadSlot {
    pub frame_id: u64,
    pub timestamp_ms: u64,
    pub payload: Vec<u8>,
}

#[derive(Debug, Error)]
pub enum ShmTransportError {
    #[error("shared memory is disabled by runtime flag")]
    Disabled,
    #[error("slot index out of range: {slot_index} >= {slot_count}")]
    SlotOutOfRange {
        slot_index: usize,
        slot_count: usize,
    },
    #[error("invalid payload size: {details}")]
    InvalidPayloadSize { details: String },
    #[error("failed to attach shared memory ring `{ring_name}`: {details}")]
    AttachFailed { ring_name: String, details: String },
    #[error(
        "shared memory ring `{ring_name}` too small: actual={actual_bytes}, required={required_bytes}"
    )]
    RingTooSmall {
        ring_name: String,
        actual_bytes: usize,
        required_bytes: usize,
    },
    #[error("invalid slot header in ring `{ring_name}`: {details}")]
    InvalidHeader { ring_name: String, details: String },
    #[error("slot read torn or writer busy in ring `{ring_name}`, slot={slot_index}")]
    TornOrBusy {
        ring_name: String,
        slot_index: usize,
    },
}

pub struct ShmRingReader {
    attached_ring_name: Option<String>,
    attached_slot_size: usize,
    mapping: Option<Shmem>,
}

impl Default for ShmRingReader {
    fn default() -> Self {
        Self::new()
    }
}

impl ShmRingReader {
    pub fn new() -> Self {
        Self {
            attached_ring_name: None,
            attached_slot_size: 0,
            mapping: None,
        }
    }

    pub fn close(&mut self) {
        self.mapping = None;
        self.attached_ring_name = None;
        self.attached_slot_size = 0;
    }

    pub fn read_slot_rgba8(
        &mut self,
        port: u16,
        slot_index: u32,
        stride: u32,
        height: u32,
    ) -> Result<ShmReadSlot, ShmTransportError> {
        if !is_available() {
            return Err(ShmTransportError::Disabled);
        }

        let expected_payload_len = expected_payload_len(stride, height)?;
        let slot_size = slot_size_with_header(expected_payload_len)?;
        let ring_name = ring_name(port, slot_size);
        self.ensure_attached(&ring_name, slot_size)?;

        let slot_index =
            usize::try_from(slot_index).map_err(|_| ShmTransportError::SlotOutOfRange {
                slot_index: usize::MAX,
                slot_count: SHM_RING_SLOT_COUNT,
            })?;
        if slot_index >= SHM_RING_SLOT_COUNT {
            return Err(ShmTransportError::SlotOutOfRange {
                slot_index,
                slot_count: SHM_RING_SLOT_COUNT,
            });
        }

        let mapping = self
            .mapping
            .as_ref()
            .ok_or_else(|| ShmTransportError::AttachFailed {
                ring_name: ring_name.clone(),
                details: "mapping is not attached".to_string(),
            })?;
        let required_total = SHM_RING_SLOT_COUNT.checked_mul(slot_size).ok_or_else(|| {
            ShmTransportError::InvalidPayloadSize {
                details: "ring size overflow".to_string(),
            }
        })?;
        if mapping.len() < required_total {
            return Err(ShmTransportError::RingTooSmall {
                ring_name: ring_name.clone(),
                actual_bytes: mapping.len(),
                required_bytes: required_total,
            });
        }

        let slot_offset = slot_index.checked_mul(slot_size).ok_or_else(|| {
            ShmTransportError::InvalidPayloadSize {
                details: "slot offset overflow".to_string(),
            }
        })?;

        for _ in 0..SHM_READ_RETRY {
            let buffer = unsafe { mapping.as_slice() };
            let seq1 = read_u32_le(buffer, slot_offset).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "failed to read seq1".to_string(),
                }
            })?;
            if seq1 & 1 == 1 {
                continue;
            }

            let payload_len = read_u32_le(buffer, slot_offset + 4).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "failed to read payload_len".to_string(),
                }
            })? as usize;
            if payload_len != expected_payload_len {
                return Err(ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: format!(
                        "payload_len mismatch: expected={expected_payload_len}, actual={payload_len}"
                    ),
                });
            }

            let frame_id = read_u64_le(buffer, slot_offset + 8).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "failed to read frame_id".to_string(),
                }
            })?;
            let timestamp_ms = read_u64_le(buffer, slot_offset + 16).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "failed to read timestamp_ms".to_string(),
                }
            })?;

            let payload_start = slot_offset + SHM_HEADER_BYTES;
            let payload_end = payload_start.checked_add(payload_len).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "payload_end overflow".to_string(),
                }
            })?;
            let slot_end = slot_offset.checked_add(slot_size).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "slot_end overflow".to_string(),
                }
            })?;
            if payload_end > slot_end || payload_end > buffer.len() {
                return Err(ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: format!(
                        "payload range overflow: payload_end={payload_end}, slot_end={slot_end}, map_len={}",
                        buffer.len()
                    ),
                });
            }
            let payload = buffer[payload_start..payload_end].to_vec();
            let seq2 = read_u32_le(buffer, slot_offset).ok_or_else(|| {
                ShmTransportError::InvalidHeader {
                    ring_name: ring_name.clone(),
                    details: "failed to read seq2".to_string(),
                }
            })?;
            if seq1 == seq2 && (seq2 & 1 == 0) {
                return Ok(ShmReadSlot {
                    frame_id,
                    timestamp_ms,
                    payload,
                });
            }
        }

        Err(ShmTransportError::TornOrBusy {
            ring_name,
            slot_index,
        })
    }

    fn ensure_attached(
        &mut self,
        ring_name: &str,
        slot_size: usize,
    ) -> Result<(), ShmTransportError> {
        if self.attached_ring_name.as_deref() == Some(ring_name)
            && self.attached_slot_size == slot_size
            && self.mapping.is_some()
        {
            return Ok(());
        }

        self.close();
        let mapping =
            open_shared_mapping(ring_name).map_err(|error| ShmTransportError::AttachFailed {
                ring_name: ring_name.to_string(),
                details: error.to_string(),
            })?;

        let required_total = SHM_RING_SLOT_COUNT.checked_mul(slot_size).ok_or_else(|| {
            ShmTransportError::InvalidPayloadSize {
                details: "required ring bytes overflow".to_string(),
            }
        })?;
        if mapping.len() < required_total {
            return Err(ShmTransportError::RingTooSmall {
                ring_name: ring_name.to_string(),
                actual_bytes: mapping.len(),
                required_bytes: required_total,
            });
        }

        self.attached_ring_name = Some(ring_name.to_string());
        self.attached_slot_size = slot_size;
        self.mapping = Some(mapping);
        Ok(())
    }
}

#[cfg(windows)]
fn open_shared_mapping(ring_name: &str) -> Result<Shmem, shared_memory::ShmemError> {
    // Blender's multiprocessing.shared_memory creates raw named mappings.
    // On Windows, shared_memory-rs must enable allow_raw(true) for attachment.
    ShmemConf::new().allow_raw(true).os_id(ring_name).open()
}

#[cfg(not(windows))]
fn open_shared_mapping(ring_name: &str) -> Result<Shmem, shared_memory::ShmemError> {
    ShmemConf::new().os_id(ring_name).open()
}

fn read_u32_le(buffer: &[u8], offset: usize) -> Option<u32> {
    let end = offset.checked_add(4)?;
    let bytes = buffer.get(offset..end)?;
    let array: [u8; 4] = bytes.try_into().ok()?;
    Some(u32::from_le_bytes(array))
}

fn read_u64_le(buffer: &[u8], offset: usize) -> Option<u64> {
    let end = offset.checked_add(8)?;
    let bytes = buffer.get(offset..end)?;
    let array: [u8; 8] = bytes.try_into().ok()?;
    Some(u64::from_le_bytes(array))
}

pub fn expected_payload_len(stride: u32, height: u32) -> Result<usize, ShmTransportError> {
    let stride = usize::try_from(stride).map_err(|_| ShmTransportError::InvalidPayloadSize {
        details: "stride conversion overflow".to_string(),
    })?;
    let height = usize::try_from(height).map_err(|_| ShmTransportError::InvalidPayloadSize {
        details: "height conversion overflow".to_string(),
    })?;
    stride
        .checked_mul(height)
        .ok_or_else(|| ShmTransportError::InvalidPayloadSize {
            details: "stride * height overflow".to_string(),
        })
}

pub fn slot_size_with_header(payload_len: usize) -> Result<usize, ShmTransportError> {
    SHM_HEADER_BYTES
        .checked_add(payload_len)
        .ok_or_else(|| ShmTransportError::InvalidPayloadSize {
            details: "header + payload overflow".to_string(),
        })
}

pub fn ring_name(port: u16, slot_size: usize) -> String {
    format!("sutu_bridge_v2_{port}_{slot_size}")
}

/// Shared-memory transport availability gate.
///
/// - default: enabled
/// - `SUTU_BRIDGE_DISABLE_SHM=1|true|yes` disables it
/// - `SUTU_BRIDGE_ENABLE_SHM=0|false|no` can explicitly disable
pub fn is_available() -> bool {
    if let Ok(value) = std::env::var("SUTU_BRIDGE_DISABLE_SHM") {
        let normalized = value.trim().to_ascii_lowercase();
        if normalized == "1" || normalized == "true" || normalized == "yes" {
            return false;
        }
    }

    match std::env::var("SUTU_BRIDGE_ENABLE_SHM") {
        Ok(value) => {
            let normalized = value.trim().to_ascii_lowercase();
            if normalized == "0" || normalized == "false" || normalized == "no" {
                return false;
            }
            true
        }
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn ring_name_contains_port_and_slot_size() {
        assert_eq!(ring_name(30121, 8294424), "sutu_bridge_v2_30121_8294424");
    }

    #[test]
    fn slot_size_is_header_plus_payload() {
        assert_eq!(
            slot_size_with_header(1024).expect("slot size should be valid"),
            SHM_HEADER_BYTES + 1024
        );
    }

    #[test]
    fn read_slot_rgba8_reads_committed_payload() {
        let payload = vec![7u8; 64];
        let slot_size = slot_size_with_header(payload.len()).expect("slot size");
        let entropy = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos() as u64;
        let port = 40000u16 + (entropy % 20000) as u16;
        let fixed_ring_name = ring_name(port, slot_size);
        let total_size = SHM_RING_SLOT_COUNT * slot_size;
        let mut writer = ShmemConf::new()
            .os_id(&fixed_ring_name)
            .size(total_size)
            .create()
            .expect("create shared memory");

        let slot_index = 2usize;
        let offset = slot_index * slot_size;
        let frame_id: u64 = 42;
        let timestamp_ms: u64 = 123_456;
        {
            let buffer = unsafe { writer.as_slice_mut() };
            buffer[offset..offset + 4].copy_from_slice(&1u32.to_le_bytes());
            buffer[offset + 4..offset + 8].copy_from_slice(&(payload.len() as u32).to_le_bytes());
            buffer[offset + 8..offset + 16].copy_from_slice(&frame_id.to_le_bytes());
            buffer[offset + 16..offset + 24].copy_from_slice(&timestamp_ms.to_le_bytes());
            buffer[offset + SHM_HEADER_BYTES..offset + SHM_HEADER_BYTES + payload.len()]
                .copy_from_slice(&payload);
            buffer[offset..offset + 4].copy_from_slice(&2u32.to_le_bytes());
        }

        let mut reader = ShmRingReader::new();
        let read_back = reader
            .read_slot_rgba8(port, slot_index as u32, payload.len() as u32, 1)
            .expect("read slot");
        assert_eq!(read_back.frame_id, frame_id);
        assert_eq!(read_back.timestamp_ms, timestamp_ms);
        assert_eq!(read_back.payload, payload);
    }
}
